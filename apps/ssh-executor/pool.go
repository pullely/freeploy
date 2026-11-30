// Derived from coollabsio/coolify@91b7e3e:app/Helpers/SshMultiplexingHelper.php (Apache-2.0), modified.
//
// DP-137: connections kept open between batches, as Coolify's SSH multiplexing keeps one ControlMaster per server
// (ControlPersist). Each /exec and /upload used to dial and authenticate again — a TCP and SSH handshake per command
// of a deployment. Now a batch opens a session on the server's open connection, and dials only when there is none,
// when it went away (its keepalive failed, or opening a session fails or hangs) or when it was idle for poolIdle.
//
// A connection is kept per (host, port, user, private key, pinned host key): a pinned key that changed is a
// different entry, so a connection is never used against a key it was not checked with. Only the open connection is
// kept, never the request; the key itself stays where it was, in the request that dialled.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// poolIdle is how long an unused connection stays open (the SshSession sleeps after ten idle minutes anyway).
const poolIdle = 10 * time.Minute

type pooled struct {
	client   *ssh.Client
	seen     string
	cancel   context.CancelFunc
	lastUsed time.Time // under connPool.mu, as are inUse and retired
	inUse    int
	retired  bool
}

type connPool struct {
	mu      sync.Mutex
	entries map[string]*pooled
}

var pool = &connPool{entries: map[string]*pooled{}}

func poolKey(c Conn) string {
	h := sha256.New()
	for _, part := range []string{c.Host, strconv.Itoa(c.Port), c.User, c.PrivateKey, c.HostKey} {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}

// drop closes the entry's connection and forgets it, if it is still the one kept.
func (p *connPool) drop(key string, e *pooled) {
	p.mu.Lock()
	if p.entries[key] == e {
		delete(p.entries, key)
	}
	p.mu.Unlock()
	e.cancel()
	_ = e.client.Close()
}

// newSessionWithin opens a session, or gives up after `within` (a connection that died without a word).
func newSessionWithin(c *ssh.Client, within time.Duration) (*ssh.Session, error) {
	type result struct {
		s   *ssh.Session
		err error
	}
	ch := make(chan result, 1)
	go func() {
		s, err := c.NewSession()
		ch <- result{s, err}
	}()
	select {
	case r := <-ch:
		return r.s, r.err
	case <-time.After(within):
		go func() {
			if r := <-ch; r.s != nil {
				_ = r.s.Close()
			}
		}()
		return nil, errors.New("opening an SSH session timed out")
	}
}

// session opens a session on the server's kept connection, or on a new one. `release` ends the session; `broken`
// is called instead when the connection must not be used again (a timeout killed the batch).
func (p *connPool) session(ctx context.Context, c Conn) (sess *ssh.Session, seen string, release func(), broken func(), err error) {
	key := poolKey(c)
	timeout := time.Duration(c.ConnectTimeout) * time.Second
	if timeout <= 0 {
		timeout = defaultConnectTimeout * time.Second
	}
	p.mu.Lock()
	e := p.entries[key]
	if e != nil {
		e.lastUsed = time.Now()
		e.inUse++
	}
	p.mu.Unlock()
	if e != nil {
		if s, err := newSessionWithin(e.client, timeout); err == nil {
			rel, brk := p.handles(key, e, s)
			return s, e.seen, rel, brk, nil
		}
		p.done(e)
		p.drop(key, e)
	}
	client, seen, err := dial(ctx, c)
	if err != nil {
		return nil, seen, nil, nil, err
	}
	life, cancel := context.WithCancel(context.Background())
	e = &pooled{client: client, seen: seen, lastUsed: time.Now(), cancel: cancel, inUse: 1}
	interval := c.ServerInterval
	if interval <= 0 {
		interval = defaultServerInterval
	}
	go func() {
		keepAlive(life, client, time.Duration(interval)*time.Second)
		// The keepalive stopped: the connection failed, or it was dropped.
		p.drop(key, e)
	}()
	go p.closeWhenIdle(life, key, e)
	s, err := client.NewSession()
	if err != nil {
		p.drop(key, e)
		return nil, seen, nil, nil, err
	}
	p.mu.Lock()
	if old := p.entries[key]; old != nil && old != e {
		// Another batch dialled at the same time: the newer connection is kept, the other closes once it is unused.
		old.retired = true
	}
	p.entries[key] = e
	p.mu.Unlock()
	rel, brk := p.handles(key, e, s)
	return s, seen, rel, brk, nil
}

// done: a batch stopped using the entry.
func (p *connPool) done(e *pooled) {
	p.mu.Lock()
	e.inUse--
	e.lastUsed = time.Now()
	p.mu.Unlock()
}

func (p *connPool) handles(key string, e *pooled, s *ssh.Session) (release func(), broken func()) {
	var once sync.Once
	release = func() { once.Do(func() { _ = s.Close(); p.done(e) }) }
	broken = func() { once.Do(func() { _ = s.Close(); p.done(e); p.drop(key, e) }) }
	return release, broken
}

func (p *connPool) closeWhenIdle(life context.Context, key string, e *pooled) {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-life.Done():
			return
		case <-t.C:
			p.mu.Lock()
			unused := e.inUse == 0 && (e.retired || time.Since(e.lastUsed) > poolIdle)
			p.mu.Unlock()
			if unused {
				p.drop(key, e)
				return
			}
		}
	}
}
