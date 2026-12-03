// Derived from coollabsio/coolify@91b7e3e:routes/web.php (server.command, project.application.command,
// project.database.command, project.service.command — middleware can.access.terminal; terminal.session),
// app/Http/Middleware/CanAccessTerminal.php, app/Providers/AuthServiceProvider.php (canAccessTerminal: admin or owner),
// app/Services/TerminalSessionService.php (redeem) and docker/coolify-terminal/terminal-server.js and terminal-utils.js
// (TERMINAL_CLOSE_CODES, rejectTerminalSocket, handleTerminalToken) (Apache-2.0), modified.
//
// DP-192: the terminal's routes.
//
//   GET  …/servers/{uuid}/terminal                          the server's Terminal page
//   POST …/servers/{uuid}/terminal                          connectToServer(): { token, server, mode, … }
//   GET  …/{applications|databases|services}/{uuid}/terminal  the resource's page: its running containers
//   POST …/{applications|databases|services}/{uuid}/terminal  { target: "{server}:{container}", mode? }: the token
//   GET  /v1/organizations/{org}/deploy/terminal/ws?server={uuid}&token={64}   the WebSocket (from api-edge, no actor)
//
// Every page and token asks for canAccessTerminal: deploy.resource.write (Coolify's admin and owner); a denial answers
// 404 as every denial does. The WebSocket has no session: the token is its authentication, as the browser's Laravel
// session and the token are Coolify's. The token is redeemed in the server's SshSession (once, within 60 seconds), the
// actor it was issued to is asked again for canAccessTerminal, the server and the container are checked again, and only
// then are the private key and the remote command put in the header of the upgrade the Durable Object forwards to
// apps/ssh-executor. A refusal is the terminal server's: the socket is accepted and closed with 4403 and its reason.
//
// DP-235: redeem()'s live session. Before the upgrade, the session gets a random 64-character id and its record (the
// actor, the sign-in session's public id, the org, the server, the container, the mode) goes to the server's SshSession
// (POST /__terminal/live), whose 60-second check (terminal/live.ts, terminal/session-check.ts) ends it by that id when
// the sign-in session was revoked, the actor lost canAccessTerminal, or the server's terminal was turned off.
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { withOrg } from "@saas/db/deploy";
import { errorResponse, methodNotAllowed, successResponse } from "../http.js";
import { authorizeDeploy, readJson } from "./cloud-tokens.js";
import { serverRemoteOf } from "../servers/remote.js";
import { frameOf } from "./image-scan-pages.js";
import { bytesToBase64 } from "../executor.js";
import { parseOrgPublicId } from "../ids.js";
import type { LogResourceKind } from "../runtime-logs/page.js";
import { TERMINAL_MESSAGES, TERMINAL_TOKEN_RE, randomTerminalToken, terminalTokenKey } from "../terminal/commands.js";
import { grantOf, type TerminalGrant } from "../terminal/tokens.js";
import { LIVE_PATH } from "../terminal/live.js";
import { terminalAuditOf, type TerminalAudit } from "../terminal/audit.js";
import { issueGlobalTerminal, showGlobalTerminal } from "../terminal/global.js";
import type { LiveTerminal } from "../terminal/session-check.js";
import {
  issueContainerTerminal,
  issueServerTerminal,
  redeemTerminal,
  showResourceTerminal,
  showServerTerminal,
  TerminalRefusal,
  type GrantIssuer,
  type RedeemedTerminal,
  type TerminalContext,
} from "../terminal/page.js";

const UUID_RE = /^[A-Za-z0-9-]{1,255}$/;

/** The WebSocket's path, at the edge and here. */
export const TERMINAL_WS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/terminal\/ws\/?$/;

/** terminal-utils.js' TERMINAL_CLOSE_CODES. */
export const TERMINAL_CLOSE_CODES = { AUTH_REJECTED: 4401, TOKEN_REJECTED: 4403, AUTH_UNAVAILABLE: 1011 } as const;

/** The header apps/ssh-executor reads the session from (terminal.go). */
export const TERMINAL_HEADER = "X-Freeploy-Terminal";

/** Whether handleResourceTerminal serves the route: …/{uuid}/terminal. */
export const isTerminalRoute = (segments: string[]): boolean => segments.length === 2 && segments[1] === "terminal" && UUID_RE.test(segments[0] ?? "");

/** Runs fn in one transaction confined to the org, with the org's servers over the SSH executor; replaceable for tests. */
export type TerminalRunner = <T>(env: Env, orgId: string, fn: (ctx: TerminalContext) => Promise<T>) => Promise<T>;

export const runTerminalInOrg: TerminalRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, (tx) => fn({ tx, orgId, env, remote: serverRemoteOf(tx, orgId, env) }));
  } finally {
    await db.dispose();
  }
};

type SessionNamespace = NonNullable<Env["SSH_SESSION"]>;
const stubOf = (ns: SessionNamespace, serverUuid: string) => ns.get(ns.idFromName(serverUuid));

/** The server's SshSession keeps the grant (POST /__terminal/issue). */
export const sessionIssuer =
  (ns: SessionNamespace): GrantIssuer =>
  async (serverUuid, key, grant) => {
    const res = await stubOf(ns, serverUuid).fetch(new Request("http://ssh-executor/__terminal/issue", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, grant }) }));
    if (res.status !== 204) throw new Error(`the terminal token was not kept (${res.status})`);
  };

/** The frame of the resource's heading and sidebar; replaceable for tests. */
export type TerminalFrameLoader = (env: Env, orgId: string, ctx: TerminalContext, kind: LogResourceKind, uuid: string) => Promise<Record<string, unknown> | null>;

const refusal = (e: unknown, requestId: string): Response =>
  e instanceof TerminalRefusal ? errorResponse("validation_failed", e.message, 422, requestId) : errorResponse("internal_error", "Service unavailable", 503, requestId);

/** /servers/{uuid}/terminal */
export async function handleServerTerminal(
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgId: string,
  uuid: string,
  request: Request,
  runner: TerminalRunner = runTerminalInOrg,
  issuer?: GrantIssuer,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed(requestId);
  const auth = await authorizeDeploy(env, requestId, actor, orgId, true);
  if (!auth.ok) return auth.response;
  const notFound = () => errorResponse("not_found", "Not found", 404, requestId);
  try {
    if (request.method === "GET") {
      const page = await runner(env, orgId, (ctx) => showServerTerminal(ctx, uuid));
      return page ? successResponse(page, requestId) : notFound();
    }
    const issue = issuer ?? (env.SSH_SESSION ? sessionIssuer(env.SSH_SESSION) : null);
    if (!issue) return errorResponse("unsupported", TERMINAL_MESSAGES.unavailable, 501, requestId);
    const issued = await runner(env, orgId, (ctx) => issueServerTerminal(ctx, issue, actor, uuid));
    return issued ? successResponse(issued, requestId) : notFound();
  } catch (e) {
    return refusal(e, requestId);
  }
}

/** /{applications|databases|services}/{uuid}/terminal */
export async function handleResourceTerminal(
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgId: string,
  kind: LogResourceKind,
  segments: string[],
  request: Request,
  runner: TerminalRunner = runTerminalInOrg,
  frame: TerminalFrameLoader = (e, o, ctx, k, u) => frameOf(ctx.tx, e, o, k, u, true),
  issuer?: GrantIssuer,
): Promise<Response> {
  const uuid = segments[0]!;
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed(requestId);
  const auth = await authorizeDeploy(env, requestId, actor, orgId, true);
  if (!auth.ok) return auth.response;
  const notFound = () => errorResponse("not_found", "Not found", 404, requestId);
  try {
    if (request.method === "GET") {
      const page = await runner(env, orgId, async (ctx) => {
        const resource = await frame(env, orgId, ctx, kind, uuid);
        const terminal = resource ? await showResourceTerminal(ctx, kind, uuid) : null;
        return resource && terminal ? { ...resource, ...terminal } : null;
      });
      return page ? successResponse(page, requestId) : notFound();
    }
    const body = (await readJson(request)) as { target?: unknown; mode?: unknown };
    const issue = issuer ?? (env.SSH_SESSION ? sessionIssuer(env.SSH_SESSION) : null);
    if (!issue) return errorResponse("unsupported", TERMINAL_MESSAGES.unavailable, 501, requestId);
    const issued = await runner(env, orgId, (ctx) => issueContainerTerminal(ctx, issue, actor, kind, uuid, body ?? {}));
    return issued ? successResponse(issued, requestId) : notFound();
  } catch (e) {
    return refusal(e, requestId);
  }
}

// ── DP-236: the global Terminal page ────────────────────────────────────────

/** GET|POST /v1/organizations/{org}/deploy/terminal (the WebSocket is …/terminal/ws). */
export const TERMINAL_PAGE_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/terminal\/?$/;

/** /terminal: Terminal\Index's servers and containers, and a target's token. */
export async function handleGlobalTerminal(env: Env, requestId: string, actor: ActorContext, orgId: string, request: Request, runner: TerminalRunner = runTerminalInOrg, issuer?: GrantIssuer): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed(requestId);
  const auth = await authorizeDeploy(env, requestId, actor, orgId, true);
  if (!auth.ok) return auth.response;
  try {
    if (request.method === "GET") return successResponse(await runner(env, orgId, (ctx) => showGlobalTerminal(ctx)), requestId);
    const body = (await readJson(request)) as { target?: unknown; mode?: unknown };
    const issue = issuer ?? (env.SSH_SESSION ? sessionIssuer(env.SSH_SESSION) : null);
    if (!issue) return errorResponse("unsupported", TERMINAL_MESSAGES.unavailable, 501, requestId);
    const issued = await runner(env, orgId, (ctx) => issueGlobalTerminal(ctx, issue, actor, body ?? {}));
    return issued ? successResponse(issued, requestId) : errorResponse("not_found", "Not found", 404, requestId);
  } catch (e) {
    return refusal(e, requestId);
  }
}

// ── the WebSocket ───────────────────────────────────────────────────────────

export interface TerminalSocketDeps {
  /** POST /__terminal/redeem of the server's SshSession: the grant once, or null. */
  pull(serverUuid: string, key: string): Promise<TerminalGrant | null>;
  /** DP-235: POST /__terminal/live of the server's SshSession: the live session its 60-second check watches. */
  track(serverUuid: string, id: string, live: LiveTerminal): Promise<void>;
  /** DP-236: terminal.session.started in the org's audit log (best effort). */
  audit: TerminalAudit;
  /** The upgrade to apps/ssh-executor's /terminal through the server's SshSession. */
  connect(serverUuid: string, header: string): Promise<Response>;
  /** rejectTerminalSocket(): a socket accepted only to be closed with the code and reason. */
  reject(code: number, reason: string): Response;
  runner: TerminalRunner;
}

/** A WebSocket closed at once with Coolify's code, so the browser can read why (it cannot read a handshake's status). */
export function rejectedSocket(code: number, reason: string): Response {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

export function sessionSocketDeps(env: Env): TerminalSocketDeps | null {
  const ns = env.SSH_SESSION;
  if (!ns) return null;
  return {
    async pull(serverUuid, key) {
      const res = await stubOf(ns, serverUuid).fetch(new Request("http://ssh-executor/__terminal/redeem", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }) }));
      return res.ok ? grantOf(await res.json()) : null;
    },
    async track(serverUuid, id, live) {
      const res = await stubOf(ns, serverUuid).fetch(new Request(`http://ssh-executor${LIVE_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, live }) }));
      if (res.status !== 204) throw new Error(`the live terminal session was not kept (${res.status})`);
    },
    audit: terminalAuditOf(env),
    connect: (serverUuid, header) => stubOf(ns, serverUuid).fetch(new Request("http://ssh-executor/terminal", { headers: { Upgrade: "websocket", [TERMINAL_HEADER]: header } })),
    reject: rejectedSocket,
    runner: runTerminalInOrg,
  };
}

/** The X-Freeploy-Terminal header: base64 of { conn, command, attach, session }. */
export function terminalHeader(r: RedeemedTerminal, session?: string): string {
  return bytesToBase64(new TextEncoder().encode(JSON.stringify({ conn: r.conn, command: r.command, attach: r.attach, ...(session ? { session } : {}) })));
}

/** redeem()'s live session record (Cache::put($this->liveSessionKey($sessionId), $session, …)). */
export function liveTerminalOf(grant: TerminalGrant, r: RedeemedTerminal, now = Date.now()): LiveTerminal {
  return {
    orgId: grant.orgId,
    subjectId: grant.subjectId,
    subjectType: grant.subjectType,
    sessionId: grant.sessionId,
    serverUuid: grant.serverUuid,
    serverName: r.serverName,
    container: grant.container,
    mode: grant.container === null ? "host" : grant.mode,
    startedAt: now,
    failures: 0,
    ...(grant.clientIp ? { clientIp: grant.clientIp } : {}),
    ...(grant.userAgent ? { userAgent: grant.userAgent } : {}),
  };
}

/** GET /v1/organizations/{org}/deploy/terminal/ws?server=&token= (handleTerminalToken() and redeem()). */
export async function handleTerminalSocket(env: Env, requestId: string, request: Request, orgPublicId: string, deps: TerminalSocketDeps | null = sessionSocketDeps(env)): Promise<Response> {
  if (request.method !== "GET") return methodNotAllowed(requestId);
  if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") return errorResponse("unsupported", "Expected a WebSocket upgrade", 426, requestId);
  if (!deps) return errorResponse("unsupported", TERMINAL_MESSAGES.unavailable, 501, requestId);
  const url = new URL(request.url);
  const token = url.searchParams.get("token") ?? "";
  const serverUuid = url.searchParams.get("server") ?? "";
  const orgId = parseOrgPublicId(orgPublicId);
  if (!TERMINAL_TOKEN_RE.test(token) || !UUID_RE.test(serverUuid) || !orgId) return deps.reject(TERMINAL_CLOSE_CODES.TOKEN_REJECTED, TERMINAL_MESSAGES.invalidToken);
  try {
    const grant = await deps.pull(serverUuid, await terminalTokenKey(token));
    if (!grant || grant.orgId !== orgId || grant.serverUuid !== serverUuid) return deps.reject(TERMINAL_CLOSE_CODES.TOKEN_REJECTED, TERMINAL_MESSAGES.tokenRejected);
    // CanAccessTerminal on terminal.session: the user the token was issued to must still be an admin of the team.
    const auth = await authorizeDeploy(env, requestId, { subjectId: grant.subjectId, subjectType: grant.subjectType }, orgId, true);
    if (!auth.ok) return deps.reject(TERMINAL_CLOSE_CODES.TOKEN_REJECTED, TERMINAL_MESSAGES.tokenRejected);
    const redeemed = await deps.runner(env, orgId, (ctx) => redeemTerminal(ctx, grant));
    // DP-235: Str::random(64) as the session id, watched by the server's SshSession every 60 seconds.
    const session = randomTerminalToken();
    const live = liveTerminalOf(grant, redeemed);
    await deps.track(serverUuid, session, live);
    // DP-236: auditLog('terminal.session.started'); a line that cannot be written does not refuse the terminal.
    await deps.audit([{ action: "started", live, at: live.startedAt }], requestId).catch(() => undefined);
    return await deps.connect(serverUuid, terminalHeader(redeemed, session));
  } catch (e) {
    if (e instanceof TerminalRefusal) return deps.reject(TERMINAL_CLOSE_CODES.TOKEN_REJECTED, TERMINAL_MESSAGES.tokenRejected);
    return deps.reject(TERMINAL_CLOSE_CODES.AUTH_UNAVAILABLE, "Internal Server Error");
  }
}
