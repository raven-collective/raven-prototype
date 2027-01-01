package http

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gofiber/fiber/v2"

	"raven/services/api/internal/database"
)

// Notifications for a device where Raven is closed (Web Push). A browser gives out an
// address at its maker's push service; the server sends there, encrypted for that browser
// alone. The push service learns that this server sent something to that device, and when,
// but not who it is from or what it says. So it is off unless the operator sets
// RAVEN_WEB_PUSH_CONTACT, and then only for a device whose owner turned it on.

const (
	// pushFrontFor is how long a device counts as showing Raven after it last said so. It
	// says so about every 45 seconds while it does.
	pushFrontFor = 70 * time.Second
	// pushMessageGap keeps a busy conversation from buzzing for every message. A mention
	// gets through it.
	pushMessageGap = 20 * time.Second
	// pushMessageDelay leaves someone who is reading along on another device time to have
	// read the message, in which case nothing is sent.
	pushMessageDelay = 3 * time.Second

	pushKnockTTL   = 15 * time.Minute
	pushMessageTTL = 24 * time.Hour
	pushEventTTL   = 24 * time.Hour
	// An event reminder says "in 10 minutes", which stops being true.
	pushReminderTTL = 10 * time.Minute

	pushQueueSize = 512
	pushWorkers   = 4
)

// pushHosts are the push services of the browsers there are. The server opens an address a
// client gave it, so it must not be able to name any other.
var pushHosts = []string{"web.push.apple.com", "*.push.apple.com", "fcm.googleapis.com", "updates.push.services.mozilla.com", "*.push.services.mozilla.com", "*.notify.windows.com"}

type pushSubscription struct {
	sessionID, userID, endpoint string
	p256dh, auth                string
	knocks, messages, text      bool
	events                      bool
}

// pushNote is what the service worker shows (apps/desktop/web/public/sw.js).
type pushNote struct {
	Kind  string `json:"kind"`
	Title string `json:"title"`
	Body  string `json:"body"`
	// Tag makes a newer notification about the same thing replace the older one.
	Tag string `json:"tag"`
	// Open is the place in Raven a tap opens.
	Open string `json:"open"`
}

type pushService struct {
	signer *pushSigner
	client *http.Client
	queue  chan func()
	// messageDelay is pushMessageDelay; tests set it to zero.
	messageDelay time.Duration

	mu sync.Mutex
	// front is when each sign-in last said Raven is on its screen. It is kept in memory
	// only and never leaves here.
	front map[string]time.Time
	// shown is when each sign-in was last told about each conversation.
	shown map[string]time.Time
}

// startPush turns notifications on when the operator has given a contact address, which
// push services ask of every sender.
func (s *Server) startPush() {
	contact := strings.TrimSpace(os.Getenv("RAVEN_WEB_PUSH_CONTACT"))
	if contact == "" {
		return
	}
	if !strings.HasPrefix(contact, "mailto:") && !strings.HasPrefix(contact, "https://") {
		log.Printf("push: RAVEN_WEB_PUSH_CONTACT must start with mailto: or https://. Notifications stay off.")
		return
	}
	raw, err := s.pushServerKey()
	if err != nil {
		log.Printf("push: %v. Notifications stay off.", err)
		return
	}
	signer, err := newPushSigner(raw, contact)
	if err != nil {
		log.Printf("push: stored key: %v. Notifications stay off.", err)
		return
	}
	push := &pushService{
		signer: signer,
		client: &http.Client{
			Timeout: 15 * time.Second,
			// A push service answers itself. Following it elsewhere would undo pushHosts.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		queue:        make(chan func(), pushQueueSize),
		messageDelay: pushMessageDelay,
		front:        map[string]time.Time{},
		shown:        map[string]time.Time{},
	}
	for range pushWorkers {
		go func() {
			for job := range push.queue {
				job()
			}
		}()
	}
	s.push = push
}

// pushServerKey reads the server's key, or makes it the first time.
func (s *Server) pushServerKey() ([]byte, error) {
	var stored string
	err := s.db.QueryRow(`SELECT private_key FROM push_server_key WHERE id = 1`).Scan(&stored)
	if errors.Is(err, sql.ErrNoRows) {
		key, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			return nil, err
		}
		if _, err := s.db.Exec(
			`INSERT INTO push_server_key (id, private_key, created_at) VALUES (1, ?, ?) ON CONFLICT(id) DO NOTHING`,
			base64.RawURLEncoding.EncodeToString(key.Bytes()), database.Now(),
		); err != nil {
			return nil, err
		}
		err = s.db.QueryRow(`SELECT private_key FROM push_server_key WHERE id = 1`).Scan(&stored)
		if err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	return base64.RawURLEncoding.DecodeString(stored)
}

func (s *Server) registerPushRoutes(router fiber.Router) {
	router.Put("/push/subscription", s.savePushSubscription)
	router.Delete("/push/subscription", s.deletePushSubscription)
	router.Post("/push/front", s.setPushFront)
}

func (s *Server) pushCapabilities() map[string]any {
	if s.push == nil {
		return nil
	}
	return map[string]any{"publicKey": s.push.signer.public}
}

func pushEndpointAllowed(raw string) bool {
	if len(raw) > 1024 {
		return false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "https" || parsed.User != nil || parsed.Port() != "" {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	for _, allowed := range pushHosts {
		if suffix, wild := strings.CutPrefix(allowed, "*"); host == allowed || (wild && strings.HasSuffix(host, suffix)) {
			return true
		}
	}
	return false
}

// pushDecode reads a key as browsers write it: base64url, with or without padding.
func pushDecode(value string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(strings.TrimRight(value, "="))
}

func (s *Server) savePushSubscription(c *fiber.Ctx) error {
	if s.push == nil {
		return fiber.NewError(fiber.StatusNotFound, "This server doesn’t send notifications.")
	}
	var input struct {
		Endpoint    string `json:"endpoint"`
		P256DH      string `json:"p256dh"`
		Auth        string `json:"auth"`
		Knocks      bool   `json:"knocks"`
		Messages    bool   `json:"messages"`
		MessageText bool   `json:"messageText"`
		Events      bool   `json:"events"`
	}
	if err := c.BodyParser(&input); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
	}
	if !pushEndpointAllowed(input.Endpoint) {
		return fiber.NewError(fiber.StatusBadRequest, "This browser’s notification service isn’t one Raven knows.")
	}
	browserKey, keyErr := pushDecode(input.P256DH)
	secret, secretErr := pushDecode(input.Auth)
	if keyErr != nil || secretErr != nil || len(secret) != 16 {
		return fiber.NewError(fiber.StatusBadRequest, "invalid notification keys")
	}
	if _, err := ecdh.P256().NewPublicKey(browserKey); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid notification keys")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// A device has one address. Whoever signs in on it last is who it notifies.
	sessionID := authSessionID(c)
	if _, err := tx.Exec(`DELETE FROM push_subscriptions WHERE endpoint = ? OR session_id = ?`, input.Endpoint, sessionID); err != nil {
		return err
	}
	if _, err := tx.Exec(
		`INSERT INTO push_subscriptions (session_id, user_id, endpoint, p256dh, auth, knocks, messages, message_text, events, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		sessionID, currentUser(c).ID, input.Endpoint, input.P256DH, input.Auth, input.Knocks, input.Messages, input.MessageText, input.Events, database.Now(),
	); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	return c.SendStatus(fiber.StatusNoContent)
}

func (s *Server) deletePushSubscription(c *fiber.Ctx) error {
	if _, err := s.db.Exec(`DELETE FROM push_subscriptions WHERE session_id = ?`, authSessionID(c)); err != nil {
		return err
	}
	return c.SendStatus(fiber.StatusNoContent)
}

func (s *Server) setPushFront(c *fiber.Ctx) error {
	var input struct {
		Front bool `json:"front"`
	}
	if err := c.BodyParser(&input); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
	}
	if s.push != nil {
		s.push.setFront(authSessionID(c), input.Front, time.Now())
	}
	return c.SendStatus(fiber.StatusNoContent)
}

func (p *pushService) setFront(sessionID string, front bool, now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if front {
		p.front[sessionID] = now
	} else {
		delete(p.front, sessionID)
	}
}

func (p *pushService) inFront(sessionID string, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return now.Sub(p.front[sessionID]) < pushFrontFor
}

// mayShow applies pushMessageGap, and remembers that this one is shown.
func (p *pushService) mayShow(sessionID, conversationID string, mentioned bool, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	key := sessionID + "|" + conversationID
	if !mentioned && now.Sub(p.shown[key]) < pushMessageGap {
		return false
	}
	p.shown[key] = now
	return true
}

func (p *pushService) sweep(now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for id, at := range p.front {
		if now.Sub(at) >= pushFrontFor {
			delete(p.front, id)
		}
	}
	for key, at := range p.shown {
		if now.Sub(at) >= pushMessageGap {
			delete(p.shown, key)
		}
	}
}

// enqueue hands work to the workers. Under a flood notifications are dropped rather than
// holding up the request that caused them.
func (p *pushService) enqueue(job func()) {
	select {
	case p.queue <- job:
	default:
		log.Printf("push: queue full, notification dropped")
	}
}

// pushSubscriptionsOf lists where one person can be told something: only sign-ins that are
// still good, on an active account that is not on do not disturb.
func (s *Server) pushSubscriptionsOf(userID string) ([]pushSubscription, error) {
	rows, err := s.db.Query(
		`SELECT p.session_id, p.user_id, p.endpoint, p.p256dh, p.auth, p.knocks, p.messages, p.message_text, p.events, a.expires_at
		 FROM push_subscriptions p
		 JOIN auth_sessions a ON a.id = p.session_id AND a.user_id = p.user_id AND a.revoked_at IS NULL
		 JOIN users u ON u.id = p.user_id AND u.status = 'active'
		 LEFT JOIN user_presence up ON up.user_id = p.user_id
		 WHERE p.user_id = ? AND COALESCE(up.state, '') NOT IN ('dnd', 'do_not_disturb')`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var found []pushSubscription
	for rows.Next() {
		var sub pushSubscription
		var expiresAt string
		if err := rows.Scan(&sub.sessionID, &sub.userID, &sub.endpoint, &sub.p256dh, &sub.auth, &sub.knocks, &sub.messages, &sub.text, &sub.events, &expiresAt); err != nil {
			return nil, err
		}
		if !sessionExpired(expiresAt) {
			found = append(found, sub)
		}
	}
	return found, rows.Err()
}

// pushKnock tells someone they were knocked on. Which knocks get here is decided where
// they are made: one to a person, not one at a room's door.
func (s *Server) pushKnock(knock Knock) {
	if s.push == nil || knock.ToUserID == nil || knock.NestID != nil {
		return
	}
	to := *knock.ToUserID
	s.push.enqueue(func() {
		note := pushNote{Kind: "knock", Title: fallbackString(knock.FromDisplayName, knock.FromUsername), Body: "Knocked on you", Tag: "knock:" + knock.FromUserID, Open: "user:" + knock.FromUserID}
		s.pushToUser(to, note, pushKnockTTL, "high", func(sub pushSubscription) bool { return sub.knocks })
	})
}

func (s *Server) pushEventNotice(updateType string, notice EventNotice, userIDs []string) {
	if s.push == nil {
		return
	}
	note, ttl := pushNote{Kind: "event", Title: notice.Title, Tag: "event:" + notice.ID, Open: "tree:" + notice.TreeID}, pushEventTTL
	switch updateType {
	case "event.invited":
		note.Body = notice.Host + " invited you · " + notice.Room
	case "event.reminder":
		note.Body, ttl = "Starts in 10 minutes · "+notice.Room, pushReminderTTL
	default:
		return
	}
	s.push.enqueue(func() {
		for _, id := range userIDs {
			s.pushToUser(id, note, ttl, "high", func(sub pushSubscription) bool { return sub.events })
		}
	})
}

// pushChatMessage tells the people a new message reached, by the same rules the desktop app
// notifies by: direct messages and groups unless muted, text rooms only when turned on, and
// a mention through both.
func (s *Server) pushChatMessage(message ChatMessage, recipients []chatRecipient) {
	if s.push == nil || message.Kind != "text" {
		return
	}
	userIDs := make([]string, 0, len(recipients))
	for _, recipient := range recipients {
		if recipient.UserID != message.SenderID && !recipient.Hidden && message.Seq >= recipient.Floor {
			userIDs = append(userIDs, recipient.UserID)
		}
	}
	if len(userIDs) == 0 {
		return
	}
	run := func() { s.sendChatPushes(message, userIDs) }
	if s.push.messageDelay == 0 {
		s.push.enqueue(run)
		return
	}
	time.AfterFunc(s.push.messageDelay, func() { s.push.enqueue(run) })
}

func (s *Server) sendChatPushes(message ChatMessage, userIDs []string) {
	var kind, name string
	if err := s.db.QueryRow(`SELECT kind, name FROM chat_conversations WHERE id = ? AND status = 'active'`, message.ConversationID).Scan(&kind, &name); err != nil {
		return
	}
	// Taken back within the delay: there is nothing to tell any more.
	var deletedAt sql.NullString
	if err := s.db.QueryRow(`SELECT deleted_at FROM chat_messages WHERE id = ?`, message.ID).Scan(&deletedAt); err != nil || deletedAt.Valid {
		return
	}
	excerpt := ""
	urgency := "high"
	if kind == chatKindNest {
		urgency = "normal"
	}
	for _, userID := range userIDs {
		subs, err := s.pushSubscriptionsOf(userID)
		if err != nil {
			log.Printf("push: subscriptions: %v", err)
			return
		}
		if len(subs) == 0 {
			continue
		}
		var notify string
		var readSeq int64
		err = s.db.QueryRow(`SELECT notify, read_seq FROM chat_members WHERE conversation_id = ? AND user_id = ?`, message.ConversationID, userID).Scan(&notify, &readSeq)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			log.Printf("push: conversation settings: %v", err)
			return
		}
		mentioned := strings.Contains(message.Body, "<@u:"+userID+">")
		wanted := notify == "on" || (notify != "off" && (kind == "dm" || kind == "group"))
		if readSeq >= message.Seq || !(wanted || mentioned) {
			continue
		}
		if excerpt == "" {
			excerpt = s.pushExcerpt(message)
		}
		for _, sub := range subs {
			now := time.Now()
			if !sub.messages || s.push.inFront(sub.sessionID, now) || !s.push.mayShow(sub.sessionID, message.ConversationID, mentioned, now) {
				continue
			}
			note := pushNote{Kind: "message", Title: message.SenderName, Body: "Sent you a message", Tag: "chat:" + message.ConversationID, Open: "chat:" + message.ConversationID}
			if kind != "dm" {
				note.Title, note.Body = fallbackString(name, "Group"), message.SenderName+" sent a message"
			}
			if sub.text {
				note.Body = excerpt
				if kind != "dm" {
					note.Body = message.SenderName + ": " + excerpt
				}
			}
			s.sendPush(sub, note, pushMessageTTL, urgency)
		}
	}
}

var (
	pushMarks  = regexp.MustCompile("\\*\\*|__|~~|`+|\\|\\|")
	pushSpaces = regexp.MustCompile(`\s+`)
)

// pushExcerpt is the start of a message as plain text, or what it carries without words.
func (s *Server) pushExcerpt(message ChatMessage) string {
	text := chatMentionToken.ReplaceAllStringFunc(message.Body, func(token string) string {
		match := chatMentionToken.FindStringSubmatch(token)
		if match[1] == "u" {
			if user, err := s.findUserByID(match[2]); err == nil {
				return "@" + fallbackString(user.Preferences.DisplayName, user.Username)
			}
			return "@someone"
		}
		return "a room"
	})
	text = strings.TrimSpace(pushSpaces.ReplaceAllString(pushMarks.ReplaceAllString(text, ""), " "))
	if message.Poll != nil {
		return "Poll: " + limitedRunes(text, 120)
	}
	if text != "" {
		return limitedRunes(text, 160)
	}
	if len(message.Attachments) == 0 {
		return "Sent a message"
	}
	switch message.Attachments[0].Kind {
	case "image":
		if len(message.Attachments) > 1 {
			return fmt.Sprintf("Sent %d attachments", len(message.Attachments))
		}
		return "Sent a photo"
	case chatKindFile:
		return "Sent a file"
	case "gif":
		return "Sent a GIF"
	case "sticker":
		return "Sent a sticker"
	}
	return "Sent an attachment"
}

func limitedRunes(text string, limit int) string {
	runes := []rune(text)
	if len(runes) <= limit {
		return text
	}
	return string(runes[:limit]) + "…"
}

func (s *Server) pushToUser(userID string, note pushNote, ttl time.Duration, urgency string, wants func(pushSubscription) bool) {
	subs, err := s.pushSubscriptionsOf(userID)
	if err != nil {
		log.Printf("push: subscriptions: %v", err)
		return
	}
	for _, sub := range subs {
		if wants(sub) && !s.push.inFront(sub.sessionID, time.Now()) {
			s.sendPush(sub, note, ttl, urgency)
		}
	}
}

// sendPush sends one notification, and forgets an address its push service says is gone.
func (s *Server) sendPush(sub pushSubscription, note pushNote, ttl time.Duration, urgency string) {
	status, err := s.push.post(sub, note, ttl, urgency)
	if err != nil {
		// The address says who the device is to its push service, so it stays out of the log.
		log.Printf("push: send: %v", withoutURL(err))
		return
	}
	switch {
	case status == http.StatusNotFound || status == http.StatusGone:
		if _, err := s.db.Exec(`DELETE FROM push_subscriptions WHERE endpoint = ?`, sub.endpoint); err != nil {
			log.Printf("push: forget address: %v", err)
		}
	case status >= 300:
		log.Printf("push: service answered %d", status)
	}
}

func withoutURL(err error) error {
	var wrapped *url.Error
	if errors.As(err, &wrapped) {
		return wrapped.Err
	}
	return err
}

func (p *pushService) post(sub pushSubscription, note pushNote, ttl time.Duration, urgency string) (int, error) {
	if !pushEndpointAllowed(sub.endpoint) {
		return 0, errors.New("address not allowed")
	}
	browserKey, err := pushDecode(sub.p256dh)
	if err != nil {
		return 0, err
	}
	secret, err := pushDecode(sub.auth)
	if err != nil {
		return 0, err
	}
	plaintext, err := json.Marshal(note)
	if err != nil {
		return 0, err
	}
	body, err := pushEncrypt(plaintext, browserKey, secret, pushPaddedSize)
	if err != nil {
		return 0, err
	}
	endpoint, err := url.Parse(sub.endpoint)
	if err != nil {
		return 0, err
	}
	authorization, err := p.signer.authorization(endpoint.Scheme+"://"+endpoint.Host, time.Now())
	if err != nil {
		return 0, err
	}
	request, err := http.NewRequestWithContext(context.Background(), http.MethodPost, sub.endpoint, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	request.Header.Set("Authorization", authorization)
	request.Header.Set("Content-Encoding", "aes128gcm")
	request.Header.Set("Content-Type", "application/octet-stream")
	request.Header.Set("TTL", strconv.Itoa(int(ttl.Seconds())))
	request.Header.Set("Urgency", urgency)
	// While the device is offline the service keeps only the newest about one thing. The
	// topic is a keyed hash, so it does not name the conversation or person to the service.
	topic := sha256.Sum256([]byte(sub.auth + "|" + note.Tag))
	request.Header.Set("Topic", base64.RawURLEncoding.EncodeToString(topic[:24]))
	response, err := p.client.Do(request)
	if err != nil {
		return 0, err
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
	return response.StatusCode, nil
}
