// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Concerns/CallsRestApi.php (Apache-2.0), modified.
//
// Runs a fixed Coolify REST API route inside the current MCP request. The route runs with its own middleware (the
// /mcp request's token, api.token.team, ApiAllowed's IP check, api.sensitive, api.ability) and its worker's own
// validation and policies, so an MCP tool that changes something has exactly the REST API's checks. api-edge's
// handleApiV1Bridge() is that pipeline; the sub-request never leaves the isolate except to the worker that answers.
import { removeNeverReturnedKeys, scrubSensitive } from "@saas/contracts/coolify-mcp";
import { handleApiV1Bridge, type ApiV1Deps, type ResolvedOk } from "../api-v1/index.js";
import type { Env } from "../env.js";

/** CallsRestApi::$blockedRestPaths: route prefixes MCP must never reach, even by mistake. */
export const BLOCKED_REST_PATHS: readonly string[] = [
  "api/v1/enable",
  "api/v1/disable",
  "api/v1/mcp/",
  "api/v1/feedback",
  "api/v1/sentinel/",
  "api/v1/settings/",
  "api/v1/teams",
];

/** CallsRestApi::MAX_BODY_BYTES */
export const MAX_BODY_BYTES = 1_048_576;

/** InvalidArgumentException: the tool answers its message as an error. */
export class RestBridgeError extends Error {}

export interface RestBridgeRequest {
  /** The /mcp request: its address and user agent are the sub-request's ($original->server->all()). */
  request: Request;
  env: Env;
  requestId: string;
  token: ResolvedOk;
  deps?: ApiV1Deps | undefined;
}

export interface RestResult {
  status: number;
  body: unknown;
}

/** CallsRestApi::isSafePathSegment() */
export function isSafePathSegment(value: unknown): boolean {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0;
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/.test(value) && !value.includes("..");
}

/** rawurlencode() */
const rawUrlEncode = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** http_build_query(): PHP's encoding of nested arrays (a[b]=c, a[0]=x), booleans as 1/0, nulls left out. */
export function httpBuildQuery(data: Record<string, unknown>): string {
  const parts: string[] = [];
  const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, "+").replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const add = (key: string, value: unknown): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) value.forEach((v, i) => add(`${key}[${i}]`, v));
    else if (typeof value === "object") for (const [k, v] of Object.entries(value as Record<string, unknown>)) add(`${key}[${k}]`, v);
    else parts.push(`${enc(key)}=${enc(typeof value === "boolean" ? (value ? "1" : "0") : String(value))}`);
  };
  for (const [k, v] of Object.entries(data)) add(k, v);
  return parts.join("&");
}

/** CallsRestApi::callRestApi() */
export async function callRestApi(ctx: RestBridgeRequest, method: string, path: string, pathParams: Record<string, unknown> = {}, body: Record<string, unknown> = {}): Promise<RestResult> {
  const resolvedPath = path.replace(/\{(\w+)\}/g, (_m, name: string) => {
    const value = pathParams[name];
    if (!isSafePathSegment(value)) throw new RestBridgeError(`${name} is missing or has invalid characters.`);
    return rawUrlEncode(String(value));
  });
  let uri = `/api/v1/${resolvedPath.replace(/^\/+/, "")}`;
  for (const blocked of BLOCKED_REST_PATHS) {
    if (uri.replace(/^\/+/, "").startsWith(blocked)) throw new RestBridgeError("This API route is not available through MCP.");
  }
  // json_encode((object) $body)
  const json = JSON.stringify(Object.keys(body).length === 0 ? {} : body);
  if (new TextEncoder().encode(json).length > MAX_BODY_BYTES) throw new RestBridgeError("Request data is too large.");

  // REST controllers read GET filters and DELETE flags (?force=...) from the query string.
  const usesQueryString = method === "GET" || method === "DELETE";
  if (usesQueryString && Object.keys(body).length > 0) uri += `?${httpBuildQuery(body)}`;

  const original = new URL(ctx.request.url);
  const headers = new Headers({ accept: "application/json", "content-type": "application/json" });
  for (const name of ["cf-connecting-ip", "user-agent", "authorization"]) {
    const v = ctx.request.headers.get(name);
    if (v !== null) headers.set(name, v);
  }
  const sub = new Request(`${original.origin}${uri}`, { method, headers, ...(usesQueryString ? {} : { body: json }) });

  let response: Response;
  try {
    response = await handleApiV1Bridge(sub, ctx.env, ctx.requestId, ctx.token, ctx.deps);
  } catch (e) {
    console.error(JSON.stringify({ msg: "mcp rest bridge failed", error: e instanceof Error ? e.message : String(e) }));
    return { status: 500, body: { message: "Something went wrong while processing the request." } };
  }

  const text = await response.text();
  let decoded: unknown = undefined;
  try {
    decoded = JSON.parse(text);
  } catch {
    decoded = undefined;
  }
  // json_decode(…, true): only an object or a list is an array.
  if (typeof decoded === "object" && decoded !== null) {
    decoded = removeNeverReturnedKeys(decoded);
    // Some REST write answers include credentials (database URLs) for write-only tokens. REST management actions use the
    // record id for follow-up updates and deletes: foreign ids and credentials stay filtered, the record id stays.
    if (!ctx.token.canReadSensitive) decoded = scrubSensitive(decoded, ["id"]);
    return { status: response.status, body: decoded };
  }
  return { status: response.status, body: { message: text } };
}
