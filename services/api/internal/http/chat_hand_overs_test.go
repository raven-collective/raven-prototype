package http

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strconv"
	"sync"
	"testing"
	"time"

	"raven/services/api/internal/auth"
	"raven/services/api/internal/database"
	"raven/services/api/internal/relay"
)

type handOverWait struct {
	Wanted []struct {
		ID     string `json:"id"`
		Chunks []int  `json:"chunks"`
		Digest bool   `json:"digest"`
	} `json:"wanted"`
	Ended []struct {
		ID    string `json:"id"`
		State string `json:"state"`
	} `json:"ended"`
	Limited bool `json:"limited"`
}

func handOverOffer(t *testing.T, s *Server, person chatPerson, conversation string, size int64) (ChatAttachment, ChatMessage) {
	t.Helper()
	input := chatFileInput(size)
	input["source"] = chatSourceHandOver
	a := chatDecode[attachmentPayload](t, chatDo(t, s, "POST", person.token, attachmentBase(conversation)+"/attachments", input, 201)).Attachment
	if a.Source != chatSourceHandOver || a.FileState != handOverOffered || a.ChunkSize != 512<<10 || len(a.Variants) != 0 {
		t.Fatalf("offer: %+v", a)
	}
	return a, attachmentSend(t, s, person.token, conversation, []string{a.ID}, 201)
}

func handOverPoll(t *testing.T, s *Server, person chatPerson, want int, files ...map[string]any) handOverWait {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"files": files, "room": 8})
	status, raw, _, err := chatFileRequest(s, "POST", person.token, "/v1/chat/hand-overs/wait", body, map[string]string{"Content-Type": "application/json"})
	if err != nil || status != want {
		t.Fatalf("wait: %d, want %d: %s %v", status, want, raw, err)
	}
	if want != 200 {
		return handOverWait{}
	}
	return chatDecode[handOverWait](t, raw)
}

func handOverChunk(body []byte, index int) []byte {
	return body[index*512<<10 : min(len(body), (index+1)*512<<10)]
}

// serveHandOver is a sending device, until stop is closed.
func serveHandOver(t *testing.T, s *Server, person chatPerson, conversation, id string, body []byte, stop chan struct{}) {
	for {
		select {
		case <-stop:
			return
		default:
		}
		for _, want := range handOverPoll(t, s, person, 200, map[string]any{"id": id}).Wanted {
			for _, index := range want.Chunks {
				if status, raw, err := putChunk(s, person, conversation, id, index, handOverChunk(body, index)); err != nil || status != 204 {
					t.Errorf("chunk %d: %d %s %v", index, status, raw, err)
				}
			}
			if want.Digest {
				chatDo(t, s, "POST", person.token, chatFilePath(conversation, id, "/digest"), map[string]string{"sha256": handOverDigest(body)}, 204)
			}
		}
	}
}

func handOverDigest(body []byte) string {
	all := sha256.New()
	for index := 0; index*512<<10 < len(body); index++ {
		sum := sha256.Sum256(handOverChunk(body, index))
		all.Write(sum[:])
	}
	return hex.EncodeToString(all.Sum(nil))
}

func shortWait(t *testing.T) {
	before := chatFileWait
	chatFileWait = 150 * time.Millisecond
	t.Cleanup(func() { chatFileWait = before })
}

func TestAHandOverPassesThroughAndIsNotStored(t *testing.T) {
	onBothStores(t, func(t *testing.T, kind string) {
		shortWait(t)
		s, alice, bob, dm, stored := chatFileSetup(t, kind)
		body := randomBytes(3*512<<10 + 77)
		a, m := handOverOffer(t, s, alice, dm.ID, int64(len(body)))

		// Nobody is sending yet: the other person is told to ask again.
		chatFileGet(t, s, bob, dm.ID, a.ID, "/chunks/0", 204, nil)

		stop := make(chan struct{})
		var serving sync.WaitGroup
		serving.Add(1)
		go func() { defer serving.Done(); serveHandOver(t, s, alice, dm.ID, a.ID, body, stop) }()
		got := make([][]byte, 4)
		var taking sync.WaitGroup
		for index := range got {
			taking.Add(1)
			go func() {
				defer taking.Done()
				for got[index] == nil {
					status, raw, header, err := chatFileRequest(s, "GET", bob.token, chatFilePath(dm.ID, a.ID, "/chunks/"+strconv.Itoa(index)), nil, nil)
					if err != nil || (status != 200 && status != 204) {
						t.Errorf("chunk %d: %d %s %v", index, status, raw, err)
						return
					}
					if status == 200 {
						sum := sha256.Sum256(raw)
						if header.Get(chatFileHashHeader) != hex.EncodeToString(sum[:]) || header.Get("Cache-Control") != "no-store" {
							t.Errorf("chunk %d: %v", index, header)
						}
						got[index] = raw
					}
				}
			}()
		}
		taking.Wait()
		if !bytes.Equal(bytes.Join(got, nil), body) {
			t.Fatal("what arrived is not what was sent")
		}
		var digest map[string]string
		for digest == nil {
			if status, raw, _, _ := chatFileRequest(s, "GET", bob.token, chatFilePath(dm.ID, a.ID, "/digest"), nil, nil); status == 200 {
				digest = chatDecode[map[string]string](t, raw)
			}
		}
		if digest["sha256"] != handOverDigest(body) {
			t.Fatal("digest")
		}
		chatDo(t, s, "POST", bob.token, chatFilePath(dm.ID, a.ID, "/received"), nil, 204)
		close(stop)
		serving.Wait()

		if stored() != 0 {
			t.Fatalf("%d objects in the store", stored())
		}
		for _, table := range []string{"chat_files", "chat_file_chunks", "chat_attachment_variants", "chat_object_purges"} {
			var rows int
			if err := s.db.QueryRow(`SELECT COUNT(*) FROM ` + table).Scan(&rows); err != nil || rows != 0 {
				t.Fatalf("%s has %d rows (%v)", table, rows, err)
			}
		}
		if s.handOvers.Used() != 0 {
			t.Fatalf("%d bytes still in memory", s.handOvers.Used())
		}
		if used := accountFiles(t, s, alice).UsedBytes; used != 0 {
			t.Fatalf("it counts %d bytes", used)
		}
		// Both see that it was received, and it can't be fetched again.
		if seen, err := s.loadChatMessage(s.db, dm.ID, m.ID, bob.user.ID, 0); err != nil || seen.Attachments[0].FileState != handOverReceived || seen.ChangedSeq <= m.Seq {
			t.Fatalf("after: %+v %v", seen, err)
		}
		chatFileGet(t, s, bob, dm.ID, a.ID, "/chunks/0", 409, nil)
		if ended := handOverPoll(t, s, alice, 200, map[string]any{"id": a.ID}).Ended; len(ended) != 1 || ended[0].State != handOverReceived {
			t.Fatalf("ended: %+v", ended)
		}
	})
}

func TestOnlyTheTwoPeopleCanUseAHandOver(t *testing.T) {
	shortWait(t)
	s, alice, bob, dm, _ := chatFileSetup(t, "disk")
	mallory := chatNewPerson(t, s, "mallory")
	chatBefriend(t, s, alice, mallory)
	body := randomBytes(1000)
	a, m := handOverOffer(t, s, alice, dm.ID, 1000)

	chatFileGet(t, s, mallory, dm.ID, a.ID, "/chunks/0", 404, nil)
	chatFileGet(t, s, mallory, dm.ID, a.ID, "/digest", 404, nil)
	chatDo(t, s, "POST", mallory.token, chatFilePath(dm.ID, a.ID, "/received"), nil, 404)
	if ended := handOverPoll(t, s, mallory, 200, map[string]any{"id": a.ID}).Ended; len(ended) != 1 || ended[0].State != "gone" {
		t.Fatalf("a stranger's poll: %+v", ended)
	}
	// Each has one part only: the sender can't take it, the receiver can't bring it.
	chatFileGet(t, s, alice, dm.ID, a.ID, "/chunks/0", 404, nil)
	if status, _, _ := putChunk(s, bob, dm.ID, a.ID, 0, body); status != 404 {
		t.Fatalf("the receiver sent: %d", status)
	}
	chatDo(t, s, "POST", bob.token, chatFilePath(dm.ID, a.ID, "/stop"), nil, 404)
	// Bytes nobody asked for are let go.
	if status, _, _ := putChunk(s, alice, dm.ID, a.ID, 0, body); status != 204 || s.handOvers.Used() != 0 {
		t.Fatalf("unasked: %d, %d in use", status, s.handOvers.Used())
	}
	if status, _, _ := putChunk(s, alice, dm.ID, a.ID, 0, body[1:]); status != 422 {
		t.Fatalf("a short chunk: %d", status)
	}
	chatDo(t, s, "POST", alice.token, "/v1/chat/forward", map[string]any{"messageIds": []string{m.ID}, "to": dm.ID, "clientForwardId": auth.NewID()}, 409)

	if _, err := s.db.Exec(`DELETE FROM friendships`); err != nil {
		t.Fatal(err)
	}
	chatFileGet(t, s, bob, dm.ID, a.ID, "/chunks/0", 403, nil)
}

func TestAHandOverIsRefusedWhereItCantWork(t *testing.T) {
	s, alice, bob, dm, _ := chatFileSetup(t, "disk")
	input := func() map[string]any { in := chatFileInput(5 << 30); in["source"] = chatSourceHandOver; return in }
	group := chatNewGroup(t, s, alice, "Team", bob)
	chatDo(t, s, "POST", alice.token, attachmentBase(group.ID)+"/attachments", input(), 422)
	// Larger than any stored file may be.
	chatDo(t, s, "POST", alice.token, attachmentBase(dm.ID)+"/attachments", input(), 201)
	if handOverChunkBytes(5<<30) != 512<<10 || handOverChunkBytes(16<<30) != 1<<20 || handOverChunkBytes(1<<40) != 4<<20 {
		t.Fatal("chunk sizes")
	}
	if _, ok := s.chatAttachmentCapabilities()["handOver"]; !ok {
		t.Fatal("not announced")
	}
	t.Setenv("RAVEN_HAND_OVER", "off")
	if _, ok := s.chatAttachmentCapabilities()["handOver"]; ok {
		t.Fatal("announced while off")
	}
	chatDo(t, s, "POST", alice.token, attachmentBase(dm.ID)+"/attachments", input(), 422)
}

func TestStoppingOrDeletingAHandOverEndsIt(t *testing.T) {
	s, alice, bob, dm, _ := chatFileSetup(t, "disk")
	a, _ := handOverOffer(t, s, alice, dm.ID, 1000)
	waiting := make(chan int, 1)
	go func() {
		status, _, _, _ := chatFileRequest(s, "GET", bob.token, chatFilePath(dm.ID, a.ID, "/chunks/0"), nil, nil)
		waiting <- status
	}()
	time.Sleep(100 * time.Millisecond)
	chatDo(t, s, "POST", alice.token, chatFilePath(dm.ID, a.ID, "/stop"), nil, 204)
	select {
	case status := <-waiting:
		if status != 409 {
			t.Fatalf("waiting receiver: %d", status)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the receiver still waits")
	}
	b, m := handOverOffer(t, s, alice, dm.ID, 1000)
	deleteForEveryone(t, s, alice, m)
	chatFileGet(t, s, bob, dm.ID, b.ID, "/chunks/0", 404, nil)
	if ended := handOverPoll(t, s, alice, 200, map[string]any{"id": a.ID}, map[string]any{"id": b.ID}).Ended; len(ended) != 2 || ended[0].State != chatFileStopped || ended[1].State != "gone" {
		t.Fatalf("ended: %+v", ended)
	}
}

func TestAHandOverRunsOutWhenNothingMoves(t *testing.T) {
	s, alice, bob, dm, _ := chatFileSetup(t, "disk")
	a, m := handOverOffer(t, s, alice, dm.ID, 1000)
	if err := s.expireHandOvers(time.Now().Add(handOverFor - time.Hour)); err != nil {
		t.Fatal(err)
	}
	s.keepHandOver(handOver{ID: a.ID, ActiveAt: database.Timestamp(time.Now().Add(-2 * time.Hour))})
	if err := s.expireHandOvers(time.Now().Add(handOverFor + time.Hour)); err != nil {
		t.Fatal(err)
	}
	seen, err := s.loadChatMessage(s.db, dm.ID, m.ID, bob.user.ID, 0)
	if err != nil || seen.Attachments[0].FileState != handOverExpired {
		t.Fatalf("%+v %v", seen, err)
	}
}

func TestTheDailyHandOverLimitPausesBothSides(t *testing.T) {
	shortWait(t)
	s, alice, bob, dm, _ := chatFileSetup(t, "disk")
	s.handOverUsage = relay.NewDailyUsage(1000)
	a, _ := handOverOffer(t, s, alice, dm.ID, 1000)
	s.handOverUsage.Add(alice.user.ID, 1000)
	if _, header := chatFileGet(t, s, bob, dm.ID, a.ID, "/chunks/0", 204, nil); header.Get(handOverHeader) != "limit" {
		t.Fatalf("receiver: %v", header)
	}
	if got := handOverPoll(t, s, alice, 200, map[string]any{"id": a.ID}); !got.Limited || len(got.Wanted) != 0 {
		t.Fatalf("sender: %+v", got)
	}
}
