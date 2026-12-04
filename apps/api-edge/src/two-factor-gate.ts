// Derived from coollabsio/coolify@91b7e3e:app/Http/Middleware/RequireTeamTwoFactor.php, app/Http/Kernel.php (the
// middleware is in the `web` group only) and bootstrap/helpers/subscriptions.php (allowedPathsForTwoFactorSetup)
// (Apache-2.0), modified.
//
// DP-265: a team that requires two-factor authentication refuses, at the request, a member who has not confirmed it.
// Coolify's middleware runs on every web request of a signed-in user whose current team requires it and answers a
// JSON request abort(403, 'Your team requires two-factor authentication. Configure it to continue.'), except on the
// pages that set it up. Freeploy's team is the org in the path, so the gate is every
// `/v1/organizations/{org}[/…]` request of a sign-in session; the setup, the sign-out, the profile and the org list
// are identity's `/v1/auth/*` and `/v1/organizations`, outside it, and stay reachable.
//
// Tokens follow Coolify's rule for tokens: its `api` middleware group (Sanctum tokens) has no RequireTeamTwoFactor,
// so neither Coolify's /api/v1 nor an API key (a non-session bearer) is gated. membership-worker decides
// (`/v1/internal/membership/two-factor-gate`: the team's flag read from the database, the membership, identity's
// confirmed two-factor); it failing refuses the request (503), as the middleware's own database read would.
import type { Env } from "./env.js";
import { errorResponse } from "./http.js";
import { resolveActor } from "./resolve-actor.js";
import { hashToken } from "./actor-cache.js";
import { currentTimingSink, recordTiming, timed } from "@saas/db/hyperdrive";
import { importServerTiming } from "@saas/contracts/timing";

/** RequireTeamTwoFactor's abort(403, …). */
export const TWO_FACTOR_REQUIRED_MESSAGE = "Your team requires two-factor authentication. Configure it to continue.";

const ORG_SCOPED_RE = /^\/v1\/organizations\/([^/]+)(?:\/.*)?$/;
const SESSION_BEARER_RE = /^Bearer\s+sps_ses_/i;

/** The org of a request the gate covers: an org-scoped path of a sign-in session; null otherwise. */
export function twoFactorGateOrg(pathname: string, authorization: string | null): string | null {
  if (!SESSION_BEARER_RE.test(authorization ?? "")) return null;
  return pathname.match(ORG_SCOPED_RE)?.[1] ?? null;
}

/**
 * DP-263: the isolate's copy of a "not blocked" answer, by org and user, for reads. A GET or HEAD may pass on an answer
 * membership-worker gave within GATE_PASS_TTL_MS; every other method asks, and so does any request after a "blocked",
 * an error or no answer at all (none is kept: the gate still fails closed). So a team that starts requiring two-factor
 * authentication refuses a member's reads within 30 s on an isolate that held a pass, and its writes at once.
 */
export const GATE_PASS_TTL_MS = 30_000;
const GATE_MAX_ENTRIES = 2000;

export interface GatePassStore {
  passed(key: string): boolean | Promise<boolean>;
  remember(key: string): void | Promise<void>;
  forget(key: string): void | Promise<void>;
}

/** An isolate's store; `now` replaceable for tests. `remember(key, exp)` keeps a pass until `exp` (a shared copy's stamp). */
export function memoryGatePasses(now: () => number = Date.now): GatePassStore & { remember(key: string, exp?: number): void } {
  const passes = new Map<string, number>();
  return {
    passed: (key) => (passes.get(key) ?? 0) > now(),
    remember(key: string, exp: number = now() + GATE_PASS_TTL_MS) {
      passes.delete(key);
      passes.set(key, exp);
      while (passes.size > GATE_MAX_ENTRIES) passes.delete(passes.keys().next().value!);
    },
    forget: (key) => void passes.delete(key),
  };
}

type CacheLike = {
  match(key: string): Promise<Response | undefined>;
  put(key: string, res: Response): Promise<void>;
  delete(key: string): Promise<boolean>;
};

/**
 * DP-276: the data centre's copy of a pass (the Cache API, shared by every isolate there), behind the isolate's. A cold
 * isolate's read then passes on a pass another isolate was given, instead of asking membership-worker. Bounds as the
 * isolate's: the entry holds the expiry stamped when membership-worker answered (GATE_PASS_TTL_MS), and a copy keeps
 * it; reads only (twoFactorGate asks for every other method); a refusal, an error or no answer deletes the entry here.
 * The key is a SHA-256 of the org and the user; the value is the stamp alone. Best-effort: an error is a miss.
 */
export function cacheApiGatePasses(cache: CacheLike, now: () => number = Date.now): GatePassStore {
  const local = memoryGatePasses(now);
  const url = async (key: string) => `https://gate-pass.internal/v1/${await hashToken(`two-factor-gate\u0000${key}`)}`;
  return {
    async passed(key) {
      if (local.passed(key)) return true;
      try {
        const res = await cache.match(await url(key));
        if (!res) return false;
        const { exp } = (await res.json()) as { exp?: unknown };
        if (typeof exp !== "number" || exp <= now()) return false;
        local.remember(key, exp);
        recordTiming("edge_2fa_colo_hit", 0);
        return true;
      } catch {
        return false;
      }
    },
    async remember(key) {
      const exp = now() + GATE_PASS_TTL_MS;
      local.remember(key, exp);
      try {
        await cache.put(await url(key), new Response(JSON.stringify({ exp }), { headers: { "content-type": "application/json", "cache-control": `max-age=${GATE_PASS_TTL_MS / 1000}` } }));
      } catch {
        /* best-effort */
      }
    },
    async forget(key) {
      local.forget(key);
      try {
        await cache.delete(await url(key));
      } catch {
        /* best-effort */
      }
    },
  };
}

const noPasses: GatePassStore = { passed: () => false, remember: () => undefined, forget: () => undefined };
// In a Worker (the Cache API exists): the isolate's copy in front of the data centre's. Under jest: none, so every test
// asks, as before.
const isolatePasses: GatePassStore =
  typeof caches !== "undefined" && (caches as unknown as { default?: CacheLike }).default
    ? cacheApiGatePasses((caches as unknown as { default: CacheLike }).default)
    : noPasses;

/** Null to go on; Coolify's 403 when the team requires two-factor authentication the user has not confirmed. */
export async function twoFactorGate(request: Request, env: Env, requestId: string, pathname: string, passes: GatePassStore = isolatePasses): Promise<Response | null> {
  const org = twoFactorGateOrg(pathname, request.headers.get("authorization"));
  if (!org || request.method === "OPTIONS") return null;
  // The session as every facade resolves it (cached); a failure is the facade's to answer.
  const actor = await resolveActor(request, env, requestId);
  if ("error" in actor || actor.subjectType !== "user") return null;
  const key = `${org}\u0000${actor.subjectId}`;
  const read = request.method === "GET" || request.method === "HEAD";
  if (read && (await timed("edge_2fa_cache", async () => passes.passed(key)))) {
    recordTiming("edge_2fa_hit", 0);
    return null;
  }
  // A "not blocked" answer is kept (it replaces the pass); anything else drops the pass — this isolate's and, DP-276,
  // the data centre's — as DP-263 did before asking.
  const answer = await askGate(env, requestId, org, actor.subjectId);
  if (answer.pass) await passes.remember(key);
  else await passes.forget(key);
  return answer.response;
}

/** membership-worker's answer: `pass` only for "not blocked"; `response` null to go on, else the 403 or the 503. */
async function askGate(env: Env, requestId: string, org: string, subjectId: string): Promise<{ pass: boolean; response: Response | null }> {
  const refuse = (response: Response) => ({ pass: false, response });
  if (!env.MEMBERSHIP_WORKER) return refuse(errorResponse("internal_error", "Membership service unavailable", 503, requestId));
  const membership = env.MEMBERSHIP_WORKER;
  try {
    // DP-274: membership-worker's call as `edge_2fa_call`, its own entries as `tfa_…`.
    const { res, body } = await timed("edge_2fa_call", async () => {
      const res = await membership.fetch("https://membership.internal/v1/internal/membership/two-factor-gate", {
        method: "POST",
        headers: { "content-type": "application/json", "x-request-id": requestId },
        body: JSON.stringify({ orgId: org, subjectId }),
      });
      importServerTiming(currentTimingSink(), res.headers.get("server-timing"), "tfa_");
      return { res, body: res.ok ? ((await res.json()) as { data?: { blocked?: unknown } }) : null };
    });
    if (!res.ok || !body) return refuse(errorResponse("internal_error", "Membership service unavailable", 503, requestId));
    if (body.data?.blocked === true) return refuse(errorResponse("two_factor_required", TWO_FACTOR_REQUIRED_MESSAGE, 403, requestId));
    // "Not blocked" is kept; any other answer goes on without being kept (DP-263's behaviour, unchanged).
    return { pass: body.data?.blocked === false, response: null };
  } catch {
    return refuse(errorResponse("internal_error", "Membership service unavailable", 503, requestId));
  }
}
