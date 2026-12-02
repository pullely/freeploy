// SshSession (freeploy-coolify-parity DP4): one Durable Object per server, backed
// by a Cloudflare Container running apps/ssh-executor. It replaces Coolify's
// per-server SSH multiplexing (SshMultiplexingHelper: one ControlMaster per
// server, kept for an hour) with one executor instance per server that sleeps
// after ten idle minutes. Callers address it by server id:
//   env.SSH_SESSION.get(env.SSH_SESSION.idFromName(serverId)).fetch(...)
//
// DP-192: the terminal. The Durable Object also keeps the server's one-time terminal tokens (terminal/tokens.ts) and
// answers their two internal paths itself, without starting the container:
//   POST /__terminal/issue   { key, grant }  → 204
//   POST /__terminal/redeem  { key }         → the grant, or 404
//   POST /terminal/close                     → { closed } (0 when the container is not running)
// A WebSocket upgrade to /terminal goes to the container like any request: Container.containerFetch() accepts both ends
// and forwards the frames, and counts the socket as an inflight request, so the container does not sleep while a
// terminal is open (risk DP-B).
import { Container } from "@cloudflare/containers";
import { terminalTokenRequest, type TokenStorage } from "./terminal/tokens.js";

export class SshSession extends Container {
  // ssh-executor listens on 8080 (apps/ssh-executor/main.go).
  defaultPort = 8080;
  sleepAfter = "10m";

  override async fetch(request: Request): Promise<Response> {
    const running = Boolean((this.ctx as unknown as { container?: { running?: boolean } }).container?.running);
    const own = await terminalTokenRequest(this.ctx.storage as unknown as TokenStorage, request, running);
    return own ?? super.fetch(request);
  }
}

/** An ExecutorFetch (executor.ts) for one server's session. */
export function sessionFetcher(ns: DurableObjectNamespace<SshSession>, serverId: string) {
  const stub = ns.get(ns.idFromName(serverId));
  return (path: string, init: { method: "POST"; body: string; headers: Record<string, string> }) =>
    stub.fetch(new Request(`http://ssh-executor${path}`, init));
}
