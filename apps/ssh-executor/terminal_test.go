package main

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
)

// ptyServer is a minimal sshd that accepts pty-req and window-change (recorded) and runs `exec` with /bin/sh. It
// gives no real PTY: the command's stdin, stdout and stderr are the channel.
type ptyServer struct {
	addr    string
	mu      sync.Mutex
	ptys    []string // "term cols rows"
	resizes []string // "cols rows"
	done    chan string
}

func startPtyServer(t *testing.T, clientKey ssh.PublicKey) *ptyServer {
	t.Helper()
	hostSigner, _ := newKey(t)
	cfg := &ssh.ServerConfig{
		PublicKeyCallback: func(_ ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
			if string(k.Marshal()) == string(clientKey.Marshal()) {
				return &ssh.Permissions{}, nil
			}
			return nil, io.EOF
		},
	}
	cfg.AddHostKey(hostSigner)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	s := &ptyServer{addr: ln.Addr().String(), done: make(chan string, 8)}
	go func() {
		for {
			nc, err := ln.Accept()
			if err != nil {
				return
			}
			go s.serve(nc, cfg)
		}
	}()
	return s
}

func sshString(b []byte) (string, []byte) {
	n := binary.BigEndian.Uint32(b[:4])
	return string(b[4 : 4+n]), b[4+n:]
}

func (s *ptyServer) serve(nc net.Conn, cfg *ssh.ServerConfig) {
	_, chans, reqs, err := ssh.NewServerConn(nc, cfg)
	if err != nil {
		return
	}
	go ssh.DiscardRequests(reqs)
	for nch := range chans {
		ch, requests, err := nch.Accept()
		if err != nil {
			continue
		}
		go func() {
			for req := range requests {
				switch req.Type {
				case "pty-req":
					term, rest := sshString(req.Payload)
					cols, rows := binary.BigEndian.Uint32(rest[:4]), binary.BigEndian.Uint32(rest[4:8])
					s.mu.Lock()
					s.ptys = append(s.ptys, term+" "+strconv.Itoa(int(cols))+" "+strconv.Itoa(int(rows)))
					s.mu.Unlock()
					_ = req.Reply(true, nil)
				case "window-change":
					cols, rows := binary.BigEndian.Uint32(req.Payload[:4]), binary.BigEndian.Uint32(req.Payload[4:8])
					s.mu.Lock()
					s.resizes = append(s.resizes, strconv.Itoa(int(cols))+" "+strconv.Itoa(int(rows)))
					s.mu.Unlock()
				case "exec":
					command, _ := sshString(req.Payload)
					_ = req.Reply(true, nil)
					go func() {
						cmd := exec.Command("/bin/sh", "-c", command)
						cmd.Stdout, cmd.Stderr = ch, ch.Stderr()
						cmd.WaitDelay = 100 * time.Millisecond // a child of sh may hold the output open
						stdin, _ := cmd.StdinPipe()
						_ = cmd.Start()
						go func() { _, _ = io.Copy(stdin, ch); stdin.Close() }()
						waited := make(chan struct{})
						go func() { _ = cmd.Wait(); close(waited) }()
						// sshd hangs up the command when the client closes the channel.
						go func() {
							for range requests {
							}
							_ = cmd.Process.Kill()
						}()
						<-waited
						_, _ = ch.SendRequest("exit-status", false, []byte{0, 0, 0, 0})
						ch.Close()
						s.done <- command
					}()
				default:
					if req.WantReply {
						_ = req.Reply(false, nil)
					}
				}
			}
		}()
	}
}

func (s *ptyServer) snapshot() ([]string, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.ptys...), append([]string(nil), s.resizes...)
}

func terminalHeader(t *testing.T, c Conn, command string, attach bool) string {
	t.Helper()
	raw, err := json.Marshal(terminalRequest{Conn: c, Command: command, Attach: attach})
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func ptyConn(s *ptyServer, key string) Conn {
	host, port, _ := net.SplitHostPort(s.addr)
	p, _ := strconv.Atoi(port)
	return Conn{Host: host, Port: p, User: "root", PrivateKey: key, ConnectTimeout: 5}
}

func dialTerminal(t *testing.T, srv *httptest.Server, header string) *websocket.Conn {
	t.Helper()
	h := http.Header{}
	h.Set(TerminalHeader, header)
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/terminal", h)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.Close() })
	return ws
}

// next reads until a text frame (returned) or until a binary frame holding `want` (returned as "out:"+want).
func next(t *testing.T, ws *websocket.Conn, want string) string {
	t.Helper()
	var out strings.Builder
	_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
	for {
		kind, data, err := ws.ReadMessage()
		if err != nil {
			t.Fatalf("read: %v (output so far %q)", err, out.String())
		}
		if kind == websocket.TextMessage {
			return string(data)
		}
		out.Write(data)
		if want != "" && strings.Contains(out.String(), want) {
			return "out:" + want
		}
	}
}

func send(t *testing.T, ws *websocket.Conn, msg any) {
	t.Helper()
	raw, _ := json.Marshal(msg)
	if err := ws.WriteMessage(websocket.TextMessage, raw); err != nil {
		t.Fatal(err)
	}
}

func TestParseTerminalHeader(t *testing.T) {
	if _, err := ParseTerminalHeader("not base64!"); err == nil {
		t.Fatal("want an error for a header that is not base64")
	}
	if _, err := ParseTerminalHeader(base64.StdEncoding.EncodeToString([]byte(`{"conn":{"host":"h"},"command":"sh"}`))); err == nil {
		t.Fatal("want an error without a key")
	}
	req, err := ParseTerminalHeader(base64.StdEncoding.EncodeToString([]byte(`{"conn":{"host":"h","privateKey":"k"},"command":"sh","attach":true}`)))
	if err != nil || req.Command != "sh" || !req.Attach || req.Conn.Host != "h" {
		t.Fatalf("got %+v, %v", req, err)
	}
}

func TestTerminalDimension(t *testing.T) {
	cases := []struct {
		v    any
		want int
	}{{float64(120), 120}, {float64(0), 80}, {float64(1001), 80}, {float64(1000), 1000}, {1.5, 80}, {"100", 80}, {nil, 80}}
	for _, c := range cases {
		if got := TerminalDimension(c.v, 80); got != c.want {
			t.Errorf("TerminalDimension(%v) = %d, want %d", c.v, got, c.want)
		}
	}
}

func TestTerminalRejectsAMissingHeader(t *testing.T) {
	srv := httptest.NewServer(handler())
	defer srv.Close()
	_, res, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/terminal", nil)
	if err == nil || res == nil || res.StatusCode != http.StatusBadRequest {
		t.Fatalf("want 400 before the upgrade, got %v %v", res, err)
	}
}

func TestTerminalSession(t *testing.T) {
	signer, key := newKey(t)
	s := startPtyServer(t, signer.PublicKey())
	srv := httptest.NewServer(handler())
	defer srv.Close()
	ws := dialTerminal(t, srv, terminalHeader(t, ptyConn(s, key), "sh", false))

	if got := next(t, ws, ""); got != PtyReady {
		t.Fatalf("first message %q, want pty-ready", got)
	}
	ptys, _ := s.snapshot()
	if len(ptys) != 1 || ptys[0] != "xterm-color 80 30" {
		t.Fatalf("pty-req %v, want xterm-color 80x30", ptys)
	}
	send(t, ws, map[string]any{"message": "echo hello-terminal\n"})
	if got := next(t, ws, "hello-terminal"); got != "out:hello-terminal" {
		t.Fatalf("got %q", got)
	}
	send(t, ws, map[string]any{"resize": map[string]any{"cols": 120, "rows": 40}})
	send(t, ws, map[string]any{"ping": true})
	if got := next(t, ws, ""); got != "pong" {
		t.Fatalf("got %q, want pong", got)
	}
	var resizes []string
	for i := 0; i < 100; i++ { // window-change wants no reply: it may arrive after the pong
		if _, resizes = s.snapshot(); len(resizes) > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if len(resizes) != 1 || resizes[0] != "120 40" {
		t.Fatalf("window-change %v, want 120x40", resizes)
	}
	send(t, ws, map[string]any{"checkActive": true})
	if got := next(t, ws, ""); got != "true" {
		t.Fatalf("checkActive %q", got)
	}
	send(t, ws, map[string]any{"message": "exit\n"})
	if got := next(t, ws, ""); got != PtyExited {
		t.Fatalf("got %q, want pty-exited", got)
	}
	_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := ws.ReadMessage(); !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
		t.Fatalf("want a normal close, got %v", err)
	}
}

func TestTerminalEndsTheShellWhenTheBrowserLeaves(t *testing.T) {
	defer func(w time.Duration) { terminalKillWait = w }(terminalKillWait)
	terminalKillWait = 20 * time.Millisecond
	signer, key := newKey(t)
	s := startPtyServer(t, signer.PublicKey())
	srv := httptest.NewServer(handler())
	defer srv.Close()
	ws := dialTerminal(t, srv, terminalHeader(t, ptyConn(s, key), "sleep 30", false))
	if got := next(t, ws, ""); got != PtyReady {
		t.Fatalf("got %q", got)
	}
	ws.Close()
	select {
	case cmd := <-s.done:
		if cmd != "sleep 30" {
			t.Fatalf("ended %q", cmd)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the remote command still runs after the browser left")
	}
}

func TestTerminalLimits(t *testing.T) {
	defer func(i, c, m, w time.Duration) {
		terminalIdleTimeout, terminalCheckInterval, maxTerminalSession, terminalKillWait = i, c, m, w
	}(terminalIdleTimeout, terminalCheckInterval, maxTerminalSession, terminalKillWait)
	terminalKillWait = 20 * time.Millisecond
	signer, key := newKey(t)
	s := startPtyServer(t, signer.PublicKey())
	srv := httptest.NewServer(handler())
	defer srv.Close()

	t.Run("maximum duration", func(t *testing.T) {
		maxTerminalSession, terminalIdleTimeout = 200*time.Millisecond, 0
		ws := dialTerminal(t, srv, terminalHeader(t, ptyConn(s, key), "sleep 30", false))
		if got := next(t, ws, ""); got != PtyReady {
			t.Fatalf("got %q", got)
		}
		if got := next(t, ws, ""); got != sessionEndedMax {
			t.Fatalf("got %q", got)
		}
		if got := next(t, ws, ""); got != PtyExited {
			t.Fatalf("got %q", got)
		}
	})
	t.Run("idle", func(t *testing.T) {
		maxTerminalSession, terminalIdleTimeout, terminalCheckInterval = time.Hour, 150*time.Millisecond, 50*time.Millisecond
		ws := dialTerminal(t, srv, terminalHeader(t, ptyConn(s, key), "sleep 30", false))
		if got := next(t, ws, ""); got != PtyReady {
			t.Fatalf("got %q", got)
		}
		if got := next(t, ws, ""); !strings.HasPrefix(got, "Terminal session ended: no input or output for") {
			t.Fatalf("got %q", got)
		}
		if got := next(t, ws, ""); got != PtyExited {
			t.Fatalf("got %q", got)
		}
	})
	t.Run("revoked", func(t *testing.T) {
		maxTerminalSession, terminalIdleTimeout = time.Hour, 0
		ws := dialTerminal(t, srv, terminalHeader(t, ptyConn(s, key), "sleep 30", true))
		if got := next(t, ws, ""); got != PtyReady {
			t.Fatalf("got %q", got)
		}
		res, err := http.Post(srv.URL+"/terminal/close", "application/json", nil)
		if err != nil {
			t.Fatal(err)
		}
		var body struct{ Closed int }
		_ = json.NewDecoder(res.Body).Decode(&body)
		res.Body.Close()
		if body.Closed != 1 {
			t.Fatalf("closed %d sessions, want 1", body.Closed)
		}
		if got := next(t, ws, ""); got != sessionEndRevoked {
			t.Fatalf("got %q", got)
		}
		if got := next(t, ws, ""); got != PtyExited {
			t.Fatalf("got %q", got)
		}
	})
}

// sessionHeader is terminalHeader with redeem()'s session id (DP-235).
func sessionHeader(t *testing.T, c Conn, command, session string) string {
	t.Helper()
	raw, err := json.Marshal(terminalRequest{Conn: c, Command: command, Session: session})
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func liveIDs(t *testing.T, srv *httptest.Server) []string {
	t.Helper()
	res, err := http.Get(srv.URL + "/terminal/sessions")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var body struct{ Sessions []string }
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return body.Sessions
}

func closeSession(t *testing.T, srv *httptest.Server, body string) int {
	t.Helper()
	res, err := http.Post(srv.URL+"/terminal/close", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return -res.StatusCode
	}
	var out struct{ Closed int }
	_ = json.NewDecoder(res.Body).Decode(&out)
	return out.Closed
}

// DP-235: the SshSession lists the live sessions and ends one of them by its id, with Coolify's notices.
func TestTerminalEndsOneSessionByItsID(t *testing.T) {
	defer func(w time.Duration) { terminalKillWait = w }(terminalKillWait)
	terminalKillWait = 20 * time.Millisecond
	signer, key := newKey(t)
	s := startPtyServer(t, signer.PublicKey())
	srv := httptest.NewServer(handler())
	defer srv.Close()
	a := dialTerminal(t, srv, sessionHeader(t, ptyConn(s, key), "sleep 30", "session-a"))
	b := dialTerminal(t, srv, sessionHeader(t, ptyConn(s, key), "sleep 30", "session-b"))
	for _, ws := range []*websocket.Conn{a, b} {
		if got := next(t, ws, ""); got != PtyReady {
			t.Fatalf("got %q", got)
		}
	}
	ids := liveIDs(t, srv)
	if len(ids) != 2 || !(ids[0] == "session-a" || ids[1] == "session-a") {
		t.Fatalf("live %v, want session-a and session-b", ids)
	}
	if n := closeSession(t, srv, `{`); n != -http.StatusBadRequest {
		t.Fatalf("a body that is not JSON: %d, want 400", n)
	}
	if n := closeSession(t, srv, `{"session":"unknown","reason":"revoked"}`); n != 0 {
		t.Fatalf("closed %d for an unknown session", n)
	}
	if n := closeSession(t, srv, `{"session":"session-a","reason":"revoked"}`); n != 1 {
		t.Fatalf("closed %d, want 1", n)
	}
	if got := next(t, a, ""); got != sessionEndRevoked {
		t.Fatalf("got %q", got)
	}
	if got := next(t, a, ""); got != PtyExited {
		t.Fatalf("got %q", got)
	}
	if n := closeSession(t, srv, `{"session":"session-b","reason":"unverified"}`); n != 1 {
		t.Fatalf("closed %d, want 1", n)
	}
	if got := next(t, b, ""); got != sessionEndUnverified {
		t.Fatalf("got %q", got)
	}
	if got := next(t, b, ""); got != PtyExited {
		t.Fatalf("got %q", got)
	}
	for i := 0; i < 100 && len(liveIDs(t, srv)) > 0; i++ {
		time.Sleep(20 * time.Millisecond)
	}
	if ids := liveIDs(t, srv); len(ids) != 0 {
		t.Fatalf("live %v after both ended", ids)
	}
}

func endedReason(t *testing.T, srv *httptest.Server, id string) string {
	t.Helper()
	for i := 0; i < 200; i++ {
		res, err := http.Get(srv.URL + "/terminal/sessions")
		if err != nil {
			t.Fatal(err)
		}
		var body struct{ Ended []endedTerminal }
		_ = json.NewDecoder(res.Body).Decode(&body)
		res.Body.Close()
		for _, e := range body.Ended {
			if e.Session == id {
				if e.EndedAt <= 0 {
					t.Fatalf("no end time for %s", id)
				}
				return e.Reason
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%s is not listed as ended", id)
	return ""
}

// DP-236: each end is listed with its reason for the SshSession's audit log.
func TestTerminalListsEachEndWithItsReason(t *testing.T) {
	defer func(w, m time.Duration) { terminalKillWait, maxTerminalSession = w, m }(terminalKillWait, maxTerminalSession)
	terminalKillWait = 20 * time.Millisecond
	signer, key := newKey(t)
	s := startPtyServer(t, signer.PublicKey())
	srv := httptest.NewServer(handler())
	defer srv.Close()

	exited := dialTerminal(t, srv, sessionHeader(t, ptyConn(s, key), "sh", "end-exited"))
	if got := next(t, exited, ""); got != PtyReady {
		t.Fatalf("got %q", got)
	}
	send(t, exited, map[string]any{"message": "exit\n"})
	if got := endedReason(t, srv, "end-exited"); got != "exited" {
		t.Fatalf("reason %q, want exited", got)
	}

	left := dialTerminal(t, srv, sessionHeader(t, ptyConn(s, key), "sleep 30", "end-left"))
	if got := next(t, left, ""); got != PtyReady {
		t.Fatalf("got %q", got)
	}
	left.Close()
	if got := endedReason(t, srv, "end-left"); got != "disconnected" {
		t.Fatalf("reason %q, want disconnected", got)
	}

	revoked := dialTerminal(t, srv, sessionHeader(t, ptyConn(s, key), "sleep 30", "end-revoked"))
	if got := next(t, revoked, ""); got != PtyReady {
		t.Fatalf("got %q", got)
	}
	closeSession(t, srv, `{"session":"end-revoked","reason":"unverified"}`)
	if got := endedReason(t, srv, "end-revoked"); got != "revoked" {
		t.Fatalf("reason %q, want revoked", got)
	}

	maxTerminalSession = 150 * time.Millisecond
	long := dialTerminal(t, srv, sessionHeader(t, ptyConn(s, key), "sleep 30", "end-max"))
	if got := next(t, long, ""); got != PtyReady {
		t.Fatalf("got %q", got)
	}
	if got := endedReason(t, srv, "end-max"); got != "max_duration" {
		t.Fatalf("reason %q, want max_duration", got)
	}
}

func TestTerminalReportsAConnectionError(t *testing.T) {
	_, key := newKey(t)
	srv := httptest.NewServer(handler())
	defer srv.Close()
	ws := dialTerminal(t, srv, terminalHeader(t, Conn{Host: "127.0.0.1", Port: 1, User: "root", PrivateKey: key, ConnectTimeout: 2}, "sh", false))
	got := next(t, ws, "")
	if got == PtyReady || got == "" {
		t.Fatalf("got %q, want the connection error", got)
	}
}
