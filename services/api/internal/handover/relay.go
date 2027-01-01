// Package handover passes a file's chunks from one person's device to another's. Chunks
// are held in memory only, between the request that brings one and the request that takes
// it. Nothing here touches a disk, a database or a store.
//
// The receiving device asks for the chunks it wants. The sending device keeps one
// long poll open, learns from it which chunks are wanted, and brings those and no others.
// What is held is therefore bounded by what has been asked for, whatever the file's size.
package handover

import (
	"slices"
	"sync"
	"time"
)

const (
	// Budget is the most chunk bytes held or on their way at once, for everyone together.
	Budget = 64 << 20
	// Window is the most of one file that is held or on its way at once.
	Window = 8 << 20

	// senderGone is how long after its last poll a sending device counts as gone. Polls
	// last 25 seconds and follow each other at once.
	senderGone = 40 * time.Second
	// unclaimedFor is how long a chunk that arrived waits for a receiver that stopped
	// asking, for example while it reconnects.
	unclaimedFor = 60 * time.Second
	sweepEvery   = 10 * time.Second
)

// Status is how waiting for a chunk ended.
type Status int

const (
	// Arrived: the chunk is here.
	Arrived Status = iota
	// Waiting: the sending device has not been asked for it yet, or is not connected.
	Waiting
	// Arriving: the sending device is bringing it, and the wait ran out first.
	Arriving
	// Ended: the hand-over was stopped or finished meanwhile.
	Ended
)

// Offer is one file a sending device can bring, as its poll names it.
type Offer struct {
	ID string
	// Sending lists the chunks it is bringing right now. Any other chunk it was given
	// before is up for asking again.
	Sending []int
	// Hashing says that it is already working out the digest.
	Hashing bool
}

// Want is what a sending device should bring for one file.
type Want struct {
	ID     string
	Chunks []int
	Digest bool
}

// Relay holds every hand-over that is moving now.
type Relay struct {
	mu        sync.Mutex
	now       func() time.Time
	budget    int64
	used      int64
	transfers map[string]*transfer
	// owners are closed to wake a sending device's poll.
	owners map[string]chan struct{}
	// full is set when a chunk had to wait for room.
	full     bool
	sweeping bool
}

type transfer struct {
	owner string
	slots map[int]*slot
	// room is closed when a slot goes, for a request the window had no place for.
	room chan struct{}
	// poll counts polls naming this file. Only the newest may be given chunks: an older
	// one may be answering a connection that is gone.
	poll         int
	polled       time.Time
	touched      time.Time
	digest       string
	digestWanted int
	digestReady  chan struct{}
	ended        bool
}

type slot struct {
	length  int64
	waiting int
	reading int
	claimed bool
	body    []byte
	hash    string
	ready   chan struct{}
	arrived time.Time
}

func New(budget int64) *Relay {
	return &Relay{now: time.Now, budget: budget, transfers: map[string]*transfer{}, owners: map[string]chan struct{}{}}
}

// Slots is how many chunks of this size one file may have on the way.
func Slots(chunk int64) int { return int(max(2, Window/max(1, chunk))) }

func (r *Relay) transfer(id, owner string) *transfer {
	t := r.transfers[id]
	if t == nil {
		t = &transfer{owner: owner, slots: map[int]*slot{}, room: make(chan struct{}), digestReady: make(chan struct{})}
		r.transfers[id] = t
	}
	t.touched = r.now()
	if !r.sweeping {
		r.sweeping = true
		time.AfterFunc(sweepEvery, r.sweep)
	}
	return t
}

func (r *Relay) wake(owner string) {
	if c := r.owners[owner]; c != nil {
		close(c)
		delete(r.owners, owner)
	}
}

func (r *Relay) wakeAll() {
	r.full = false
	for owner := range r.owners {
		r.wake(owner)
	}
}

func (r *Relay) release(length int64) {
	r.used -= length
	if r.full {
		r.wakeAll()
	}
}

// drop removes a slot nobody needs and gives its memory back.
func (r *Relay) drop(t *transfer, index int) {
	s := t.slots[index]
	if s == nil {
		return
	}
	delete(t.slots, index)
	if s.claimed || s.body != nil {
		r.release(s.length)
	}
	close(t.room)
	t.room = make(chan struct{})
}

// Chunk is a chunk that arrived. Close lets its memory go.
type Chunk struct {
	Bytes []byte
	Hash  string
	close func()
	once  sync.Once
}

func (c *Chunk) Close() { c.once.Do(c.close) }

// Receive waits for one chunk of a file, asking its sending device for it.
func (r *Relay) Receive(id, owner string, index int, length int64, slots int, timeout time.Duration) (*Chunk, Status) {
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	r.mu.Lock()
	defer r.mu.Unlock()
	t := r.transfer(id, owner)
	s := t.slots[index]
	for s == nil {
		if len(t.slots) >= slots {
			// A chunk that arrived for a request that never came back makes way.
			for other, old := range t.slots {
				if old.body != nil && old.waiting == 0 && old.reading == 0 {
					r.drop(t, other)
					break
				}
			}
		}
		if len(t.slots) < slots {
			s = &slot{length: length, ready: make(chan struct{})}
			t.slots[index] = s
			break
		}
		room := t.room
		r.mu.Unlock()
		timedOut := false
		select {
		case <-room:
		case <-deadline.C:
			timedOut = true
		}
		r.mu.Lock()
		if t.ended {
			return nil, Ended
		}
		if timedOut {
			return nil, Waiting
		}
		s = t.slots[index]
	}
	s.waiting++
	if s.body == nil {
		if !s.claimed {
			r.wake(owner)
		}
		ready := s.ready
		r.mu.Unlock()
		select {
		case <-ready:
		case <-deadline.C:
		}
		r.mu.Lock()
	}
	s.waiting--
	t.touched = r.now()
	if t.ended {
		return nil, Ended
	}
	if s.body == nil {
		if s.claimed {
			return nil, Arriving
		}
		if s.waiting == 0 && t.slots[index] == s {
			r.drop(t, index)
		}
		return nil, Waiting
	}
	s.reading++
	return &Chunk{Bytes: s.body, Hash: s.hash, close: func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		s.reading--
		t.touched = r.now()
		if s.reading == 0 && s.waiting == 0 && t.slots[index] == s {
			r.drop(t, index)
		}
	}}, Arrived
}

// Deliver brings a chunk. False means that nobody wants it any more, which is no fault of
// the sender's: the bytes are let go. The bytes are copied.
func (r *Relay) Deliver(id string, index int, hash string, body []byte) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	t := r.transfers[id]
	if t == nil {
		return false
	}
	s := t.slots[index]
	if s == nil || s.body != nil || s.length != int64(len(body)) || (!s.claimed && s.waiting == 0) {
		return false
	}
	if !s.claimed {
		r.used += s.length
	}
	s.claimed = false
	s.body, s.hash, s.arrived = slices.Clone(body), hash, r.now()
	t.touched = s.arrived
	close(s.ready)
	return true
}

// Poll is a sending device saying what it can bring. It waits until something is wanted,
// and then hands out at most room chunks.
func (r *Relay) Poll(owner string, offers []Offer, room int, timeout time.Duration) []Want {
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	r.mu.Lock()
	defer r.mu.Unlock()
	polls := make([]int, len(offers))
	for i, offer := range offers {
		t := r.transfer(offer.ID, owner)
		t.poll++
		polls[i] = t.poll
		t.polled = r.now()
		for index, s := range t.slots {
			if s.claimed && !slices.Contains(offer.Sending, index) {
				r.unclaim(t, index)
			}
		}
	}
	defer func() {
		for i, offer := range offers {
			if t := r.transfers[offer.ID]; t != nil && t.poll == polls[i] {
				t.polled = r.now()
			}
		}
	}()
	for {
		wants := r.wanted(offers, polls, room)
		if len(wants) > 0 {
			return wants
		}
		wake := r.owners[owner]
		if wake == nil {
			wake = make(chan struct{})
			r.owners[owner] = wake
		}
		r.mu.Unlock()
		timedOut := false
		select {
		case <-wake:
		case <-deadline.C:
			timedOut = true
		}
		r.mu.Lock()
		if timedOut {
			return nil
		}
	}
}

func (r *Relay) unclaim(t *transfer, index int) {
	s := t.slots[index]
	s.claimed = false
	r.release(s.length)
	if s.waiting == 0 {
		r.drop(t, index)
	}
}

// wanted takes one chunk from each file in turn, so a large file does not hold up a small one.
func (r *Relay) wanted(offers []Offer, polls []int, room int) []Want {
	wants := make([]Want, 0, len(offers))
	open := make([][]int, len(offers))
	for i, offer := range offers {
		t := r.transfers[offer.ID]
		if t == nil || t.poll != polls[i] {
			continue
		}
		for index, s := range t.slots {
			if s.body == nil && !s.claimed && s.waiting > 0 {
				open[i] = append(open[i], index)
			}
		}
		slices.Sort(open[i])
	}
	given := make([][]int, len(offers))
	for more := true; more && room > 0; {
		more = false
		for i, offer := range offers {
			if len(open[i]) == 0 || room == 0 {
				continue
			}
			s := r.transfers[offer.ID].slots[open[i][0]]
			if r.used+s.length > r.budget {
				r.full = true
				continue
			}
			s.claimed = true
			r.used += s.length
			given[i] = append(given[i], open[i][0])
			open[i] = open[i][1:]
			room--
			more = true
		}
	}
	for i, offer := range offers {
		t := r.transfers[offer.ID]
		digest := t != nil && t.poll == polls[i] && t.digestWanted > 0 && t.digest == "" && !offer.Hashing
		if len(given[i]) > 0 || digest {
			wants = append(wants, Want{ID: offer.ID, Chunks: given[i], Digest: digest})
		}
	}
	return wants
}

// Digest waits for the sending device to say what the whole file adds up to.
func (r *Relay) Digest(id, owner string, timeout time.Duration) (string, Status) {
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	r.mu.Lock()
	defer r.mu.Unlock()
	t := r.transfer(id, owner)
	if t.digest == "" {
		t.digestWanted++
		r.wake(owner)
		ready := t.digestReady
		r.mu.Unlock()
		select {
		case <-ready:
		case <-deadline.C:
		}
		r.mu.Lock()
		t.digestWanted--
		t.touched = r.now()
	}
	switch {
	case t.ended:
		return "", Ended
	case t.digest == "":
		return "", Waiting
	}
	return t.digest, Arrived
}

// SetDigest is the sending device's answer.
func (r *Relay) SetDigest(id, owner, digest string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	t := r.transfer(id, owner)
	if t.digest == "" {
		close(t.digestReady)
	}
	t.digest = digest
}

// End forgets a hand-over and wakes everything that waits for it.
func (r *Relay) End(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	t := r.transfers[id]
	if t == nil {
		return
	}
	t.ended = true
	delete(r.transfers, id)
	for index, s := range t.slots {
		if s.body == nil {
			close(s.ready)
		}
		r.drop(t, index)
	}
	if t.digest == "" {
		close(t.digestReady)
	}
	r.wake(t.owner)
}

// Used is how many bytes are held or on their way.
func (r *Relay) Used() int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.used
}

func (r *Relay) sweep() {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	for id, t := range r.transfers {
		gone := now.Sub(t.polled) > senderGone
		for index, s := range t.slots {
			switch {
			case s.claimed && gone:
				r.unclaim(t, index)
			case s.body != nil && s.waiting == 0 && s.reading == 0 && now.Sub(s.arrived) > unclaimedFor:
				r.drop(t, index)
			}
		}
		if len(t.slots) == 0 && t.digestWanted == 0 && gone && now.Sub(t.touched) > unclaimedFor {
			delete(r.transfers, id)
		}
	}
	r.sweeping = len(r.transfers) > 0
	if r.sweeping {
		time.AfterFunc(sweepEvery, r.sweep)
	}
}
