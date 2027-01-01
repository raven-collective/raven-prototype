package http

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"log"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"

	"raven/services/api/internal/database"
	"raven/services/api/internal/handover"
	"raven/services/api/internal/relay"
)

// A hand-over is a file that goes from one person's device to the other's without being
// stored. It is a chat attachment of kind "file" and source "handover", in a direct
// message only. The server keeps its name, size and state. Its bytes pass through memory
// (internal/handover), a few chunks at a time, while both devices are connected.
//
// The receiving device fetches chunks with the same route as a stored file, which is also
// how the other person accepts: nothing moves before. The sending device waits on
// /chat/hand-overs/wait to learn which chunks are wanted and puts them with the same route
// as a stored file's.

const (
	chatSourceHandOver = "handover"

	handOverOffered  = "offered"
	handOverReceived = "received"
	handOverExpired  = "expired"

	// handOverHeader says why a chunk is not here: "arriving" or "limit".
	handOverHeader = "X-Hand-Over"

	// handOverFor is how long an offer stands after it was made or last moved.
	handOverDays = 7
	handOverFor  = handOverDays * 24 * time.Hour
	// handOverMaxOpen is how many one person may have standing.
	handOverMaxOpen = 50

	handOverMinChunk  = 512 * 1024
	handOverMaxChunk  = 4 * 1024 * 1024
	handOverChunks    = 16 * 1024
	handOverMaxChunks = 1_000_000
	// handOverDailyGB is the default for RAVEN_HAND_OVER_DAILY_GB.
	handOverDailyGB = 20
	// handOverRoom is the most chunks one poll hands out.
	handOverRoom = 8
)

var (
	errHandOverOnlyDirect = fiber.NewError(422, "A file can be handed over only in a direct message.")
	errHandOverTooMany    = fiber.NewError(422, "You’re handing over "+strconv.Itoa(handOverMaxOpen)+" files already. Stop one, or wait until one is received.")
	errHandOverTooLarge   = fiber.NewError(fiber.StatusRequestEntityTooLarge, "That file is too large to hand over.")
	errHandOverEnded      = fiber.NewError(409, "That file is no longer being handed over.")
	errHandOverCopy       = fiber.NewError(409, "That file isn’t stored here, so it can’t be forwarded or saved.")
)

func (s *Server) configureHandOvers() {
	s.handOverDaily = quotaLimit("RAVEN_HAND_OVER_DAILY_GB", handOverDailyGB) << 30
	if s.handOverDaily > 0 {
		s.handOverUsage = relay.NewDailyUsage(s.handOverDaily)
	}
	if mbps := quotaLimit("RAVEN_HAND_OVER_MBPS", 0); mbps > 0 {
		s.handOverRate = relay.NewBucket(mbps * 1_000_000 / 8)
	}
}

// handOversOn is the host's switch: RAVEN_HAND_OVER=off turns the whole feature off.
func (s *Server) handOversOn() bool {
	return !strings.EqualFold(strings.TrimSpace(os.Getenv("RAVEN_HAND_OVER")), "off")
}

// handOverChunkBytes keeps the number of chunks of a large file, and of a small file the
// size of each, low.
func handOverChunkBytes(size int64) int64 {
	chunk := int64(handOverMinChunk)
	for chunk < handOverMaxChunk && size > chunk*handOverChunks {
		chunk *= 2
	}
	return chunk
}

func validateHandOverSize(size int64) error {
	if size > handOverMaxChunk*handOverMaxChunks {
		return errHandOverTooLarge
	}
	return nil
}

func (s *Server) handOverAllowedTx(tx *database.Tx, access chatAccess, userID string) error {
	if access.Kind != chatKindDM {
		return errHandOverOnlyDirect
	}
	caps, err := s.capabilitiesForUserID(tx, userID)
	if err != nil {
		return err
	}
	if !caps.SendFiles {
		return errCapabilitySendFiles
	}
	var open int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM chat_hand_overs WHERE uploader_id = ? AND state = ?`, userID, handOverOffered).Scan(&open); err != nil {
		return err
	}
	if open >= handOverMaxOpen {
		return errHandOverTooMany
	}
	return nil
}

func createHandOverTx(tx *database.Tx, attachmentID, userID string, size int64) error {
	now := database.Now()
	_, err := tx.Exec(`INSERT INTO chat_hand_overs (attachment_id, uploader_id, chunk_bytes, state, created_at, active_at) VALUES (?, ?, ?, ?, ?, ?)`,
		attachmentID, userID, handOverChunkBytes(size), handOverOffered, now, now)
	return err
}

// handOver is a standing offer.
type handOver struct {
	ID, Conversation, Owner string
	Size, ChunkBytes        int64
	ActiveAt                string
}

func (h handOver) chunk(c *fiber.Ctx) (index int, length int64, err error) {
	index, err = strconv.Atoi(c.Params("chunk"))
	if err != nil || index < 0 || int64(index) >= (h.Size+h.ChunkBytes-1)/h.ChunkBytes {
		return 0, 0, errChatFileChunk
	}
	return index, min(h.ChunkBytes, h.Size-int64(index)*h.ChunkBytes), nil
}

func (s *Server) isHandOver(c *fiber.Ctx) (bool, error) {
	var found int
	err := s.db.QueryRow(`SELECT 1 FROM chat_attachments WHERE id = ? AND conversation_id = ? AND source = ?`, c.Params("attachmentId"), c.Params("id"), chatSourceHandOver).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// handOverAs checks that the caller is the one who may send (own) or receive this file
// now, and that it can still be had. Both must still be able to write to each other.
func (s *Server) handOverAs(c *fiber.Ctx, own bool) (handOver, error) {
	h := handOver{ID: c.Params("attachmentId"), Conversation: c.Params("id")}
	user := currentUser(c).ID
	access, err := s.chatAccessFor(s.db, h.Conversation, user)
	if err != nil {
		return h, err
	}
	if !access.CanSend {
		return h, access.sendError()
	}
	var state string
	var message, deleted sql.NullString
	var seq sql.NullInt64
	err = s.db.QueryRow(
		`SELECT a.uploader_id, a.size_bytes, h.chunk_bytes, h.state, h.active_at, a.message_id, m.seq, m.deleted_at FROM chat_attachments a
		 JOIN chat_hand_overs h ON h.attachment_id = a.id
		 LEFT JOIN chat_messages m ON m.id = a.message_id WHERE a.id = ? AND a.conversation_id = ?`, h.ID, h.Conversation,
	).Scan(&h.Owner, &h.Size, &h.ChunkBytes, &state, &h.ActiveAt, &message, &seq, &deleted)
	if errors.Is(err, sql.ErrNoRows) {
		return h, errChatMessageGone
	}
	if err != nil {
		return h, err
	}
	if own != (h.Owner == user) {
		return h, errChatMessageGone
	}
	if !own {
		if !message.Valid || !seq.Valid || seq.Int64 < access.VisibleFromSeq || deleted.Valid {
			return h, errChatMessageGone
		}
		hidden, err := chatMessageHiddenBy(s.db, message.String, user)
		if err != nil {
			return h, err
		}
		if hidden {
			return h, errChatMessageGone
		}
	}
	if state != handOverOffered || !s.handOversOn() {
		return h, errHandOverEnded
	}
	return h, nil
}

// keepHandOver puts off the day a moving offer runs out. Once an hour is often enough.
func (s *Server) keepHandOver(h handOver) {
	if h.ActiveAt > database.Timestamp(time.Now().Add(-time.Hour)) {
		return
	}
	if _, err := s.db.Exec(`UPDATE chat_hand_overs SET active_at = ? WHERE attachment_id = ?`, database.Now(), h.ID); err != nil {
		log.Printf("chat: keep hand-over: %v", err)
	}
}

func (s *Server) handOverLimited(ownerID string) bool {
	return s.handOverUsage != nil && s.handOverUsage.Exhausted(ownerID)
}

// waitHandOvers is the sending device's long poll. It names the files it can read and what
// it is bringing, and is told what else is wanted. Files that can't be had any more come
// back under ended, so the device stops keeping them.
func (s *Server) waitHandOvers(c *fiber.Ctx) error {
	var in struct {
		Files []struct {
			ID      string `json:"id"`
			Sending []int  `json:"sending"`
			Hashing bool   `json:"hashing"`
		} `json:"files"`
		Room int `json:"room"`
	}
	if err := c.BodyParser(&in); err != nil || len(in.Files) == 0 || len(in.Files) > handOverMaxOpen {
		return errChatInvalidBody
	}
	user := currentUser(c).ID
	ended := []fiber.Map{}
	offers := make([]handover.Offer, 0, len(in.Files))
	check := func() error {
		ended, offers = ended[:0], offers[:0]
		states := map[string]string{}
		rows, err := s.db.Query(`SELECT attachment_id, state FROM chat_hand_overs WHERE uploader_id = ?`, user)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id, state string
			if err := rows.Scan(&id, &state); err != nil {
				return err
			}
			states[id] = state
		}
		for _, file := range in.Files {
			switch state := states[file.ID]; {
			case state == "":
				ended = append(ended, fiber.Map{"id": file.ID, "state": "gone"})
			case state != handOverOffered:
				ended = append(ended, fiber.Map{"id": file.ID, "state": state})
			default:
				offers = append(offers, handover.Offer{ID: file.ID, Sending: file.Sending, Hashing: file.Hashing})
			}
		}
		return rows.Err()
	}
	if err := check(); err != nil {
		return err
	}
	if !s.handOversOn() {
		return errHandOverEnded
	}
	wanted := []fiber.Map{}
	limited := s.handOverLimited(user)
	if len(ended) == 0 && !limited {
		for _, want := range s.handOvers.Poll(user, offers, min(max(in.Room, 0), handOverRoom), chatFileWait) {
			if want.Chunks == nil {
				want.Chunks = []int{}
			}
			wanted = append(wanted, fiber.Map{"id": want.ID, "chunks": want.Chunks, "digest": want.Digest})
		}
		if len(wanted) == 0 {
			// One may have been stopped during the wait.
			if err := check(); err != nil {
				return err
			}
		}
	}
	c.Set(fiber.HeaderCacheControl, "no-store")
	return c.JSON(fiber.Map{"wanted": wanted, "ended": ended, "limited": limited})
}

func (s *Server) putHandOverChunk(c *fiber.Ctx) error {
	h, err := s.handOverAs(c, true)
	if err != nil {
		return err
	}
	index, length, err := h.chunk(c)
	if err != nil {
		return err
	}
	body := c.Body()
	sum := sha256.Sum256(body)
	hash := hex.EncodeToString(sum[:])
	if int64(len(body)) != length || !strings.EqualFold(c.Get(chatFileHashHeader), hash) {
		return errChatFileChunk
	}
	if s.handOvers.Deliver(h.ID, index, hash, body) && s.handOverUsage != nil {
		s.handOverUsage.Add(h.Owner, length)
	}
	return c.SendStatus(204)
}

// handOverBody writes a chunk out, at the server's pace for hand-overs if it has one, and
// gives its memory back when the connection is done with it.
type handOverBody struct {
	from  *bytes.Reader
	chunk *handover.Chunk
	rate  *relay.Bucket
}

func (b handOverBody) Read(p []byte) (int, error) {
	n, err := b.from.Read(p[:min(len(p), 32*1024)])
	if b.rate != nil && n > 0 {
		b.rate.Take(n)
	}
	return n, err
}

func (b handOverBody) Close() error {
	b.chunk.Close()
	return nil
}

func (s *Server) getHandOverChunk(c *fiber.Ctx) error {
	h, err := s.handOverAs(c, false)
	if err != nil {
		return err
	}
	index, length, err := h.chunk(c)
	if err != nil {
		return err
	}
	c.Set(fiber.HeaderCacheControl, "no-store")
	if s.handOverLimited(h.Owner) {
		c.Set(handOverHeader, "limit")
		return c.SendStatus(204)
	}
	chunk, status := s.handOvers.Receive(h.ID, h.Owner, index, length, handover.Slots(h.ChunkBytes), chatFileWait)
	if chunk != nil {
		sent := false
		defer func() {
			if !sent {
				chunk.Close()
			}
		}()
		// Checked again after the wait: the message may be gone, or the friendship.
		if _, err := s.handOverAs(c, false); err != nil {
			return err
		}
		s.keepHandOver(h)
		c.Set(chatFileHashHeader, chunk.Hash)
		c.Set(fiber.HeaderContentType, fiber.MIMEOctetStream)
		c.Set(fiber.HeaderXContentTypeOptions, "nosniff")
		// The HTTP server closes the stream once it is written, or can't be.
		c.Context().SetBodyStream(handOverBody{bytes.NewReader(chunk.Bytes), chunk, s.handOverRate}, int(length))
		sent = true
		return nil
	}
	switch status {
	case handover.Ended:
		return errHandOverEnded
	case handover.Arriving:
		c.Set(handOverHeader, "arriving")
	}
	return c.SendStatus(204)
}

// The digest of a file is the SHA-256 of its chunks' SHA-256s, one after the other. The
// receiving device works it out from what it has on disk and compares.
func (s *Server) getHandOverDigest(c *fiber.Ctx) error {
	h, err := s.handOverAs(c, false)
	if err != nil {
		return err
	}
	c.Set(fiber.HeaderCacheControl, "no-store")
	digest, status := s.handOvers.Digest(h.ID, h.Owner, chatFileWait)
	switch status {
	case handover.Arrived:
		return c.JSON(fiber.Map{"sha256": digest})
	case handover.Ended:
		return errHandOverEnded
	}
	return c.SendStatus(204)
}

func (s *Server) setHandOverDigest(c *fiber.Ctx) error {
	h, err := s.handOverAs(c, true)
	if err != nil {
		return err
	}
	var in struct {
		SHA256 string `json:"sha256"`
	}
	if err := c.BodyParser(&in); err != nil {
		return errChatInvalidBody
	}
	if raw, err := hex.DecodeString(in.SHA256); err != nil || len(raw) != sha256.Size {
		return errChatInvalidBody
	}
	s.handOvers.SetDigest(h.ID, h.Owner, strings.ToLower(in.SHA256))
	return c.SendStatus(204)
}

// receivedHandOver is the receiving device saying that it has the whole file, checked.
func (s *Server) receivedHandOver(c *fiber.Ctx) error {
	h, err := s.handOverAs(c, false)
	if err != nil {
		return err
	}
	return s.endHandOver(c, h, handOverReceived)
}

func (s *Server) stopHandOver(c *fiber.Ctx) error {
	h, err := s.handOverAs(c, true)
	if err != nil {
		return err
	}
	return s.endHandOver(c, h, chatFileStopped)
}

func (s *Server) endHandOver(c *fiber.Ctx, h handOver, state string) error {
	ended, err := s.changeHandOver(h.ID, h.Conversation, state, "")
	if err != nil {
		return err
	}
	if !ended {
		return errHandOverEnded
	}
	return c.SendStatus(204)
}

// changeHandOver ends an offer and tells both people. With idleSince set, only if nothing
// moved after it.
func (s *Server) changeHandOver(id, conversation, state, idleSince string) (bool, error) {
	changed, err := s.changeChatAttachment(id, conversation, func(tx *database.Tx) (bool, error) {
		query, args := `UPDATE chat_hand_overs SET state = ? WHERE attachment_id = ? AND state = ?`, []any{state, id, handOverOffered}
		if idleSince != "" {
			query, args = query+` AND active_at < ?`, append(args, idleSince)
		}
		result, err := tx.Exec(query, args...)
		if err != nil {
			return false, err
		}
		n, err := result.RowsAffected()
		return n > 0, err
	})
	if changed {
		s.handOvers.End(id)
	}
	return changed, err
}

func (s *Server) expireHandOvers(now time.Time) error {
	cutoff := database.Timestamp(now.Add(-handOverFor))
	rows, err := s.db.Query(`SELECT h.attachment_id, a.conversation_id FROM chat_hand_overs h JOIN chat_attachments a ON a.id = h.attachment_id
	 WHERE h.state = ? AND h.active_at < ? ORDER BY h.active_at LIMIT 100`, handOverOffered, cutoff)
	if err != nil {
		return err
	}
	var due [][2]string
	for rows.Next() {
		var each [2]string
		if err := rows.Scan(&each[0], &each[1]); err != nil {
			rows.Close()
			return err
		}
		due = append(due, each)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return err
	}
	for _, each := range due {
		if _, err := s.changeHandOver(each[0], each[1], handOverExpired, cutoff); err != nil && !errors.Is(err, errChatMessageGone) && !errors.Is(err, errChatNotFound) {
			return err
		}
	}
	return nil
}
