// Derived from coollabsio/coolify@91b7e3e:app/Services/TerminalSessionService.php (check: the live session, the user
// an admin of the server's team, the server's terminal enabled, not force-disabled, not transferred away),
// routes/web.php (terminal.session.check: the `auth` middleware) and docker/coolify-terminal/terminal-utils.js
// (terminalSessionCheckResult: active, revoked or failed) (Apache-2.0), modified.
//
// DP-235: the terminal's 60-second session check. Coolify's terminal server posts the session id with the browser's
// cookie to /terminal/session/check every minute; a 401/403/404/419 ends the PTY ("access to this terminal was
// revoked"), anything else is a failed check, and three in a row end it ("Coolify could not verify access to this
// terminal"). Here the server's SshSession Durable Object runs the check (terminal/live.ts) with what the WebSocket's
// redeem left it — the actor, the org, the server, the container and the sign-in session's public id, never a token
// or a key — and asks:
//   - identity whether the sign-in session is still live (a logout or a password change revokes it): the `auth`
//     middleware;
//   - membership and policy whether the actor may still write deploy resources in the org (canAccessTerminal: admin
//     or owner): a lost role or a removal from the team;
//   - the database whether the server is still the org's with its terminal enabled, not force-disabled and not
//     transferred away.
// An answer that could not be had (a worker unreachable, a 5xx, the database) is a failed check, never a revocation.
// Not checked: the team's required two-factor (`is_two_factor_required`), which Freeploy's console enforces when a page
// loads, and the cloud subscription (serverTeamHasSubscription), as redeem() here does not check it either.
import type { Env } from "../env.js";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { withOrg } from "@saas/db/deploy";
import { fetchAuthorizationContext } from "../membership-client.js";
import { authorizeViaPolicy } from "../policy-client.js";
import { findServer } from "../api-v1/server-settings.js";
import { terminalServerRefusal } from "./page.js";
import type { TerminalMode } from "./commands.js";

/** What the Durable Object keeps of a live terminal session (Coolify's terminal-live-session cache entry). */
export interface LiveTerminal {
  orgId: string;
  subjectId: string;
  subjectType: string;
  /** The sign-in session's public id (`ses_<hex>`); null for an actor without one. */
  sessionId: string | null;
  serverUuid: string;
  serverName: string;
  container: string | null;
  /** "host" for the server's own shell, as Coolify's session record. */
  mode: TerminalMode | "host";
  /** Epoch milliseconds. */
  startedAt: number;
  /** Failed checks in a row. */
  failures: number;
  /** DP-254: the session record's client_ip and user_agent (the grant's). */
  clientIp?: string;
  userAgent?: string;
}

/** terminalSessionCheckResult(): the session may stay, may not, or the answer could not be had. */
export type TerminalCheckResult = "active" | "revoked" | "failed";

/** The check's three questions; replaceable for tests. Each throws when it cannot be answered. */
export interface SessionCheckDeps {
  /** Whether the sign-in session is neither revoked nor expired. */
  sessionActive(sessionId: string): Promise<boolean>;
  /** Whether the actor may still open a terminal in the org (deploy.resource.write). */
  mayAccessTerminal(live: LiveTerminal): Promise<boolean>;
  /** Whether the server is the org's and its terminal may be used. */
  serverAllows(live: LiveTerminal): Promise<boolean>;
}

/** TerminalSessionService::check(), read as terminalSessionCheckResult(). */
export async function checkLiveTerminal(live: LiveTerminal, deps: SessionCheckDeps): Promise<TerminalCheckResult> {
  try {
    if (live.sessionId !== null && !(await deps.sessionActive(live.sessionId))) return "revoked";
    if (!(await deps.mayAccessTerminal(live))) return "revoked";
    return (await deps.serverAllows(live)) ? "active" : "revoked";
  } catch {
    return "failed";
  }
}

class Unanswered extends Error {}

/** A membership or policy reason that is an outage, not a denial. */
const outage = (reason: string | undefined): boolean => /^(membership_(unreachable|bad_body|status_5\d\d)|policy_(unreachable|status_\d+))$/.test(reason ?? "");

/** Runs fn with a transaction confined to the org. */
export type OrgReader = <T>(env: Env, orgId: string, fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>;

export const readInOrg: OrgReader = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
};

/** The questions over the worker's bindings and database. */
export function sessionCheckDeps(env: Env, inOrg: OrgReader = readInOrg, requestId = "terminal-session-check"): SessionCheckDeps {
  return {
    async sessionActive(sessionId) {
      if (!env.IDENTITY_WORKER) throw new Unanswered("identity is not bound");
      const res = await env.IDENTITY_WORKER.fetch(`http://identity-worker/v1/internal/sessions/${encodeURIComponent(sessionId)}`, { headers: { "x-request-id": requestId } });
      if (!res.ok) throw new Unanswered(`identity answered ${res.status}`);
      const body = (await res.json()) as { data?: { active?: unknown } };
      if (typeof body.data?.active !== "boolean") throw new Unanswered("identity's answer has no active");
      return body.data.active;
    },
    async mayAccessTerminal(live) {
      if (!env.MEMBERSHIP_WORKER || !env.POLICY_WORKER) throw new Unanswered("membership or policy is not bound");
      const ctx = await fetchAuthorizationContext(env.MEMBERSHIP_WORKER, live.subjectId, live.subjectType, live.orgId, requestId);
      if (!ctx.ok) {
        if (outage(ctx.reason)) throw new Unanswered(ctx.reason);
        return false;
      }
      const write = await authorizeViaPolicy(env.POLICY_WORKER, live.subjectId, live.subjectType, "deploy.resource.write", { kind: "organization", orgId: live.orgId as never }, ctx.memberships, requestId);
      if (!write.allow && outage(write.reason)) throw new Unanswered(write.reason);
      return write.allow;
    },
    async serverAllows(live) {
      if (!env.PLATFORM_DB) throw new Unanswered("no database");
      return inOrg(env, live.orgId, async (tx) => {
        const f = await findServer(tx, live.serverUuid);
        return f !== null && terminalServerRefusal(f) === null;
      });
    },
  };
}
