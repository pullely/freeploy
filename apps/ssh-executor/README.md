# ssh-executor

The SSH side of Freeploy's server management (freeploy-coolify-parity DP4): a
small Go service, run as a Cloudflare Container, reachable only from the
`SshSession` Durable Object in `deploy-core-worker`. It does what Coolify does
with the `ssh` binary (`SshMultiplexingHelper`, `remoteProcess.php`): the batch
runs through Coolify's `remoteShellCommand()` with the commands on stdin, no
agent, forwarding or TTY, Coolify's timeouts, and host keys trusted on first
use, then pinned.

    GET  /health
    POST /exec    { conn, commands[], timeout }        → NDJSON: hostkey, out, err, exit | error
    POST /upload  { conn, path, contentBase64, mode }  → { exit, hostkey, error? }
    GET  /terminal   WebSocket; X-Freeploy-Terminal: base64 { conn, command, attach }
    POST /terminal/close                               → { closed }
    POST /download { conn, path }                     → the file, streamed (DP-195) | 404 { error }

Since DP-192 it is also Coolify's terminal server (`docker/coolify-terminal`):
`/terminal` opens a session on the server's connection with a PTY
(`xterm-color`, 80×30) and runs the remote command deploy-core-worker built
(the host shell, `docker exec -it`, or `docker attach`), speaking
terminal-server.js' messages — `{message}`, `{resize}`, `{ping}`,
`{checkActive}`, `{pause}`/`{resume}` in; `pty-ready`, `pty-exited`, `pong`,
`Terminal session ended: …` and binary PTY output out. It keeps Coolify's
8-hour maximum, its idle limit (0: off), its 30-second heartbeat, and ends a
shell with Ctrl-C and `kill -TERM -$$` (a `docker attach` with Ctrl-P Ctrl-Q)
before closing the SSH session. `/terminal/close` ends every open session
(the server's terminal was turned off).

It keeps no request and never logs one (bodies carry private keys). Since DP-137
it keeps each server's SSH connection open between batches (pool.go), as Coolify's
multiplexing (ControlMaster) does: a batch opens a session on it, and dials only
when there is none, it went away, or it was idle for ten minutes.

    go test ./...                  # against an in-process SSH server
    docker build -t ssh-executor . # linux/amd64, distroless
