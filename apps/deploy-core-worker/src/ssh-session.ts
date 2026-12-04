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
//
// DP-235: the 60-second session check. POST /__terminal/live { id, live } → 204 keeps a redeemed session's record
// (terminal/live.ts) and schedules checkTerminals() in a minute; each round checks every live session
// (terminal/session-check.ts), ends the refused ones in the executor, and schedules the next while any is left.
// DP-236: and writes terminal.session.ended for the sessions that ended (terminal/audit.ts).
import { Container } from "@cloudflare/containers";
import type { Env } from "./env.js";
import { terminalTokenRequest, type TokenStorage } from "./terminal/tokens.js";
import { LIVE_PATH, TERMINAL_SESSION_CHECK_INTERVAL_SECONDS, liveTerminalRequest, runLiveChecks, type LiveExecutor } from "./terminal/live.js";

/** When the next checkTerminals() is due (epoch ms); absent when none is scheduled. */
const CHECK_AT = "terminal-check-at";

export class SshSession extends Container {
  // ssh-executor listens on 8080 (apps/ssh-executor/main.go).
  defaultPort = 8080;
  sleepAfter = "10m";

  private get running(): boolean {
    return Boolean((this.ctx as unknown as { container?: { running?: boolean } }).container?.running);
  }

  private get storage(): TokenStorage {
    return this.ctx.storage as unknown as TokenStorage;
  }

  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === LIVE_PATH) {
      const res = await liveTerminalRequest(this.storage, request);
      if (res.status === 204) await this.scheduleTerminalCheck();
      return res;
    }
    const own = await terminalTokenRequest(this.storage, request, this.running);
    return own ?? super.fetch(request);
  }

  /** One checkTerminals() a minute from now, unless one is already due. */
  private async scheduleTerminalCheck(): Promise<void> {
    const at = await this.ctx.storage.get<number>(CHECK_AT);
    // A due time long past means its schedule was lost: schedule again.
    if (typeof at === "number" && at > Date.now() - TERMINAL_SESSION_CHECK_INTERVAL_SECONDS * 1000) return;
    await this.ctx.storage.put(CHECK_AT, Date.now() + TERMINAL_SESSION_CHECK_INTERVAL_SECONDS * 1000);
    await this.schedule(TERMINAL_SESSION_CHECK_INTERVAL_SECONDS, "checkTerminals");
  }

  /** The schedule's callback: one round of the session check (watchTerminalSession()). */
  async checkTerminals(): Promise<void> {
    await this.ctx.storage.delete(CHECK_AT);
    const env = this.env as unknown as Env;
    const executor: LiveExecutor = {
      sessions: async () => {
        if (!this.running) return null;
        const res = await this.containerFetch(new Request("http://ssh-executor/terminal/sessions"));
        if (!res.ok) throw new Error(`the executor answered ${res.status}`);
        const body = (await res.json()) as { sessions?: unknown; ended?: unknown };
        const live = Array.isArray(body.sessions) ? body.sessions.filter((s): s is string => typeof s === "string") : [];
        const ended = Array.isArray(body.ended)
          ? body.ended.filter((e): e is { session: string; reason: string; endedAt: number } => typeof e?.session === "string" && typeof e?.reason === "string" && typeof e?.endedAt === "number")
          : [];
        return { live, ended };
      },
      close: async (id, reason) => {
        if (!this.running) return;
        const res = await this.containerFetch(
          new Request("http://ssh-executor/terminal/close", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: id, reason }) }),
        );
        if (!res.ok) throw new Error(`the executor answered ${res.status}`);
      },
    };
    // DP-277: the check's modules (the server lookups, the audit) load on the first round, not with every isolate.
    const [{ checkLiveTerminal, sessionCheckDeps }, { terminalAuditOf }] = await Promise.all([import("./terminal/session-check.js"), import("./terminal/audit.js")]);
    const deps = sessionCheckDeps(env);
    const outcome = await runLiveChecks(this.storage, executor, (live) => checkLiveTerminal(live, deps));
    // DP-236: terminal.session.ended for each session that ended since the last round.
    await terminalAuditOf(env)(
      outcome.ended.map((e) => ({ action: "ended" as const, live: e.live, at: e.at, reason: e.reason })),
      "terminal-session-check",
    );
    if (outcome.remaining > 0) await this.scheduleTerminalCheck();
  }
}

/** An ExecutorFetch (executor.ts) for one server's session. */
export function sessionFetcher(ns: DurableObjectNamespace<SshSession>, serverId: string) {
  const stub = ns.get(ns.idFromName(serverId));
  return (path: string, init: { method: "POST"; body: string; headers: Record<string, string> }) =>
    stub.fetch(new Request(`http://ssh-executor${path}`, init));
}
