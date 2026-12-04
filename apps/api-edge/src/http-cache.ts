// DP-262: validators on the console's JSON reads. A successful GET of /v1/… with a JSON body (at most 1 MiB) gets a
// weak ETag of its bytes and `Cache-Control: private, no-cache` (the browser may keep it, never a shared cache, and
// must ask again every time); a request whose If-None-Match names that ETag gets 304 with no body. The answer is
// computed for the caller as before — the 304 only spares sending it again — so a validator can never show one
// user another's data: the ETag is of the bytes this caller would get now. Coolify's /api/v1 is left as Coolify
// answers it; a response that already says how to cache, sets a cookie or streams is left alone.
const MAX_BODY_BYTES = 1024 * 1024;

export async function withJsonValidators(request: Request, response: Response, pathname: string): Promise<Response> {
  if (request.method !== "GET" || response.status !== 200 || !pathname.startsWith("/v1/")) return response;
  const type = response.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(type)) return response;
  if (response.headers.has("cache-control") || response.headers.has("etag") || response.headers.has("set-cookie")) return response;
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) return response;

  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_BODY_BYTES) return new Response(body, response);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  let hex = "";
  for (const b of digest.subarray(0, 16)) hex += b.toString(16).padStart(2, "0");
  const etag = `W/"${hex}"`;

  const headers = new Headers(response.headers);
  headers.set("etag", etag);
  headers.set("cache-control", "private, no-cache");
  headers.set("vary", appendVary(headers.get("vary"), "Authorization"));
  if (ifNoneMatch(request.headers.get("if-none-match"), etag)) {
    headers.delete("content-length");
    headers.delete("content-type");
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

/** If-None-Match by weak comparison (RFC 9110 13.1.2): `*` or any listed tag with the same opaque value. */
function ifNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const opaque = etag.replace(/^W\//, "");
  return header.split(",").some((t) => t.trim().replace(/^W\//, "") === opaque);
}

/** A Vary value with `name` in it once (case-insensitively). */
export function appendVary(existing: string | null, name: string): string {
  const parts = (existing ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.some((p) => p === "*" || p.toLowerCase() === name.toLowerCase())) return parts.join(", ");
  return [...parts, name].join(", ");
}
