package http

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

// testDevice is a browser with Raven closed: it opens what a push service would hand it.
type testDevice struct {
	endpoint string
	key      *ecdh.PrivateKey
	secret   []byte
}

func newTestDevice(t *testing.T, name string) testDevice {
	t.Helper()
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	secret := make([]byte, 16)
	_, _ = rand.Read(secret)
	return testDevice{endpoint: "https://web.push.apple.com/" + name, key: key, secret: secret}
}

func (d testDevice) body(change map[string]any) map[string]any {
	body := map[string]any{
		"endpoint": d.endpoint, "p256dh": base64.RawURLEncoding.EncodeToString(d.key.PublicKey().Bytes()), "auth": base64.RawURLEncoding.EncodeToString(d.secret),
		"knocks": true, "messages": true, "messageText": true, "events": true,
	}
	for key, value := range change {
		body[key] = value
	}
	return body
}

func (d testDevice) open(t *testing.T, sealed []byte) pushNote {
	t.Helper()
	salt, senderKey, record := sealed[:16], sealed[21:86], sealed[86:]
	sender, err := ecdh.P256().NewPublicKey(senderKey)
	if err != nil {
		t.Fatal(err)
	}
	shared, _ := d.key.ECDH(sender)
	material, _ := hkdf.Key(sha256.New, shared, d.secret, "WebPush: info\x00"+string(d.key.PublicKey().Bytes())+string(senderKey), 32)
	key, _ := hkdf.Key(sha256.New, material, salt, "Content-Encoding: aes128gcm\x00", 16)
	nonce, _ := hkdf.Key(sha256.New, material, salt, "Content-Encoding: nonce\x00", 12)
	block, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(block)
	plain, err := gcm.Open(nil, nonce, record, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(sealed) != 86+pushPaddedSize+16 {
		t.Fatalf("length gives the notification away: %d", len(sealed))
	}
	var note pushNote
	if err := json.Unmarshal([]byte(strings.TrimRight(string(plain), "\x00\x02")), &note); err != nil {
		t.Fatal(err)
	}
	return note
}

type pushRequest struct {
	url    string
	header http.Header
	body   []byte
}

type pushRecorder struct {
	sent   chan pushRequest
	status int
}

func (r *pushRecorder) RoundTrip(request *http.Request) (*http.Response, error) {
	body, _ := io.ReadAll(request.Body)
	r.sent <- pushRequest{url: request.URL.String(), header: request.Header, body: body}
	return &http.Response{StatusCode: r.status, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{}, Request: request}, nil
}

func (r *pushRecorder) next(t *testing.T) pushRequest {
	t.Helper()
	select {
	case request := <-r.sent:
		return request
	case <-time.After(5 * time.Second):
		t.Fatal("nothing was sent")
		return pushRequest{}
	}
}

// none waits until every queued job has run, then checks that none sent anything.
func (r *pushRecorder) none(t *testing.T, server *Server, why string) {
	t.Helper()
	ready, release := make(chan struct{}), make(chan struct{})
	for range pushWorkers {
		server.push.enqueue(func() { ready <- struct{}{}; <-release })
	}
	for range pushWorkers {
		<-ready
	}
	close(release)
	select {
	case request := <-r.sent:
		t.Fatalf("%s: sent to %s", why, request.url)
	default:
	}
}

func turnOnTestPush(t *testing.T, server *Server) *pushRecorder {
	t.Helper()
	t.Setenv("RAVEN_WEB_PUSH_CONTACT", "mailto:operator@example.org")
	server.startPush()
	if server.push == nil {
		t.Fatal("push did not start")
	}
	recorder := &pushRecorder{sent: make(chan pushRequest, 32), status: http.StatusCreated}
	server.push.client = &http.Client{Transport: recorder}
	server.push.messageDelay = 0
	return recorder
}

func TestPushIsOffUntilTheOperatorTurnsItOn(t *testing.T) {
	server, alice, bob, dm := chatPair(t)
	device := newTestDevice(t, "alice")
	chatDo(t, server, http.MethodPut, alice.token, "/v1/push/subscription", device.body(nil), http.StatusNotFound)
	if raw := string(getJSON(t, server, "", "/v1/server/properties", http.StatusOK)); strings.Contains(raw, `"push"`) {
		t.Fatal("announced while off")
	}
	chatSend(t, server, bob.token, dm.ID, "hi")
	turnOnTestPush(t, server)
	first := server.push.signer.public
	server.startPush()
	if server.push.signer.public != first {
		t.Fatal("the server's key changed, which would end every subscription")
	}
	if raw := string(getJSON(t, server, "", "/v1/server/properties", http.StatusOK)); !strings.Contains(raw, first) {
		t.Fatal("key not announced")
	}
}

func TestPushOpensOnlyKnownServices(t *testing.T) {
	for address, want := range map[string]bool{
		"https://web.push.apple.com/abc":                            true,
		"https://fcm.googleapis.com/fcm/send/abc":                   true,
		"https://updates.push.services.mozilla.com/wpush/v2/abc":    true,
		"https://wns2-par02p.notify.windows.com/w/?token=abc":       true,
		"http://web.push.apple.com/abc":                             false,
		"https://web.push.apple.com:8443/abc":                       false,
		"https://web.push.apple.com.example.org/abc":                false,
		"https://evilpush.apple.com/abc":                            false,
		"https://user@web.push.apple.com/abc":                       false,
		"https://127.0.0.1/abc":                                     false,
		"https://postgres:5432/":                                    false,
		"https://example.org/https://web.push.apple.com/":           false,
		"https://fcm.googleapis.com/" + strings.Repeat("a", 1024):   false,
	} {
		if got := pushEndpointAllowed(address); got != want {
			t.Errorf("%s: %v", address, got)
		}
	}
}

func TestPushMessageReachesAClosedDevice(t *testing.T) {
	server, alice, bob, dm := chatPair(t)
	recorder := turnOnTestPush(t, server)
	device := newTestDevice(t, "alice")
	path := "/v1/push/subscription"
	chatDo(t, server, http.MethodPut, alice.token, path, device.body(map[string]any{"endpoint": "https://example.org/x"}), http.StatusBadRequest)
	chatDo(t, server, http.MethodPut, alice.token, path, device.body(map[string]any{"auth": "abc"}), http.StatusBadRequest)
	chatDo(t, server, http.MethodPut, alice.token, path, device.body(nil), http.StatusNoContent)
	own := newTestDevice(t, "bob")
	chatDo(t, server, http.MethodPut, bob.token, path, own.body(nil), http.StatusNoContent)

	chatSend(t, server, bob.token, dm.ID, "**Come** down,  <@u:"+alice.user.ID+">")
	request := recorder.next(t)
	note := device.open(t, request.body)
	if request.url != device.endpoint || note.Kind != "message" || note.Open != "chat:"+dm.ID || note.Body != "Come down, @alice" {
		t.Fatalf("%s %+v", request.url, note)
	}
	for _, name := range []string{"Topic", "TTL", "Urgency", "Authorization"} {
		if value := request.header.Get(name); value == "" || strings.Contains(value, dm.ID) {
			t.Fatalf("%s: %q", name, value)
		}
	}
	recorder.none(t, server, "the sender's own device")

	chatSend(t, server, bob.token, dm.ID, "again")
	recorder.none(t, server, "within the gap")
	server.push.shown = map[string]time.Time{}

	// Front: Raven is on this device's screen.
	chatDo(t, server, http.MethodPost, alice.token, "/v1/push/front", map[string]any{"front": true}, http.StatusNoContent)
	chatSend(t, server, bob.token, dm.ID, "seen")
	recorder.none(t, server, "in front")
	chatDo(t, server, http.MethodPost, alice.token, "/v1/push/front", map[string]any{"front": false}, http.StatusNoContent)

	// Without the text, only who it is from.
	chatDo(t, server, http.MethodPut, alice.token, path, device.body(map[string]any{"messageText": false}), http.StatusNoContent)
	chatSend(t, server, bob.token, dm.ID, "secret")
	if note := device.open(t, recorder.next(t).body); note.Body != "Sent you a message" || note.Title == "" {
		t.Fatalf("%+v", note)
	}
	server.push.shown = map[string]time.Time{}

	chatDo(t, server, http.MethodPost, alice.token, "/v1/chat/conversations/"+dm.ID+"/notifications", map[string]string{"mode": "off"}, http.StatusOK)
	chatSend(t, server, bob.token, dm.ID, "muted")
	recorder.none(t, server, "muted")
	chatSend(t, server, bob.token, dm.ID, "<@u:"+alice.user.ID+"> muted")
	recorder.next(t)

	postJSON(t, server, alice.token, "/v1/presence", map[string]string{"state": "dnd"}, http.StatusOK)
	chatSend(t, server, bob.token, dm.ID, "<@u:"+alice.user.ID+"> dnd")
	recorder.none(t, server, "do not disturb")
}

func TestPushFollowsTheSignIn(t *testing.T) {
	server, alice, bob, dm := chatPair(t)
	recorder := turnOnTestPush(t, server)
	device := newTestDevice(t, "shared")
	path := "/v1/push/subscription"
	chatDo(t, server, http.MethodPut, alice.token, path, device.body(nil), http.StatusNoContent)
	// The same device, now signed in as someone else: it is theirs alone.
	chatDo(t, server, http.MethodPut, bob.token, path, device.body(nil), http.StatusNoContent)
	chatSend(t, server, bob.token, dm.ID, "for alice")
	recorder.none(t, server, "the earlier account")
	chatSend(t, server, alice.token, dm.ID, "for bob")
	recorder.next(t)

	// Gone at the push service: forgotten here.
	server.push.shown = map[string]time.Time{}
	recorder.status = http.StatusGone
	chatSend(t, server, alice.token, dm.ID, "one more")
	recorder.next(t)
	recorder.none(t, server, "settling")
	if n := countRows(t, server, `SELECT COUNT(*) FROM push_subscriptions`); n != 0 {
		t.Fatalf("%d subscriptions left", n)
	}

	recorder.status = http.StatusCreated
	chatDo(t, server, http.MethodPut, bob.token, path, device.body(nil), http.StatusNoContent)
	postJSON(t, server, bob.token, "/v1/auth/logout", nil, http.StatusNoContent)
	server.push.shown = map[string]time.Time{}
	chatSend(t, server, alice.token, dm.ID, "signed out")
	recorder.none(t, server, "signed out")
}

func TestPushKnock(t *testing.T) {
	server, alice, bob, _ := chatPair(t)
	recorder := turnOnTestPush(t, server)
	device := newTestDevice(t, "alice")
	chatDo(t, server, http.MethodPut, alice.token, "/v1/push/subscription", device.body(map[string]any{"messages": false}), http.StatusNoContent)
	postJSON(t, server, bob.token, "/v1/knocks", map[string]string{"toUserId": alice.user.ID}, http.StatusCreated)
	request := recorder.next(t)
	if note := device.open(t, request.body); note.Kind != "knock" || note.Open != "user:"+bob.user.ID || request.header.Get("Urgency") != "high" {
		t.Fatalf("%+v", note)
	}
}
