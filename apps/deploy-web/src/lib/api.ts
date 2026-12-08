// The console talks to api-edge. On workers.dev the edge is the same host with
// "deploy-web" replaced by "api-edge"; on a custom domain it is api.<domain>
// for app.<domain> and api-stage.<domain> for stage.<domain> (the hostnames
// infra/terraform/cloudflare-domain attaches: app/api.freeploy.io and
// stage/api-stage.freeploy.io).
const SESSION_KEY = "freeploy.session";

export function edgeBase(host = window.location.host): string {
  if (host.includes("deploy-web")) return `https://${host.replace("deploy-web", "api-edge")}`;
  if (host.startsWith("app.")) return `https://api.${host.slice(4)}`;
  if (host.startsWith("stage.")) return `https://api-stage.${host.slice(6)}`;
  if (host.startsWith("localhost") || host.startsWith("127.0.0.1")) return "http://127.0.0.1:8787";
  return `https://api.${host}`;
}

/**
 * freeploy-mcp-oauth MO3: freeploy.io cannot read the console's session, so the console leaves it a hint, a cookie
 * on the parent domain that says only "signed in" (no token): its links then read Dashboard instead of Sign in. Only
 * the app.<domain> console sets it (not stage, not workers.dev); null elsewhere.
 */
export function signedInHintCookie(host: string, signedIn: boolean): string | null {
  if (!host.startsWith("app.") || host.includes(":")) return null;
  const domain = host.slice(4);
  if (!domain.includes(".")) return null;
  return signedIn ? `fp_signed_in=1; Domain=${domain}; Path=/; Max-Age=2592000; Secure; SameSite=Lax` : `fp_signed_in=; Domain=${domain}; Path=/; Max-Age=0; Secure; SameSite=Lax`;
}

export function hintSignedIn(signedIn: boolean): void {
  try {
    const cookie = signedInHintCookie(window.location.host, signedIn);
    if (cookie) document.cookie = cookie;
  } catch {
    /* no document (tests) or cookies blocked */
  }
}

export function sessionToken(): string | null {
  try {
    return localStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
}

export function storeSession(token: string): void {
  try {
    localStorage.setItem(SESSION_KEY, token);
  } catch {
    /* storage blocked: the session lasts this page only */
  }
  hintSignedIn(true);
}

export function clearSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    /* storage blocked */
  }
  hintSignedIn(false);
}

function authHeaders(): Record<string, string> {
  const token = sessionToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}

type GetAnswer = { status: number; data: unknown };
let getThrough: ((path: string, load: () => Promise<GetAnswer>) => Promise<GetAnswer>) | null = null;

/** DP-255: the console's request cache (lib/page-data.ts) sees every GET a page makes through getJson. */
export function routeGets(through: (path: string, load: () => Promise<GetAnswer>) => Promise<GetAnswer>): void {
  getThrough = through;
}

/** GET from the edge with the session; null data on 401 (signed out). A page's first load may be answered from the cache. */
export function getJson<T>(path: string): Promise<{ status: number; data: T | null }> {
  if (!getThrough) return fetchJson<T>(path);
  return getThrough(path, () => fetchJson<unknown>(path)) as Promise<{ status: number; data: T | null }>;
}

/** GET from the edge with the session, never from the cache. */
export async function fetchJson<T>(path: string): Promise<{ status: number; data: T | null }> {
  try {
    const res = await fetch(edgeBase() + path, { headers: authHeaders() });
    const json = (await res.json().catch(() => null)) as { data?: T } | null;
    return { status: res.status, data: res.ok ? (json?.data ?? null) : null };
  } catch {
    return { status: 0, data: null };
  }
}

export interface ApiError {
  status: number;
  /** Messages in Laravel's `$errors->all()` order. */
  messages: string[];
  /** The messages per field, when the edge answered a validation error. */
  fields?: Record<string, string[]>;
  /** A toast's second line, when the API gives one (dispatch('error', $message, $description)). */
  description?: string;
  /** The error's other details (DP-118: the uuid of a server stored before a 501). */
  details?: Record<string, unknown>;
}

/** Laravel's ValidationException message: the first error, then "(and N more error[s])". */
export function summarize(messages: string[]): string {
  const [first = "Something went wrong.", ...rest] = messages;
  if (!rest.length) return first;
  return `${first} (and ${rest.length} more ${rest.length === 1 ? "error" : "errors"})`;
}

/** POST JSON to the edge; on failure, the field messages flattened the way Laravel shows them. */
export async function postJson<T>(path: string, body: unknown, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE" = "POST"): Promise<{ ok: true; data: T } | { ok: false; error: ApiError }> {
  let res: Response;
  try {
    // A GET carries no body; it is here for a read whose error message the page shows (DP-69).
    res = await fetch(edgeBase() + path, method === "GET" ? { headers: authHeaders() } : { method, headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify(body) });
  } catch {
    return { ok: false, error: { status: 0, messages: ["Network error. Please try again."] } };
  }
  const json = (await res.json().catch(() => null)) as { data?: T; error?: { message?: string; details?: { fields?: Record<string, string[]>; description?: string } & Record<string, unknown> } } | null;
  if (res.ok && json?.data !== undefined) return { ok: true, data: json.data };
  const fields = json?.error?.details?.fields;
  const messages = fields ? Object.values(fields).flat() : [json?.error?.message ?? "Something went wrong."];
  const description = json?.error?.details?.description;
  const details = json?.error?.details;
  return { ok: false, error: { status: res.status, messages, ...(fields ? { fields } : {}), ...(typeof description === "string" ? { description } : {}), ...(details ? { details } : {}) } };
}

/**
 * DP-195: a download from the edge with the session — Coolify's window.open('/download/…'): a file answered as
 * application/octet-stream is saved under `filename` (the header's, else the given one); a `{ redirect }` answer (an
 * S3 copy's presigned link) is opened; any other answer gives its message.
 */
export async function downloadFromEdge(path: string, filename: string): Promise<{ ok: true } | { ok: false; message: string }> {
  let res: Response;
  try {
    res = await fetch(edgeBase() + path, { headers: authHeaders() });
  } catch {
    return { ok: false, message: "Network error. Please try again." };
  }
  // A database backup comes as application/octet-stream, a volume backup's archive as application/gzip (DP-220).
  if (res.ok && /^application\/(octet-stream|gzip)/.test(res.headers.get("content-type") ?? "")) {
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return { ok: true };
  }
  const json = (await res.json().catch(() => null)) as { data?: { redirect?: string }; error?: { message?: string } } | null;
  if (res.ok && json?.data?.redirect) {
    window.location.href = json.data.redirect;
    return { ok: true };
  }
  return { ok: false, message: json?.error?.message ?? "Failed to download backup." };
}
