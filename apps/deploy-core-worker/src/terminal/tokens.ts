// Derived from coollabsio/coolify@91b7e3e:app/Services/TerminalSessionService.php (issue, redeem: the cache entry
// under the token, pulled under a lock) (Apache-2.0), modified.
//
// DP-192: the one-time terminal tokens. Coolify keeps a token's payload in its cache for 60 seconds and pulls it once.
// Here the server's SshSession Durable Object keeps it, under the token's SHA-256 (never the token), and a redeem
// deletes it in the same turn — a Durable Object runs one request at a time, so two redeems cannot both find it.
// No private key or command is in a grant: the worker loads and builds them after the redeem.
import type { TerminalMode } from "./commands.js";

/** What a token allows: who asked, for which org, server and container, in which mode, until when. */
export interface TerminalGrant {
  orgId: string;
  subjectId: string;
  subjectType: string;
  /** DP-235: the sign-in session (`ses_<hex>`) the token was asked with; null for none (an API key). */
  sessionId: string | null;
  serverUuid: string;
  /** null: the server's own shell. */
  container: string | null;
  mode: TerminalMode;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** DP-254: the browser's address and user agent on the page's request (issue()'s client_ip and user_agent). */
  clientIp?: string;
  userAgent?: string;
}

/** The part of DurableObjectStorage the store uses (a Map in tests). */
export interface TokenStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}

const PREFIX = "terminal-token:";

/** Cache::put($this->cacheKey($token), …, now()->addSeconds(TOKEN_TTL_SECONDS)); expired grants are dropped then too. */
export async function putGrant(storage: TokenStorage, key: string, grant: TerminalGrant, now = Date.now()): Promise<void> {
  for (const [k, g] of await storage.list<TerminalGrant>({ prefix: PREFIX })) if (g.expiresAt <= now) await storage.delete(k);
  await storage.put(PREFIX + key, grant);
}

/** Cache::pull(): the grant once, and only before it expired. */
export async function pullGrant(storage: TokenStorage, key: string, now = Date.now()): Promise<TerminalGrant | null> {
  const grant = await storage.get<TerminalGrant>(PREFIX + key);
  if (!grant) return null;
  await storage.delete(PREFIX + key);
  return grant.expiresAt > now ? grant : null;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The SshSession's own terminal paths (ssh-session.ts); null for what goes to the container. */
export async function terminalTokenRequest(storage: TokenStorage, request: Request, containerRunning: boolean): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path === "/terminal/close" && !containerRunning) return json({ closed: 0 });
  if (path !== "/__terminal/issue" && path !== "/__terminal/redeem") return null;
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const body = (await request.json().catch(() => null)) as { key?: unknown; grant?: unknown } | null;
  if (!body || typeof body.key !== "string" || !/^[0-9a-f]{64}$/.test(body.key)) return new Response(null, { status: 400 });
  if (path === "/__terminal/issue") {
    const grant = grantOf(body.grant);
    if (!grant) return new Response(null, { status: 400 });
    await putGrant(storage, body.key, grant);
    return new Response(null, { status: 204 });
  }
  const grant = await pullGrant(storage, body.key);
  return grant ? json(grant) : new Response(null, { status: 404 });
}

/**
 * The server's terminal was turned off: its open sessions end with Coolify's "revoked" notice (what the terminal
 * server's session check does within a minute). Best effort: a session still ends at its maximum duration.
 */
export async function closeServerTerminals(ns: { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): { fetch(request: Request): Promise<Response> } } | undefined, serverUuid: string): Promise<void> {
  if (!ns) return;
  try {
    await ns.get(ns.idFromName(serverUuid)).fetch(new Request("http://ssh-executor/terminal/close", { method: "POST" }));
  } catch {
    // The session ends at its maximum duration.
  }
}

const isObject =(v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The grant of an /__terminal/issue body, when it is one. */
export function grantOf(v: unknown): TerminalGrant | null {
  if (!isObject(v)) return null;
  const { orgId, subjectId, subjectType, serverUuid, container, mode, expiresAt } = v;
  if (typeof orgId !== "string" || typeof subjectId !== "string" || typeof subjectType !== "string" || typeof serverUuid !== "string") return null;
  if (container !== null && typeof container !== "string") return null;
  if (mode !== "shell" && mode !== "attach") return null;
  if (typeof expiresAt !== "number") return null;
  const sessionId = typeof v.sessionId === "string" ? v.sessionId : null;
  return { orgId, subjectId, subjectType, sessionId, serverUuid, container, mode, expiresAt };
}
