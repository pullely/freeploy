// Derived from coollabsio/coolify@91b7e3e:docker/coolify-terminal/terminal-server.js and terminal-utils.js
// (Apache-2.0), modified.
//
// DP-192: the terminal. Coolify's terminal server is a Node process next to Coolify that spawns `ssh -tt … <command>`
// in a PTY (node-pty) for each browser WebSocket and pipes the two. Here the SSH client is this service: a WebSocket on
// GET /terminal opens a session on the server's kept connection (pool.go), asks for a PTY (RequestTTY=yes) and starts
// the remote command Coolify's TerminalSessionService::redeem() builds — the host shell, `docker exec -it … sh -c …`
// or `docker attach` — which deploy-core-worker sends, with the connection, in the X-Freeploy-Terminal header. Only the
// SshSession Durable Object reaches this service; the worker checked the user, the team, the server and the one-time
// token before it asked for the upgrade. Nothing of the request (the key, the command, the keystrokes) is logged.
//
// The messages are terminal-server.js's, after the token was redeemed:
//
//	browser → { "message": "<keys>" } | { "resize": { "cols", "rows" } } | { "pause": … } | { "resume": … }
//	          | { "ping": true } | { "checkActive": "force" | … }
//	server  → text "pty-ready", "pty-exited", "pong", "true"/"false", "Terminal session ended: <why>",
//	          an error text when the session could not start; binary frames: the PTY's output.
//
// Kept from Coolify: the PTY's name and first size (xterm-color, 80×30), the resize bounds (1..1000, else 80/30), the
// 8-hour maximum, the idle limit (TERMINAL_IDLE_TIMEOUT_SECONDS: 0, off — output counts as activity), the 30-second
// WebSocket heartbeat, and how a session ends: Ctrl-C and `kill -TERM -$$ && exit` written to the shell up to five
// times (a docker exec does not end with its SSH session, moby/moby#9098), or for `docker attach` the detach keys
// Ctrl-P Ctrl-Q up to three times, then the SSH session is closed.
//
// DP-235: Coolify's terminal server asks Coolify every 60 seconds whether the user may keep each PTY
// (watchTerminalSession(), POST /terminal/session/check) and ends it on a refusal. This service holds no session or
// secret to ask with, so the server's SshSession Durable Object asks deploy-core-worker's check on its behalf
// (terminal/live.ts) and ends a session here by its id: the header's `session`, GET /terminal/sessions (the live ids)
// and POST /terminal/close { session, reason } — "revoked" (access to this terminal was revoked) or "unverified"
// (TERMINAL_SESSION_CHECK_MAX_FAILURES checks in a row could not be answered).
//
// DP-236: the terminal server reports each PTY's end to Coolify with its reason (reportTerminalSessionEnd(): exited,
// disconnected, idle, max_duration, revoked), which writes terminal.session.ended to the audit log. Here GET
// /terminal/sessions also lists the ends of the last ten minutes ({ session, reason, endedAt }), which the SshSession
// reads on its next check and writes to the audit log.
package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
)

// TerminalHeader carries the session: base64 of the JSON terminalRequest.
const TerminalHeader = "X-Freeploy-Terminal"

// MaxTerminalSession is MAX_TERMINAL_SESSION_TIMEOUT_SECONDS.
const MaxTerminalSession = 8 * time.Hour

var (
	// terminalIdleTimeout is TERMINAL_IDLE_TIMEOUT_SECONDS: 0 turns the idle limit off.
	terminalIdleTimeout time.Duration = 0
	// terminalCheckInterval is TERMINAL_SESSION_CHECK_INTERVAL_MS: how often the idle limit is checked.
	terminalCheckInterval = 60 * time.Second
	// terminalHeartbeat is HEARTBEAT_INTERVAL_MS: a WebSocket ping; a socket that missed the last pong is ended.
	terminalHeartbeat = 30 * time.Second
	// maxTerminalSession is MaxTerminalSession (shorter in tests).
	maxTerminalSession = MaxTerminalSession
	// terminalKillWait is the 500 ms between two attempts to end the shell.
	terminalKillWait = 500 * time.Millisecond
)

// limits are a session's timers, read once when it starts.
type limits struct{ idle, check, heartbeat, max, killWait time.Duration }

func currentLimits() limits {
	return limits{terminalIdleTimeout, terminalCheckInterval, terminalHeartbeat, maxTerminalSession, terminalKillWait}
}

// Coolify's texts (terminal-server.js).
const (
	PtyReady          = "pty-ready"
	PtyExited         = "pty-exited"
	sessionEndedIdle  = "Terminal session ended: no input or output for %d minutes."
	sessionEndedMax   = "Terminal session ended: it reached the maximum duration of 8 hours."
	sessionEndRevoked = "Terminal session ended: access to this terminal was revoked."
	// sessionEndUnverified is watchTerminalSession()'s notice after TERMINAL_SESSION_CHECK_MAX_FAILURES failed checks.
	sessionEndUnverified = "Terminal session ended: Coolify could not verify access to this terminal."
	// killScript is what killPtyProcess() writes after Ctrl-C.
	killScript = "set +o history\nkill -TERM -$$ && exit\nset -o history\n"
	// detachKeys is constants.terminal.detach_keys (ctrl-p,ctrl-q) as bytes.
	detachKeys = "\x10\x11"
)

type terminalRequest struct {
	Conn    Conn   `json:"conn"`
	Command string `json:"command"`
	// Attach: a `docker attach` session, which is detached, not killed (isAttachCommand()).
	Attach bool `json:"attach"`
	// Session: redeem()'s session_id, by which the SshSession Durable Object checks and ends this session (DP-235).
	Session string `json:"session,omitempty"`
}

// ParseTerminalHeader reads the X-Freeploy-Terminal header.
func ParseTerminalHeader(v string) (terminalRequest, error) {
	var req terminalRequest
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(v))
	if err != nil {
		return req, errors.New("the terminal header is not base64")
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return req, errors.New("the terminal header is not JSON")
	}
	if req.Conn.Host == "" || req.Conn.PrivateKey == "" || strings.TrimSpace(req.Command) == "" {
		return req, errors.New("the terminal header has no connection or command")
	}
	return req, nil
}

// TerminalDimension is terminalDimension(): an integer in 1..1000, else the fallback.
func TerminalDimension(v any, fallback int) int {
	f, ok := v.(float64)
	if !ok || f != float64(int(f)) || f <= 0 || f > 1000 {
		return fallback
	}
	return int(f)
}

// terminal is one live session: its socket, its SSH session and its state.
type terminal struct {
	id      string // the header's session; "" without one
	ws      *websocket.Conn
	sess    *ssh.Session
	stdin   io.Writer
	attach  bool
	lim     limits
	wmu     sync.Mutex // one writer at a time on the socket
	mu      sync.Mutex
	last    time.Time // the last input or output
	active  bool
	ending  bool   // a reason to end it was given
	reason  string // why it ended (DP-236): idle, max_duration, revoked; else exited or disconnected
	ended   chan struct{}
	endOnce sync.Once
	paused  bool
	resumed *sync.Cond
}

var terminals = struct {
	sync.Mutex
	all map[*terminal]struct{}
}{all: map[*terminal]struct{}{}}

func (t *terminal) send(kind int, data []byte) error {
	t.wmu.Lock()
	defer t.wmu.Unlock()
	_ = t.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return t.ws.WriteMessage(kind, data)
}

func (t *terminal) text(s string) { _ = t.send(websocket.TextMessage, []byte(s)) }

func (t *terminal) touch() {
	t.mu.Lock()
	t.last = time.Now()
	t.mu.Unlock()
}

func (t *terminal) isActive() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.active
}

// kill is killPtyProcess() / detachPtyProcess(): ask the shell (or docker attach) to end, then close the session.
func (t *terminal) kill() {
	t.endOnce.Do(func() {
		// A paused output is read again, so the session's end is seen.
		t.mu.Lock()
		t.paused = false
		t.mu.Unlock()
		t.resumed.Broadcast()
		go func() {
			keys, attempts := "\x03"+killScript, 5
			if t.attach {
				keys, attempts = detachKeys, 3
			}
			for i := 0; i < attempts; i++ {
				if !t.isActive() {
					return
				}
				_, _ = io.WriteString(t.stdin, keys)
				select {
				case <-t.ended:
					return
				case <-time.After(t.lim.killWait):
				}
			}
			// Ending the SSH session makes sshd hang up the remote side.
			_ = t.sess.Close()
		}()
	})
}

// end is endTerminalSession(): the reason (userSession.endReason), the notice, then kill.
func (t *terminal) end(reason, notice string) {
	t.mu.Lock()
	first := t.active && !t.ending
	t.ending = true
	if first {
		t.reason = reason
	}
	t.mu.Unlock()
	if !first {
		return // one reason only (endReason)
	}
	t.text(notice)
	t.kill()
}

func (t *terminal) handle(raw []byte) {
	var msg map[string]any
	if json.Unmarshal(raw, &msg) != nil || msg == nil {
		return // Coolify ignores a message that is not a JSON object.
	}
	for key, value := range msg {
		switch key {
		case "ping":
			t.text("pong")
		case "checkActive":
			if value == "force" && t.isActive() {
				t.kill()
			} else if t.isActive() {
				t.text("true")
			} else {
				t.text("false")
			}
		case "message":
			if s, ok := value.(string); ok && t.isActive() {
				t.touch()
				_, _ = io.WriteString(t.stdin, s)
			}
		case "resize":
			if size, ok := value.(map[string]any); ok && t.isActive() {
				_ = t.sess.WindowChange(TerminalDimension(size["rows"], 30), TerminalDimension(size["cols"], 80))
			}
		case "pause", "resume":
			t.mu.Lock()
			t.paused = key == "pause"
			t.mu.Unlock()
			t.resumed.Broadcast()
		}
	}
}

func (t *terminal) pumpOutput(r io.Reader, done chan<- struct{}) {
	defer close(done)
	buf := make([]byte, 32*1024)
	for {
		t.mu.Lock()
		for t.paused && t.active {
			t.resumed.Wait()
		}
		t.mu.Unlock()
		n, err := r.Read(buf)
		if n > 0 {
			t.touch() // output counts as activity, so `docker logs -f` is not idle
			if t.send(websocket.BinaryMessage, append([]byte(nil), buf[:n]...)) != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  32 * 1024,
	WriteBufferSize: 32 * 1024,
	// Only the SshSession Durable Object reaches this service; the browser's origin was checked by the worker.
	CheckOrigin: func(*http.Request) bool { return true },
}

func handleTerminal(w http.ResponseWriter, r *http.Request) {
	req, err := ParseTerminalHeader(r.Header.Get(TerminalHeader))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	runTerminal(ws, req)
}

func closeSocket(ws *websocket.Conn, code int, reason string) {
	_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
}

func runTerminal(ws *websocket.Conn, req terminalRequest) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sess, _, release, _, err := pool.session(ctx, req.Conn)
	if err != nil {
		// Coolify's rejections are plain text before any PTY starts; the socket then closes cleanly (no reconnect).
		_ = ws.WriteMessage(websocket.TextMessage, []byte(err.Error()))
		closeSocket(ws, websocket.CloseNormalClosure, "")
		return
	}
	defer release()
	lim := currentLimits()
	t := &terminal{id: req.Session, ws: ws, sess: sess, attach: req.Attach, lim: lim, last: time.Now(), ended: make(chan struct{})}
	t.resumed = sync.NewCond(&t.mu)
	stdin, err1 := sess.StdinPipe()
	stdout, err2 := sess.StdoutPipe()
	// A PTY has one output; stderr is read too, so an error of the server before the PTY is shown.
	stderr, err3 := sess.StderrPipe()
	if err1 != nil || err2 != nil || err3 != nil {
		t.text("Could not start the terminal session.")
		closeSocket(ws, websocket.CloseNormalClosure, "")
		return
	}
	t.stdin = stdin
	modes := ssh.TerminalModes{ssh.ECHO: 1, ssh.TTY_OP_ISPEED: 14400, ssh.TTY_OP_OSPEED: 14400}
	if err := sess.RequestPty("xterm-color", 30, 80, modes); err != nil {
		t.text("Could not start the terminal session: the server refused a terminal.")
		closeSocket(ws, websocket.CloseNormalClosure, "")
		return
	}
	if err := sess.Start(req.Command); err != nil {
		t.text("Could not start the terminal session.")
		closeSocket(ws, websocket.CloseNormalClosure, "")
		return
	}
	t.active = true
	terminals.Lock()
	terminals.all[t] = struct{}{}
	terminals.Unlock()
	defer func() {
		terminals.Lock()
		delete(terminals.all, t)
		terminals.Unlock()
	}()
	t.text(PtyReady)

	outDone, errDone := make(chan struct{}), make(chan struct{})
	go t.pumpOutput(stdout, outDone)
	go t.pumpOutput(stderr, errDone)
	exited := make(chan struct{})
	go func() {
		<-outDone
		<-errDone
		_ = sess.Wait()
		t.mu.Lock()
		t.active = false
		t.mu.Unlock()
		t.resumed.Broadcast()
		close(t.ended)
		close(exited)
	}()

	// The heartbeat: a socket that did not answer the last ping is ended (ws.terminate()).
	_ = ws.SetReadDeadline(time.Now().Add(2*lim.heartbeat + 5*time.Second))
	ws.SetPongHandler(func(string) error {
		return ws.SetReadDeadline(time.Now().Add(2*lim.heartbeat + 5*time.Second))
	})
	go func() {
		ping := time.NewTicker(lim.heartbeat)
		check := time.NewTicker(lim.check)
		max := time.NewTimer(lim.max)
		defer ping.Stop()
		defer check.Stop()
		defer max.Stop()
		for {
			select {
			case <-exited:
				return
			case <-ping.C:
				t.wmu.Lock()
				_ = ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second))
				t.wmu.Unlock()
			case <-check.C:
				t.mu.Lock()
				idle := time.Since(t.last)
				t.mu.Unlock()
				if lim.idle > 0 && idle >= lim.idle {
					t.end("idle", fmt.Sprintf(sessionEndedIdle, int(lim.idle/time.Minute)))
				}
			case <-max.C:
				t.end("max_duration", sessionEndedMax)
			}
		}
	}()

	reads := make(chan struct{})
	go func() {
		defer close(reads)
		for {
			_, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			_ = ws.SetReadDeadline(time.Now().Add(2*lim.heartbeat + 5*time.Second))
			t.handle(data)
		}
	}()

	select {
	case <-exited:
		t.text(PtyExited)
		closeSocket(ws, websocket.CloseNormalClosure, "")
		t.recordEnd("exited")
	case <-reads:
		// The browser went away (handleClose): the shell is ended, not left running.
		t.kill()
		select {
		case <-exited:
		case <-time.After(10 * lim.killWait):
			_ = sess.Close()
		}
		t.recordEnd("disconnected")
	}
}

// endedTerminal is one session's end, kept for the SshSession's audit log (DP-236, reportTerminalSessionEnd()).
type endedTerminal struct {
	Session string `json:"session"`
	Reason  string `json:"reason"`
	// EndedAt is epoch milliseconds.
	EndedAt int64 `json:"endedAt"`
}

// endedKeep is how long an end is listed: the SshSession asks every minute while a session is live.
const endedKeep = 10 * time.Minute

var ended = struct {
	sync.Mutex
	all []endedTerminal
}{}

// recordEnd keeps the session's end with its reason: the one end() was given, else the fallback.
func (t *terminal) recordEnd(fallback string) {
	if t.id == "" {
		return
	}
	t.mu.Lock()
	reason := t.reason
	t.mu.Unlock()
	if reason == "" {
		reason = fallback
	}
	now := time.Now()
	ended.Lock()
	defer ended.Unlock()
	kept := ended.all[:0]
	for _, e := range ended.all {
		if now.Sub(time.UnixMilli(e.EndedAt)) < endedKeep {
			kept = append(kept, e)
		}
	}
	ended.all = append(kept, endedTerminal{Session: t.id, Reason: reason, EndedAt: now.UnixMilli()})
}

// endedTerminals is GET /terminal/sessions' `ended`: the ends of the last ten minutes.
func endedTerminals() []endedTerminal {
	ended.Lock()
	defer ended.Unlock()
	out := []endedTerminal{}
	for _, e := range ended.all {
		if time.Since(time.UnixMilli(e.EndedAt)) < endedKeep {
			out = append(out, e)
		}
	}
	return out
}

// closeAllTerminals ends every live session with Coolify's "revoked" notice (the server's terminal was turned off).
func closeAllTerminals() int { return closeTerminals("", sessionEndRevoked) }

// closeTerminals ends the live sessions with the id (every one for "") with the notice, and answers how many.
func closeTerminals(id, notice string) int {
	terminals.Lock()
	all := make([]*terminal, 0, len(terminals.all))
	for t := range terminals.all {
		if id == "" || t.id == id {
			all = append(all, t)
		}
	}
	terminals.Unlock()
	for _, t := range all {
		t.end("revoked", notice)
	}
	return len(all)
}

// liveTerminals is GET /terminal/sessions: the ids of the live sessions that have one.
func liveTerminals() []string {
	terminals.Lock()
	defer terminals.Unlock()
	ids := []string{}
	for t := range terminals.all {
		if t.id != "" {
			ids = append(ids, t.id)
		}
	}
	return ids
}

// closeRequest is POST /terminal/close's optional body (DP-235): one session and why. No body ends them all.
type closeRequest struct {
	Session string `json:"session"`
	Reason  string `json:"reason"`
}

// closeNotice is the notice of a close request's reason: "unverified", else "revoked".
func closeNotice(reason string) string {
	if reason == "unverified" {
		return sessionEndUnverified
	}
	return sessionEndRevoked
}

func handleTerminalClose(w http.ResponseWriter, r *http.Request) {
	var req closeRequest
	raw, _ := io.ReadAll(io.LimitReader(r.Body, 4096))
	if strings.TrimSpace(string(raw)) != "" && json.Unmarshal(raw, &req) != nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]int{"closed": closeTerminals(req.Session, closeNotice(req.Reason))})
}

func handleTerminalSessions(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"sessions": liveTerminals(), "ended": endedTerminals()})
}
