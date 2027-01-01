package handover

import (
	"bytes"
	"sync"
	"testing"
	"time"
)

const brief = 30 * time.Millisecond

func receive(r *Relay, id string, index int, length int64, wait time.Duration) chan *Chunk {
	out := make(chan *Chunk, 1)
	go func() {
		chunk, _ := r.Receive(id, "ann", index, length, Slots(length), wait)
		out <- chunk
	}()
	return out
}

func TestAChunkGoesAcrossAndIsForgotten(t *testing.T) {
	r := New(Budget)
	got := receive(r, "f", 3, 4, time.Second)
	wants := r.Poll("ann", []Offer{{ID: "f"}}, 8, time.Second)
	if len(wants) != 1 || len(wants[0].Chunks) != 1 || wants[0].Chunks[0] != 3 {
		t.Fatalf("wanted %+v", wants)
	}
	body := []byte("data")
	if !r.Deliver("f", 3, "h", body) {
		t.Fatal("refused a wanted chunk")
	}
	copy(body, "XXXX") // the HTTP server reuses its buffer
	chunk := <-got
	if chunk == nil || !bytes.Equal(chunk.Bytes, []byte("data")) || chunk.Hash != "h" || r.Used() != 4 {
		t.Fatalf("got %+v with %d in use", chunk, r.Used())
	}
	chunk.Close()
	chunk.Close()
	if r.Used() != 0 || len(r.transfers["f"].slots) != 0 {
		t.Fatalf("%d bytes stay", r.Used())
	}
	if r.Deliver("f", 3, "h", []byte("data")) || r.Deliver("f", 9, "h", []byte("data")) || r.Deliver("g", 0, "h", []byte("data")) {
		t.Fatal("took bytes nobody asked for")
	}
}

// A slow uplink can need longer for a chunk than one request waits. The chunk must not be
// asked for twice, and must be there for the next request.
func TestASlowChunkIsKeptForTheNextRequest(t *testing.T) {
	r := New(Budget)
	got := receive(r, "f", 0, 4, brief)
	r.Poll("ann", []Offer{{ID: "f"}}, 8, time.Second)
	if <-got != nil {
		t.Fatal("a chunk from nowhere")
	}
	if _, status := r.Receive("f", "ann", 0, 4, 8, brief); status != Arriving {
		t.Fatalf("status %v", status)
	}
	if wants := r.Poll("ann", []Offer{{ID: "f", Sending: []int{0}}}, 8, brief); len(wants) != 0 {
		t.Fatalf("asked again: %+v", wants)
	}
	if !r.Deliver("f", 0, "h", []byte("data")) {
		t.Fatal("refused the late chunk")
	}
	if chunk, _ := r.Receive("f", "ann", 0, 4, 8, brief); chunk == nil {
		t.Fatal("the late chunk was lost")
	} else {
		chunk.Close()
	}
}

func TestAChunkTheSenderLostIsAskedForAgain(t *testing.T) {
	r := New(Budget)
	got := receive(r, "f", 0, 4, time.Second)
	r.Poll("ann", []Offer{{ID: "f"}}, 8, time.Second)
	// It started again and brings nothing.
	if wants := r.Poll("ann", []Offer{{ID: "f"}}, 8, time.Second); len(wants) != 1 {
		t.Fatalf("wanted %+v", wants)
	}
	r.Deliver("f", 0, "h", []byte("data"))
	(<-got).Close()
	if r.Used() != 0 {
		t.Fatalf("%d bytes stay", r.Used())
	}
}

// A poll whose connection died must not take chunks with it.
func TestOnlyTheNewestPollIsGivenChunks(t *testing.T) {
	r := New(Budget)
	old := make(chan []Want, 1)
	go func() { old <- r.Poll("ann", []Offer{{ID: "f"}}, 8, 200*time.Millisecond) }()
	time.Sleep(brief)
	now := make(chan []Want, 1)
	go func() { now <- r.Poll("ann", []Offer{{ID: "f"}}, 8, time.Second) }()
	time.Sleep(brief)
	receive(r, "f", 0, 4, time.Second)
	if wants := <-now; len(wants) != 1 {
		t.Fatalf("newest poll got %+v", wants)
	}
	if wants := <-old; len(wants) != 0 {
		t.Fatalf("old poll got %+v", wants)
	}
}

func TestMemoryIsBoundedPerFileAndInAll(t *testing.T) {
	r := New(10)
	var group sync.WaitGroup
	for index := range 20 {
		group.Add(1)
		go func() {
			defer group.Done()
			if chunk, _ := r.Receive("f", "ann", index, 4, 5, 400*time.Millisecond); chunk != nil {
				chunk.Close()
			}
		}()
	}
	time.Sleep(brief)
	r.mu.Lock()
	slots := len(r.transfers["f"].slots)
	r.mu.Unlock()
	if slots != 5 {
		t.Fatalf("%d chunks of one file on the way", slots)
	}
	wants := r.Poll("ann", []Offer{{ID: "f"}}, 8, time.Second)
	if len(wants) != 1 || len(wants[0].Chunks) != 2 || r.Used() != 8 {
		t.Fatalf("gave out %+v with %d in use", wants, r.Used())
	}
	// Room comes free, and the sender hears at once.
	next := make(chan []Want, 1)
	go func() { next <- r.Poll("ann", []Offer{{ID: "f", Sending: wants[0].Chunks[1:]}}, 8, time.Second) }()
	time.Sleep(brief)
	if len(<-next) != 1 || r.Used() > 10 {
		t.Fatalf("%d in use", r.Used())
	}
	group.Wait()
	if Slots(512<<10) != 16 || Slots(4<<20) != 2 {
		t.Fatal("window")
	}
}

func TestEndingWakesEveryone(t *testing.T) {
	r := New(Budget)
	status := make(chan Status, 2)
	go func() { _, s := r.Receive("f", "ann", 0, 4, 8, time.Minute); status <- s }()
	go func() { _, s := r.Digest("f", "ann", time.Minute); status <- s }()
	time.Sleep(brief)
	r.Poll("ann", []Offer{{ID: "f"}}, 8, time.Second)
	r.End("f")
	if <-status != Ended || <-status != Ended || r.Used() != 0 {
		t.Fatalf("still going with %d in use", r.Used())
	}
}

func TestTheSweepLetsGoOfWhatNobodyTakes(t *testing.T) {
	r := New(Budget)
	now := time.Now()
	r.now = func() time.Time { return now }
	got := receive(r, "f", 0, 4, brief)
	r.Poll("ann", []Offer{{ID: "f"}}, 8, time.Second)
	<-got
	r.Deliver("f", 0, "h", []byte("data"))
	lost := receive(r, "g", 0, 4, brief)
	r.Poll("ann", []Offer{{ID: "g"}}, 8, time.Second)
	<-lost
	if r.Used() != 8 {
		t.Fatalf("%d in use", r.Used())
	}
	now = now.Add(2 * time.Minute)
	r.sweep()
	r.sweep()
	if r.Used() != 0 || len(r.transfers) != 0 {
		t.Fatalf("%d in use, %d kept", r.Used(), len(r.transfers))
	}
}

func TestTheDigestIsAskedForOnce(t *testing.T) {
	r := New(Budget)
	got := make(chan string, 1)
	go func() { d, _ := r.Digest("f", "ann", time.Second); got <- d }()
	if wants := r.Poll("ann", []Offer{{ID: "f"}}, 8, time.Second); len(wants) != 1 || !wants[0].Digest {
		t.Fatalf("wanted %+v", wants)
	}
	if wants := r.Poll("ann", []Offer{{ID: "f", Hashing: true}}, 8, brief); len(wants) != 0 {
		t.Fatalf("wanted %+v", wants)
	}
	r.SetDigest("f", "ann", "sum")
	if d := <-got; d != "sum" {
		t.Fatal(d)
	}
}
