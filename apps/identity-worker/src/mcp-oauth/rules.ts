// MCP OAuth (freeploy-mcp-oauth): the rules a client, a redirect URI and a PKCE exchange must meet, and the token
// shapes. Modeled on Orun Cloud's MCP OAuth (identity-worker oauth2): public clients only (no secret), PKCE S256 only,
// and redirect URIs limited to the MCP hosts that register dynamically and to loopback.

/** Prefixes: an access token, a refresh token and an authorization code are told apart by their first characters. */
export const ACCESS_TOKEN_PREFIX = "fpmcp_at_";
export const REFRESH_TOKEN_PREFIX = "fpmcp_rt_";
export const CODE_PREFIX = "fpmcp_code_";
export const CLIENT_ID_PREFIX = "dcr_";

export const CODE_TTL_MS = 5 * 60 * 1000;
export const ACCESS_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const CLIENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CLIENT_GC_LIMIT = 25;

/** https redirect hosts of MCP clients that register dynamically (their hosted callbacks). */
export const APPROVED_REDIRECT_HOSTS: ReadonlySet<string> = new Set(["claude.ai", "claude.com", "chatgpt.com", "vscode.dev", "insiders.vscode.dev"]);
/** Desktop editors' private-use schemes (RFC 8252 §7.1). */
export const APPROVED_REDIRECT_SCHEMES: ReadonlySet<string> = new Set(["cursor:", "vscode:", "vscode-insiders:"]);
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_CLIENT_NAME_LENGTH = 100;

export type RedirectCheck = { ok: true } | { ok: false; reason: string };

/** Whether a redirect URI may be registered. */
export function checkRedirectUri(uri: unknown): RedirectCheck {
  if (typeof uri !== "string" || uri === "") return { ok: false, reason: "redirect_uris must be strings" };
  if (uri.length > MAX_REDIRECT_URI_LENGTH) return { ok: false, reason: "redirect_uri is too long" };
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return { ok: false, reason: "redirect_uri is not a URL" };
  }
  if (u.hash !== "" || uri.includes("#")) return { ok: false, reason: "redirect_uri must not have a fragment" };
  if (u.protocol === "https:") {
    return APPROVED_REDIRECT_HOSTS.has(u.hostname) ? { ok: true } : { ok: false, reason: `redirect_uri host ${u.hostname} is not allowed` };
  }
  if (u.protocol === "http:") {
    return LOOPBACK_HOSTS.has(u.hostname) ? { ok: true } : { ok: false, reason: "http redirect_uri must be loopback" };
  }
  return APPROVED_REDIRECT_SCHEMES.has(u.protocol) ? { ok: true } : { ok: false, reason: `redirect_uri scheme ${u.protocol} is not allowed` };
}

/** Exact match, except that a loopback http URI matches on any port (RFC 8252 §7.3). */
export function redirectUriMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    if (a.protocol !== "http:" || b.protocol !== "http:" || !LOOPBACK_HOSTS.has(a.hostname)) return false;
    return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

/** A registered client's redirect URIs that still meet today's rules, and the one requested among them. */
export function allowedRedirect(registered: readonly string[], requested: string): boolean {
  return checkRedirectUri(requested).ok && registered.some((r) => checkRedirectUri(r).ok && redirectUriMatches(r, requested));
}

export interface RegistrationRequest {
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
}

export type RegistrationCheck = { ok: true; value: RegistrationRequest } | { ok: false; error: string; description: string };

/** RFC 7591 §2 for a public client: no secret, PKCE, authorization_code and refresh_token only. */
export function checkRegistration(body: Record<string, unknown>): RegistrationCheck {
  const fail = (description: string, error = "invalid_client_metadata"): RegistrationCheck => ({ ok: false, error, description });
  if ("client_id" in body || "client_secret" in body) return fail("client_id and client_secret are assigned by the server");
  const auth = body.token_endpoint_auth_method;
  if (auth !== undefined && auth !== "none") return fail("token_endpoint_auth_method must be none");
  const name = typeof body.client_name === "string" ? body.client_name.trim() : "";
  if (name === "" || [...name].length > MAX_CLIENT_NAME_LENGTH) return fail(`client_name is required, at most ${MAX_CLIENT_NAME_LENGTH} characters`);
  const grantTypes = body.grant_types === undefined ? ["authorization_code", "refresh_token"] : body.grant_types;
  if (!Array.isArray(grantTypes) || !grantTypes.every((g) => g === "authorization_code" || g === "refresh_token")) {
    return fail("grant_types may only be authorization_code and refresh_token");
  }
  const responseTypes = body.response_types === undefined ? ["code"] : body.response_types;
  if (!Array.isArray(responseTypes) || !responseTypes.every((r) => r === "code")) return fail("response_types may only be code");
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
    return fail(`redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs`, "invalid_redirect_uri");
  }
  for (const uri of uris) {
    const c = checkRedirectUri(uri);
    if (!c.ok) return fail(c.reason, "invalid_redirect_uri");
  }
  return { ok: true, value: { clientName: name, redirectUris: uris as string[], grantTypes: grantTypes as string[], responseTypes: responseTypes as string[] } };
}

const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9\-_]{43}$/;

export const isCodeChallenge = (v: unknown): v is string => typeof v === "string" && CHALLENGE_RE.test(v);
export const isCodeVerifier = (v: unknown): v is string => typeof v === "string" && VERIFIER_RE.test(v);

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)). */
export async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export function randomHex(bytes: number, random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  return Array.from(random(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

// ── Client ID Metadata Documents ──────────────────────────────────────────
// draft-ietf-oauth-client-id-metadata-document (the MCP authorization spec's preferred registration): the client_id
// is an https URL whose document names the client and its redirect URIs. Claude's is
// https://claude.ai/oauth/mcp-oauth-client-metadata. The document is fetched when needed, never stored; its redirect
// URIs still have to meet checkRedirectUri, so a document can only send codes where a registered client could.

export const METADATA_DOCUMENT_MAX_BYTES = 16 * 1024;
export const METADATA_DOCUMENT_TIMEOUT_MS = 5000;
const IP_HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[.*\])$/;

/** Whether a client_id is a metadata document URL (§3): https, a path, no credentials, query, fragment or dot segments. */
export function isMetadataDocumentClientId(clientId: string): boolean {
  if (!clientId.startsWith("https://") || clientId.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(clientId);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash || clientId.includes("#")) return false;
  if (u.pathname === "/" || /\/\.\.?(?:\/|$)/.test(clientId.slice(u.origin.length))) return false;
  if (IP_HOST_RE.test(u.hostname) || u.hostname === "localhost" || !u.hostname.includes(".")) return false;
  return true;
}

export interface ResolvedClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

export type MetadataDocumentCheck = { ok: true; value: ResolvedClient } | { ok: false; reason: string };

/** The document's rules (§4): it names itself, is a public client, and has a redirect URI this server allows. */
export function checkMetadataDocument(clientId: string, doc: unknown): MetadataDocumentCheck {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { ok: false, reason: "the document is not a JSON object" };
  const d = doc as Record<string, unknown>;
  if (d.client_id !== clientId) return { ok: false, reason: "the document's client_id is not its URL" };
  if ("client_secret" in d || "client_secret_expires_at" in d) return { ok: false, reason: "a metadata document must not hold a secret" };
  const auth = d.token_endpoint_auth_method;
  if (auth !== undefined && auth !== "none") return { ok: false, reason: "token_endpoint_auth_method must be none" };
  if (d.grant_types !== undefined && !(Array.isArray(d.grant_types) && d.grant_types.includes("authorization_code"))) return { ok: false, reason: "grant_types must include authorization_code" };
  if (d.response_types !== undefined && !(Array.isArray(d.response_types) && d.response_types.includes("code"))) return { ok: false, reason: "response_types must include code" };
  if (!Array.isArray(d.redirect_uris)) return { ok: false, reason: "redirect_uris is required" };
  const redirectUris = (d.redirect_uris as unknown[]).slice(0, MAX_REDIRECT_URIS).filter((u): u is string => checkRedirectUri(u).ok);
  if (redirectUris.length === 0) return { ok: false, reason: "no redirect_uri is allowed" };
  const named = typeof d.client_name === "string" ? d.client_name.trim() : "";
  const clientName = named !== "" && [...named].length <= MAX_CLIENT_NAME_LENGTH ? named : new URL(clientId).hostname;
  return { ok: true, value: { clientId, clientName, redirectUris } };
}

/** Fetches and checks a metadata document: no redirects, a size and time limit, JSON only. Null when it fails. */
export async function fetchMetadataDocument(clientId: string, fetcher: typeof fetch = fetch): Promise<ResolvedClient | null> {
  if (!isMetadataDocumentClientId(clientId)) return null;
  try {
    const res = await fetcher(clientId, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(METADATA_DOCUMENT_TIMEOUT_MS) });
    if (res.status !== 200) return null;
    const text = await res.text();
    if (new TextEncoder().encode(text).length > METADATA_DOCUMENT_MAX_BYTES) return null;
    const check = checkMetadataDocument(clientId, JSON.parse(text));
    return check.ok ? check.value : null;
  } catch {
    return null;
  }
}
