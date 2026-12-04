package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// testServer is a minimal sshd: key auth for one client key, `exec` runs the
// command with the local /bin/sh, piping stdin/stdout/stderr and the exit status.
type testServer struct {
	addr    string
	hostKey ssh.PublicKey
	// accepted counts the TCP connections the server accepted; conns are they.
	accepted *atomic.Int32
	mu       *sync.Mutex
	conns    *[]net.Conn
}

func newKey(t *testing.T) (ssh.Signer, string) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	block, err := ssh.MarshalPrivateKey(priv, "")
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	return signer, string(pem.EncodeToMemory(block))
}

func startServer(t *testing.T, clientKey ssh.PublicKey) *testServer {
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
	s := &testServer{addr: ln.Addr().String(), hostKey: hostSigner.PublicKey(), accepted: &atomic.Int32{}, mu: &sync.Mutex{}, conns: &[]net.Conn{}}
	go func() {
		for {
			nc, err := ln.Accept()
			if err != nil {
				return
			}
			s.accepted.Add(1)
			s.mu.Lock()
			*s.conns = append(*s.conns, nc)
			s.mu.Unlock()
			go serve(nc, cfg)
		}
	}()
	return s
}

func serve(nc net.Conn, cfg *ssh.ServerConfig) {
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
				if req.Type != "exec" {
					_ = req.Reply(false, nil)
					continue
				}
				n := binary.BigEndian.Uint32(req.Payload[:4])
				command := string(req.Payload[4 : 4+n])
				_ = req.Reply(true, nil)
				cmd := exec.Command("/bin/sh", "-c", command)
				cmd.Stdin, cmd.Stdout, cmd.Stderr = ch, ch, ch.Stderr()
				status := 0
				if err := cmd.Run(); err != nil {
					if ee, ok := err.(*exec.ExitError); ok {
						status = ee.ExitCode()
					} else {
						status = 255
					}
				}
				b := make([]byte, 4)
				binary.BigEndian.PutUint32(b, uint32(status))
				_, _ = ch.SendRequest("exit-status", false, b)
				ch.Close()
				return
			}
		}()
	}
}

func conn(t *testing.T, s *testServer, key string, pinned string) Conn {
	host, port, _ := net.SplitHostPort(s.addr)
	p, _ := strconv.Atoi(port)
	return Conn{Host: host, Port: p, User: "root", PrivateKey: key, HostKey: pinned, ConnectTimeout: 5}
}

func collect(t *testing.T, req execRequest) []Event {
	t.Helper()
	var out []Event
	runExec(context.Background(), req, func(e Event) { out = append(out, e) })
	return out
}

func lines(evts []Event, kind string) []string {
	var out []string
	for _, e := range evts {
		if e.T == kind {
			out = append(out, e.Line)
		}
	}
	return out
}

func exitCode(evts []Event) int {
	for _, e := range evts {
		if (e.T == "exit" || e.T == "error") && e.Code != nil {
			return *e.Code
		}
	}
	return -1
}

func TestExecRunsTheBatchWithSetE(t *testing.T) {
	signer, key := newKey(t)
	s := startServer(t, signer.PublicKey())
	evts := collect(t, execRequest{Conn: conn(t, s, key, ""), Commands: []string{"echo one", "echo two >&2", "false", "echo never"}})
	if got := lines(evts, "out"); strings.Join(got, ",") != "one" {
		t.Fatalf("stdout = %v", got)
	}
	if got := lines(evts, "err"); strings.Join(got, ",") != "two" {
		t.Fatalf("stderr = %v", got)
	}
	// bash -se / sh -se: the batch stops at the first failing command.
	if c := exitCode(evts); c != 1 {
		t.Fatalf("exit = %d", c)
	}
	if evts[0].T != "hostkey" || !strings.HasPrefix(evts[0].Key, "ssh-ed25519 ") {
		t.Fatalf("first event should report the host key, got %+v", evts[0])
	}
}

func TestPinnedHostKey(t *testing.T) {
	signer, key := newKey(t)
	s := startServer(t, signer.PublicKey())
	pinned := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(s.hostKey)))
	if c := exitCode(collect(t, execRequest{Conn: conn(t, s, key, pinned), Commands: []string{"true"}})); c != 0 {
		t.Fatalf("matching pinned key: exit %d", c)
	}
	other, _ := newKey(t)
	wrong := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(other.PublicKey())))
	evts := collect(t, execRequest{Conn: conn(t, s, key, wrong), Commands: []string{"true"}})
	last := evts[len(evts)-1]
	if last.T != "error" || last.Message != HostKeyChangedMessage || *last.Code != 255 {
		t.Fatalf("changed host key: %+v", last)
	}
}

func TestTimeout(t *testing.T) {
	signer, key := newKey(t)
	s := startServer(t, signer.PublicKey())
	if c := exitCode(collect(t, execRequest{Conn: conn(t, s, key, ""), Commands: []string{"sleep 5"}, Timeout: 1})); c != 124 {
		t.Fatalf("timeout exit = %d", c)
	}
}

func TestUpload(t *testing.T) {
	signer, key := newKey(t)
	s := startServer(t, signer.PublicKey())
	dir := t.TempDir()
	path := filepath.Join(dir, "it's here.txt")
	code, _, err := runUpload(context.Background(), uploadRequest{Conn: conn(t, s, key, ""), Path: path, ContentBase64: base64.StdEncoding.EncodeToString([]byte("hello\n")), Mode: "0600"})
	if err != nil || code != 0 {
		t.Fatalf("upload: %d %v", code, err)
	}
	b, _ := os.ReadFile(path)
	st, _ := os.Stat(path)
	if string(b) != "hello\n" || st.Mode().Perm() != 0o600 {
		t.Fatalf("content %q mode %v", b, st.Mode().Perm())
	}
}

func TestDownload(t *testing.T) {
	signer, key := newKey(t)
	s := startServer(t, signer.PublicKey())
	dir := t.TempDir()
	path := filepath.Join(dir, "it's a backup.dmp")
	content := strings.Repeat("0123456789abcdef", 20000) // 320 KB: more than one read
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(handler())
	defer srv.Close()
	post := func(p string) *http.Response {
		body, _ := json.Marshal(downloadRequest{Conn: conn(t, s, key, ""), Path: p})
		res, err := http.Post(srv.URL+"/download", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	res := post(path)
	got, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || res.Header.Get("content-length") != strconv.Itoa(len(content)) || res.Header.Get("content-type") != "application/octet-stream" || string(got) != content {
		t.Fatalf("download: %d %q %d bytes", res.StatusCode, res.Header.Get("content-length"), len(got))
	}
	for _, missing := range []string{filepath.Join(dir, "nope"), dir} {
		res = post(missing)
		var out map[string]any
		_ = json.NewDecoder(res.Body).Decode(&out)
		res.Body.Close()
		if res.StatusCode != 404 || out["error"] != "file not found" {
			t.Fatalf("missing %s: %d %v", missing, res.StatusCode, out)
		}
	}
	if DownloadSizeCommand("a'b") != `sh -c 'test -f "$1" && stat -c %s "$1"' sh 'a'\''b'` || DownloadCommand("a b") != "cat -- 'a b'" {
		t.Fatal("download commands")
	}
}

func TestBatchInputAndShellCommand(t *testing.T) {
	if BatchInput([]string{"a", "b"}) != "a\nb\n" {
		t.Fatal("batch input")
	}
	if RemoteShellCommand != `sh -c "if command -v bash >/dev/null 2>&1; then exec bash -se; else exec sh -se; fi"` {
		t.Fatal("remote shell command")
	}
	if shellQuote("it's") != `'it'\''s'` {
		t.Fatal("quote")
	}
}

// DP-137: batches to one server share its connection, as Coolify's multiplexed ssh does; one that went away is
// dialled again, and a timeout does not leave its connection to the next batch.
func TestBatchesShareTheConnection(t *testing.T) {
	signer, key := newKey(t)
	s := startServer(t, signer.PublicKey())
	c := conn(t, s, key, "")
	for i := 0; i < 3; i++ {
		evts := collect(t, execRequest{Conn: c, Commands: []string{"echo " + strconv.Itoa(i)}})
		if got := lines(evts, "out"); strings.Join(got, ",") != strconv.Itoa(i) || exitCode(evts) != 0 {
			t.Fatalf("batch %d: %+v", i, evts)
		}
		if evts[0].T != "hostkey" {
			t.Fatalf("a reused connection still reports the host key: %+v", evts[0])
		}
	}
	if code, _, err := runUpload(context.Background(), uploadRequest{Conn: c, Path: filepath.Join(t.TempDir(), "f"), ContentBase64: "aGk="}); err != nil || code != 0 {
		t.Fatalf("upload: %d %v", code, err)
	}
	if n := s.accepted.Load(); n != 1 {
		t.Fatalf("connections = %d, want 1", n)
	}
	// The server drops the connection: the next batch dials again.
	s.mu.Lock()
	for _, nc := range *s.conns {
		nc.Close()
	}
	s.mu.Unlock()
	if code := exitCode(collect(t, execRequest{Conn: c, Commands: []string{"true"}})); code != 0 {
		t.Fatalf("after the connection went away: exit %d", code)
	}
	if n := s.accepted.Load(); n != 2 {
		t.Fatalf("connections = %d, want 2", n)
	}
	// A batch that timed out closes its connection.
	if code := exitCode(collect(t, execRequest{Conn: c, Commands: []string{"sleep 5"}, Timeout: 1})); code != 124 {
		t.Fatalf("timeout exit = %d", code)
	}
	if code := exitCode(collect(t, execRequest{Conn: c, Commands: []string{"true"}})); code != 0 {
		t.Fatalf("after a timeout: exit %d", code)
	}
	if n := s.accepted.Load(); n != 3 {
		t.Fatalf("connections = %d, want 3", n)
	}
	// Another pinned key is another connection.
	pinned := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(s.hostKey)))
	if code := exitCode(collect(t, execRequest{Conn: conn(t, s, key, pinned), Commands: []string{"true"}})); code != 0 {
		t.Fatalf("pinned: exit %d", code)
	}
	if n := s.accepted.Load(); n != 4 {
		t.Fatalf("connections = %d, want 4", n)
	}
}

// DP-291: a server that accepts the TCP connection but never sends its SSH banner fails within ConnectTimeout,
// not after the command timeout.
func TestHandshakeTimeout(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close() // silent: no banner, ever
		}
	}()
	_, key := newKey(t)
	host, port, _ := net.SplitHostPort(ln.Addr().String())
	p, _ := strconv.Atoi(port)
	start := time.Now()
	evts := collect(t, execRequest{Conn: Conn{Host: host, Port: p, User: "root", PrivateKey: key, ConnectTimeout: 1}, Commands: []string{"true"}, Timeout: 30})
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("the handshake took %s", took)
	}
	if c := exitCode(evts); c != 255 {
		t.Fatalf("exit = %d, events %+v", c, evts)
	}
	var msg string
	for _, e := range evts {
		if e.T == "error" {
			msg = e.Message
		}
	}
	if !strings.Contains(msg, "SSH handshake timed out") {
		t.Fatalf("message = %q", msg)
	}
}

// DP-291: a request that ends while the handshake waits stops it.
func TestHandshakeStopsWithTheRequest(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
		}
	}()
	_, key := newKey(t)
	host, port, _ := net.SplitHostPort(ln.Addr().String())
	p, _ := strconv.Atoi(port)
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, _, err = dial(ctx, Conn{Host: host, Port: p, User: "root", PrivateKey: key, ConnectTimeout: 30})
	if err == nil || time.Since(start) > 5*time.Second {
		t.Fatalf("err = %v after %s", err, time.Since(start))
	}
}
