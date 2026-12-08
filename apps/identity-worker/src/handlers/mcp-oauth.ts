// MCP OAuth (freeploy-mcp-oauth): MCP clients connect to /mcp by signing in in a browser, as Orun Cloud's MCP
// connection works. api-edge serves the public OAuth surface and forwards here:
//
//   POST   /v1/internal/mcp-oauth/register         (api-edge only) RFC 7591 dynamic client registration → raw JSON
//   POST   /v1/internal/mcp-oauth/token            (api-edge only) RFC 6749 token endpoint → raw JSON
//   GET    /v1/mcp-oauth/clients/{clientId}        the consent page: the client's name, and whether ?redirect_uri is its own
//   POST   /v1/mcp-oauth/authorize                 the consent page's Allow: { clientId, redirectUri, codeChallenge,
//                                                  codeChallengeMethod: "S256", orgId, abilities } → { code }
//   GET    /v1/mcp-oauth/connections               Keys & Tokens → MCP connections: the user's live connections
//   DELETE /v1/mcp-oauth/connections/{id}          disconnect
//
// The session routes come from api-edge with the signed-in user (x-actor-subject-id). A connection is backed by an
// API token row in the team the user chose, with the abilities they allowed (validated as the API Tokens page
// validates a new token), so /mcp checks it exactly as it checks a token (resolveApiToken).
import type { Env } from "../env.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { createApiTokenStore, createMcpOauthStore, type ApiTokenStore, type McpOauthGrantRow, type McpOauthStore } from "@saas/db/identity";
import { errorResponse, successResponse } from "../http.js";
import { parseOrgPublicId, parseSubjectUuid } from "../ids.js";
import { generateSecret, sha256Hex, timingSafeEqual, validateTokenForm, type CoolifyRole } from "../api-tokens/rules.js";
import { roleResolver } from "./api-tokens.js";
import {
  ACCESS_TOKEN_PREFIX,
  ACCESS_TOKEN_TTL_MS,
  allowedRedirect,
  checkRegistration,
  CLIENT_GC_LIMIT,
  CLIENT_ID_PREFIX,
  CLIENT_TTL_MS,
  CODE_PREFIX,
  CODE_TTL_MS,
  fetchMetadataDocument,
  isCodeChallenge,
  isMetadataDocumentClientId,
  type ResolvedClient,
  isCodeVerifier,
  randomHex,
  REFRESH_TOKEN_PREFIX,
  REFRESH_TOKEN_TTL_MS,
  s256,
} from "../mcp-oauth/rules.js";

export const MCP_OAUTH_REGISTER_PATH = "/v1/internal/mcp-oauth/register";
export const MCP_OAUTH_TOKEN_PATH = "/v1/internal/mcp-oauth/token";
export const MCP_OAUTH_SESSION_RE = /^\/v1\/mcp-oauth\/(clients|authorize|connections)(?:\/([^/]+))?$/;

export interface McpOauthStores {
  tokens: ApiTokenStore;
  oauth: McpOauthStore;
}

export interface McpOauthDeps {
  /** Runs fn with the stores, in one transaction. Replaceable in tests. */
  withStores?: <T>(fn: (s: McpOauthStores) => Promise<T>) => Promise<T>;
  roleOf?: (userPublicId: string, orgUuid: string, requestId: string) => Promise<CoolifyRole | null>;
  now?: () => Date;
  random?: (n: number) => Uint8Array;
  /** Fetches a client ID metadata document (tests replace it). */
  fetchMetadata?: typeof fetch;
}

/**
 * The client a client_id names: a registered one (dcr_…, while not expired) or, for an https client_id, its
 * metadata document's. Null when neither.
 */
async function resolveClient(clientId: string, env: Env, now: Date, deps?: McpOauthDeps): Promise<(ResolvedClient & { metadataDocument: boolean }) | null> {
  if (isMetadataDocumentClientId(clientId)) {
    const doc = await fetchMetadataDocument(clientId, deps?.fetchMetadata);
    return doc ? { ...doc, metadataDocument: true } : null;
  }
  const client = await storesRunner(env, deps)(({ oauth }) => oauth.findClient(clientId));
  if (!client || client.expiresAt.getTime() <= now.getTime()) return null;
  return { clientId: client.clientId, clientName: client.clientName, redirectUris: client.redirectUris, metadataDocument: false };
}

function storesRunner(env: Env, deps?: McpOauthDeps) {
  if (deps?.withStores) return deps.withStores;
  return async <T>(fn: (s: McpOauthStores) => Promise<T>): Promise<T> => {
    const db = createSqlExecutor(env.PLATFORM_DB!);
    try {
      return await db.transaction((tx) => fn({ tokens: createApiTokenStore(tx), oauth: createMcpOauthStore(tx) }));
    } finally {
      await db.dispose();
    }
  };
}

/** Raw OAuth JSON (RFC 6749 §5.1 / RFC 7591 §3.2.1): no envelope, never cached. */
function oauthJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store", pragma: "no-cache" } });
}
const oauthError = (error: string, description: string, status = 400) => oauthJson({ error, error_description: description }, status);

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/x-www-form-urlencoded")) {
      const out: Record<string, unknown> = {};
      new URLSearchParams(await request.text()).forEach((v, k) => {
        out[k] = v;
      });
      return out;
    }
    const b: unknown = await request.json();
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

// ── registration ──────────────────────────────────────────────────────────

export async function handleMcpOauthRegister(request: Request, env: Env, requestId: string, deps?: McpOauthDeps): Promise<Response> {
  if (request.method !== "POST") return oauthError("invalid_request", "POST only", 405);
  if (!deps?.withStores && !env.PLATFORM_DB) return oauthError("temporarily_unavailable", "Service unavailable", 503);
  const check = checkRegistration(await readBody(request));
  if (!check.ok) return oauthError(check.error, check.description);
  const now = (deps?.now ?? (() => new Date()))();
  const withStores = storesRunner(env, deps);
  try {
    const client = await withStores(async ({ oauth }) => {
      await oauth.collectExpired(now, CLIENT_GC_LIMIT);
      return oauth.createClient({
        clientId: `${CLIENT_ID_PREFIX}${randomHex(16, deps?.random)}`,
        clientName: check.value.clientName,
        redirectUris: check.value.redirectUris,
        createdAt: now,
        expiresAt: new Date(now.getTime() + CLIENT_TTL_MS),
      });
    });
    return oauthJson(
      {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(now.getTime() / 1000),
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: check.value.grantTypes,
        response_types: check.value.responseTypes,
      },
      201,
    );
  } catch {
    void requestId;
    return oauthError("temporarily_unavailable", "Service unavailable", 503);
  }
}

// ── token ─────────────────────────────────────────────────────────────────

interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  accessHash: string;
  refreshHash: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
}

async function issue(now: Date, random?: (n: number) => Uint8Array): Promise<IssuedTokens> {
  const accessToken = `${ACCESS_TOKEN_PREFIX}${randomHex(32, random)}`;
  const refreshToken = `${REFRESH_TOKEN_PREFIX}${randomHex(32, random)}`;
  return {
    accessToken,
    refreshToken,
    accessHash: await sha256Hex(accessToken),
    refreshHash: await sha256Hex(refreshToken),
    accessExpiresAt: new Date(now.getTime() + ACCESS_TOKEN_TTL_MS),
    refreshExpiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_MS),
  };
}

const tokenResponse = (t: IssuedTokens) =>
  oauthJson({ access_token: t.accessToken, token_type: "Bearer", expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000), refresh_token: t.refreshToken });

type TokenOutcome = { ok: true; tokens: IssuedTokens } | { ok: false; error: string; description: string };

export async function handleMcpOauthToken(request: Request, env: Env, requestId: string, deps?: McpOauthDeps): Promise<Response> {
  if (request.method !== "POST") return oauthError("invalid_request", "POST only", 405);
  if (!deps?.withStores && !env.PLATFORM_DB) return oauthError("temporarily_unavailable", "Service unavailable", 503);
  const body = await readBody(request);
  const grantType = str(body.grant_type);
  const clientId = str(body.client_id);
  const now = (deps?.now ?? (() => new Date()))();
  const withStores = storesRunner(env, deps);
  if (!clientId) return oauthError("invalid_client", "client_id is required", 401);

  try {
    let outcome: TokenOutcome;
    if (grantType === "authorization_code") {
      const code = str(body.code);
      const redirectUri = str(body.redirect_uri);
      const verifier = body.code_verifier;
      if (!code || !redirectUri || !isCodeVerifier(verifier)) return oauthError("invalid_request", "code, redirect_uri and a valid code_verifier are required");
      const codeHash = await sha256Hex(code);
      const challenge = await s256(verifier);
      const tokens = await issue(now, deps?.random);
      outcome = await withStores(async ({ tokens: apiTokens, oauth }): Promise<TokenOutcome> => {
        const row = await oauth.findCode(codeHash);
        if (!row) return { ok: false, error: "invalid_grant", description: "The authorization code is not valid" };
        if (row.usedAt) {
          // A replayed code: revoke the connection it created (RFC 6749 §4.1.2).
          if (row.grantId) await oauth.revokeGrant(row.grantId, null, now);
          return { ok: false, error: "invalid_grant", description: "The authorization code was already used" };
        }
        if (row.expiresAt.getTime() <= now.getTime()) return { ok: false, error: "invalid_grant", description: "The authorization code expired" };
        if (row.clientId !== clientId || row.redirectUri !== redirectUri) return { ok: false, error: "invalid_grant", description: "client_id or redirect_uri does not match" };
        if (!timingSafeEqual(row.codeChallenge, challenge)) return { ok: false, error: "invalid_grant", description: "PKCE verification failed" };
        if (!(await apiTokens.userIsActive(row.userId))) return { ok: false, error: "invalid_grant", description: "The user cannot sign in" };
        const grantId = crypto.randomUUID();
        const apiKeyId = crypto.randomUUID();
        const secret = generateSecret(deps?.random);
        await apiTokens.create({
          id: apiKeyId,
          servicePrincipalId: crypto.randomUUID(),
          orgId: row.orgId,
          userId: row.userId,
          name: connectionTokenName(row.clientName),
          abilities: row.abilities,
          keyPrefix: secret.slice(0, 8),
          // The token's own secret is never shown: the connection authenticates with its access token.
          keyHash: await sha256Hex(secret),
          expiresAt: null,
          createdAt: now,
        });
        await oauth.createGrant({
          id: grantId,
          apiKeyId,
          clientId: row.clientId,
          clientName: row.clientName,
          userId: row.userId,
          orgId: row.orgId,
          accessHash: tokens.accessHash,
          accessExpiresAt: tokens.accessExpiresAt,
          refreshHash: tokens.refreshHash,
          refreshExpiresAt: tokens.refreshExpiresAt,
          createdAt: now,
        });
        await oauth.markCodeUsed(codeHash, now, grantId);
        await oauth.touchClient(row.clientId, now, new Date(now.getTime() + CLIENT_TTL_MS));
        return { ok: true, tokens };
      });
    } else if (grantType === "refresh_token") {
      const refresh = str(body.refresh_token);
      if (!refresh) return oauthError("invalid_request", "refresh_token is required");
      const refreshHash = await sha256Hex(refresh);
      const tokens = await issue(now, deps?.random);
      outcome = await withStores(async ({ oauth }): Promise<TokenOutcome> => {
        const found = await oauth.findGrantByRefresh(refreshHash);
        if (!found) return { ok: false, error: "invalid_grant", description: "The refresh token is not valid" };
        const { grant, current } = found;
        if (!current) {
          // A rotated-out refresh token came back: someone else may hold it. End the connection.
          await oauth.revokeGrant(grant.id, null, now);
          return { ok: false, error: "invalid_grant", description: "The refresh token was already used" };
        }
        if (grant.clientId !== clientId) return { ok: false, error: "invalid_grant", description: "client_id does not match" };
        if (!live(grant, now, "refresh")) return { ok: false, error: "invalid_grant", description: "The connection was revoked or expired" };
        await oauth.rotateGrant(grant.id, { ...tokens, previousRefreshHash: grant.refreshHash, at: now });
        await oauth.touchClient(grant.clientId, now, new Date(now.getTime() + CLIENT_TTL_MS));
        return { ok: true, tokens };
      });
    } else {
      return oauthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
    }
    return outcome.ok ? tokenResponse(outcome.tokens) : oauthError(outcome.error, outcome.description);
  } catch {
    void requestId;
    return oauthError("temporarily_unavailable", "Service unavailable", 503);
  }
}

/** The backing API token's name, as the API Tokens page lists it. */
export const connectionTokenName = (clientName: string) => `MCP: ${clientName}`.slice(0, 255);

/** A grant that still authenticates: not revoked, its token still active, and the token kind not expired. */
export function live(grant: McpOauthGrantRow, now: Date, kind: "access" | "refresh"): boolean {
  if (grant.revokedAt || !grant.tokenActive) return false;
  const until = kind === "access" ? grant.accessExpiresAt : grant.refreshExpiresAt;
  return until.getTime() > now.getTime();
}

/** /mcp's bearer, when it is an access token: the backing API token's number, or null. */
export async function resolveMcpAccessToken(token: string, env: Env, deps?: McpOauthDeps): Promise<number | null> {
  if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return null;
  const now = (deps?.now ?? (() => new Date()))();
  const hash = await sha256Hex(token);
  return storesRunner(env, deps)(async ({ oauth }) => {
    const grant = await oauth.findGrantByAccess(hash);
    if (!grant || !timingSafeEqual(grant.accessHash, hash) || !live(grant, now, "access")) return null;
    await oauth.touchGrant(grant.id, now);
    return grant.tokenNumber;
  });
}

// ── the console's routes ──────────────────────────────────────────────────

function connectionView(g: McpOauthGrantRow) {
  return {
    id: g.id,
    clientId: g.clientId,
    clientName: g.clientName,
    orgId: `org_${g.orgId.replace(/-/g, "")}`,
    abilities: g.abilities,
    tokenId: g.tokenNumber,
    createdAt: g.createdAt.toISOString(),
    lastUsedAt: g.lastUsedAt?.toISOString() ?? null,
    expiresAt: g.refreshExpiresAt.toISOString(),
  };
}

export async function handleMcpOauthSession(request: Request, env: Env, requestId: string, deps?: McpOauthDeps): Promise<Response> {
  const url = new URL(request.url);
  const m = url.pathname.match(MCP_OAUTH_SESSION_RE);
  if (!m) return errorResponse("not_found", "Not found", 404, requestId);
  const [, resource, segment] = m;
  if (!deps?.withStores && !env.PLATFORM_DB) return errorResponse("internal_error", "Service unavailable", 503, requestId);
  const subjectId = request.headers.get("x-actor-subject-id");
  if (!subjectId || request.headers.get("x-actor-subject-type") !== "user") return errorResponse("unauthorized", "Unauthorized", 401, requestId);
  const userUuid = parseSubjectUuid(subjectId);
  if (!userUuid) return errorResponse("unauthorized", "Unauthorized", 401, requestId);
  const now = (deps?.now ?? (() => new Date()))();
  const withStores = storesRunner(env, deps);
  const method = request.method;

  try {
    if (resource === "clients") {
      if (method !== "GET" || !segment) return errorResponse("unsupported", "Method not allowed", 405, requestId);
      const client = await resolveClient(decodeURIComponent(segment), env, now, deps);
      if (!client) return errorResponse("not_found", "This application is not registered.", 404, requestId);
      const redirectUri = url.searchParams.get("redirect_uri");
      return successResponse(
        {
          clientId: client.clientId,
          clientName: client.clientName,
          redirectUriValid: redirectUri !== null && allowedRedirect(client.redirectUris, redirectUri),
          // A metadata document's client is vouched for by the host that serves it.
          verifiedHost: client.metadataDocument ? new URL(client.clientId).hostname : null,
        },
        requestId,
      );
    }

    if (resource === "authorize") {
      if (method !== "POST" || segment) return errorResponse("unsupported", "Method not allowed", 405, requestId);
      const body = await readBody(request);
      const clientId = str(body.clientId);
      const redirectUri = str(body.redirectUri);
      const orgUuid = typeof body.orgId === "string" ? parseOrgPublicId(body.orgId) : null;
      if (!clientId || !redirectUri) return errorResponse("validation_failed", "The application and its redirect URI are required.", 422, requestId);
      if (body.codeChallengeMethod !== "S256" || !isCodeChallenge(body.codeChallenge)) {
        return errorResponse("validation_failed", "The application must use PKCE with S256.", 422, requestId);
      }
      if (!orgUuid) return errorResponse("validation_failed", "Choose a team.", 422, requestId);
      const client = await resolveClient(clientId, env, now, deps);
      if (!client || !allowedRedirect(client.redirectUris, redirectUri)) {
        return errorResponse("validation_failed", "This application or its redirect URI is not registered.", 422, requestId);
      }
      const role = await roleResolver(env, deps)(subjectId, orgUuid, requestId);
      if (!role) return errorResponse("not_found", "Not found", 404, requestId);
      // The abilities, as the API Tokens page validates a new token's permissions for this role.
      const v = validateTokenForm({ description: connectionTokenName(client.clientName), expiresInDays: null, permissions: body.abilities, scopeMode: "team" }, role);
      if (!v.ok) return errorResponse("validation_failed", v.message, 422, requestId);
      const code = `${CODE_PREFIX}${randomHex(32, deps?.random)}`;
      await withStores(async ({ oauth }) =>
        oauth.createCode({
          codeHash: await sha256Hex(code),
          clientId: client.clientId,
          clientName: client.clientName,
          redirectUri,
          codeChallenge: body.codeChallenge as string,
          userId: userUuid,
          orgId: orgUuid,
          abilities: v.abilities,
          expiresAt: new Date(now.getTime() + CODE_TTL_MS),
        }),
      );
      return successResponse({ code }, requestId, 201);
    }

    // connections
    if (method === "GET" && !segment) {
      const grants = await withStores(({ oauth }) => oauth.listGrants(userUuid, now));
      return successResponse({ connections: grants.map(connectionView) }, requestId);
    }
    if (method === "DELETE" && segment) {
      if (!/^[0-9a-f-]{36}$/i.test(segment)) return errorResponse("not_found", "Not found", 404, requestId);
      const revoked = await withStores(({ oauth }) => oauth.revokeGrant(segment, userUuid, now));
      if (!revoked) return errorResponse("not_found", "Not found", 404, requestId);
      return successResponse({ revoked: true, id: revoked.id }, requestId);
    }
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}
