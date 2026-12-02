// Derived from coollabsio/coolify@91b7e3e:docker/coolify-terminal/terminal-server.js (watchTerminalSession,
// endTerminalSession), docker/coolify-terminal/terminal-utils.js (TERMINAL_SESSION_CHECK_INTERVAL_MS,
// TERMINAL_SESSION_CHECK_MAX_FAILURES) and app/Services/TerminalSessionService.php (redeem: the live session record)
// (Apache-2.0), modified.
//
// DP-235: the live terminal sessions of one server, kept by its SshSession Durable Object. redeem() puts a live
// session in Coolify's cache under a random session id and hands the id to the terminal server, which checks it every
// minute. Here the WebSocket's redeem (handlers/terminal.ts) gives the Durable Object the record under a random id
// (POST /__terminal/live) and apps/ssh-executor the same id in its header; the Durable Object's 60-second schedule
// (ssh-session.ts) then runs runLiveChecks(): it asks the executor which sessions are still live (GET
// /terminal/sessions) and forgets the others, checks each (terminal/session-check.ts), and ends a refused one
// (POST /terminal/close { session, reason: "revoked" }), or one whose check failed three times in a row
// ({ reason: "unverified" }). Nothing here holds a token, a key or a command.
//
// DP-236: each round also gives back the sessions that ended — reported by the executor with Coolify's reason, ended
// by the check ("revoked"), or gone without a report ("disconnected") — for terminal.session.ended (terminal/audit.ts).
import type { TokenStorage } from "./tokens.js";
import type { LiveTerminal, TerminalCheckResult } from "./session-check.js";
import { terminalEndReasonOf, type TerminalEndReason } from "./audit.js";

/** TERMINAL_SESSION_CHECK_INTERVAL_MS, in seconds (the Container's schedule()). */
export const TERMINAL_SESSION_CHECK_INTERVAL_SECONDS = 60;
/** TERMINAL_SESSION_CHECK_MAX_FAILURES */
export const TERMINAL_SESSION_CHECK_MAX_FAILURES = 3;
/** A record the executor does not list yet is kept this long: its socket may still be opening. */
export const LIVE_UNLISTED_GRACE_MS = 30_000;

export const LIVE_PATH = "/__terminal/live";
const PREFIX = "terminal-live:";
export const LIVE_ID_RE = /^[A-Za-z0-9]{64}$/;

export type CloseReason = "revoked" | "unverified";

/** GET /terminal/sessions: the live ids and (DP-236) the ends of the last minutes with their reasons. */
export interface ExecutorSessions {
  live: string[];
  ended: Array<{ session: string; reason: string; endedAt: number }>;
}

/** The executor as the check sees it. */
export interface LiveExecutor {
  /** GET /terminal/sessions; null when the container is not running (no session is live). */
  sessions(): Promise<ExecutorSessions | null>;
  /** POST /terminal/close { session, reason }. */
  close(id: string, reason: CloseReason): Promise<void>;
}

export async function putLive(storage: TokenStorage, id: string, live: LiveTerminal): Promise<void> {
  await storage.put(PREFIX + id, live);
}

export async function listLive(storage: TokenStorage): Promise<Map<string, LiveTerminal>> {
  const out = new Map<string, LiveTerminal>();
  for (const [k, v] of await storage.list<LiveTerminal>({ prefix: PREFIX })) out.set(k.slice(PREFIX.length), v);
  return out;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The record of a POST /__terminal/live body, when it is one. */
export function liveOf(v: unknown): LiveTerminal | null {
  if (!isObject(v)) return null;
  const { orgId, subjectId, subjectType, sessionId, serverUuid, serverName, container, mode, startedAt } = v;
  if (typeof orgId !== "string" || typeof subjectId !== "string" || typeof subjectType !== "string" || typeof serverUuid !== "string") return null;
  if (sessionId !== null && typeof sessionId !== "string") return null;
  if (container !== null && typeof container !== "string") return null;
  if (mode !== "host" && mode !== "shell" && mode !== "attach") return null;
  if (typeof startedAt !== "number") return null;
  return { orgId, subjectId, subjectType, sessionId, serverUuid, serverName: typeof serverName === "string" ? serverName : "", container, mode, startedAt, failures: 0 };
}

/** POST /__terminal/live { id, live } → 204: the Durable Object keeps the record (and starts its schedule). */
export async function liveTerminalRequest(storage: TokenStorage, request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const body = (await request.json().catch(() => null)) as { id?: unknown; live?: unknown } | null;
  const live = body ? liveOf(body.live) : null;
  if (!body || typeof body.id !== "string" || !LIVE_ID_RE.test(body.id) || !live) return new Response(null, { status: 400 });
  await putLive(storage, body.id, live);
  return new Response(null, { status: 204 });
}

/** One session that ended: the executor reported it, the check ended it, or it was gone with the container. */
export interface EndedLive {
  id: string;
  live: LiveTerminal;
  /** Coolify's reason (the check's own ends are "revoked"; a session gone without a report is "disconnected"). */
  reason: TerminalEndReason;
  /** When it ended (epoch milliseconds). */
  at: number;
}

export interface LiveCheckOutcome {
  /** Records still kept: the schedule goes on while there are any. */
  remaining: number;
  ended: EndedLive[];
}

/**
 * One round of watchTerminalSession() for every live session of the server. A record the executor no longer lists is
 * forgotten (its PTY ended); each other one is checked, and ended in the executor on a revocation or on the third
 * failed check in a row.
 */
export async function runLiveChecks(storage: TokenStorage, executor: LiveExecutor, check: (live: LiveTerminal) => Promise<TerminalCheckResult>, now = Date.now()): Promise<LiveCheckOutcome> {
  const records = await listLive(storage);
  const ended: EndedLive[] = [];
  if (records.size === 0) return { remaining: 0, ended };
  let listed: Set<string> | null;
  const reported = new Map<string, { reason: TerminalEndReason; at: number }>();
  try {
    const s = await executor.sessions();
    listed = new Set(s?.live ?? []);
    for (const e of s?.ended ?? []) reported.set(e.session, { reason: terminalEndReasonOf(e.reason) ?? "disconnected", at: typeof e.endedAt === "number" ? e.endedAt : now });
  } catch {
    listed = null; // the executor did not answer: check every record, forget none
  }
  const keep = new Map<string, LiveTerminal>();
  for (const [id, live] of records) {
    const end = reported.get(id);
    if (end) {
      await storage.delete(PREFIX + id);
      ended.push({ id, live, reason: end.reason, at: end.at });
    } else if (listed && !listed.has(id) && now - live.startedAt >= LIVE_UNLISTED_GRACE_MS) {
      await storage.delete(PREFIX + id);
      ended.push({ id, live, reason: "disconnected", at: now });
    } else keep.set(id, live);
  }
  await Promise.all(
    [...keep].map(async ([id, live]) => {
      const result = await check(live).catch((): TerminalCheckResult => "failed");
      if (result === "active") {
        if (live.failures !== 0) await putLive(storage, id, { ...live, failures: 0 });
        return;
      }
      const failures = live.failures + 1;
      if (result === "failed" && failures < TERMINAL_SESSION_CHECK_MAX_FAILURES) {
        await putLive(storage, id, { ...live, failures });
        return;
      }
      const reason: CloseReason = result === "revoked" ? "revoked" : "unverified";
      try {
        await executor.close(id, reason);
      } catch {
        // Not ended yet: kept, so the next round asks again.
        await putLive(storage, id, { ...live, failures });
        return;
      }
      await storage.delete(PREFIX + id);
      // Coolify reports both of the check's ends as "revoked".
      ended.push({ id, live, reason: "revoked", at: now });
    }),
  );
  return { remaining: (await listLive(storage)).size, ended };
}
