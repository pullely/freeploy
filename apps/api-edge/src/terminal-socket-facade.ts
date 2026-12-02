// The terminal's WebSocket (freeploy-coolify-parity DP-192): Coolify's terminal server listens on /terminal/ws next
// to Coolify, and the browser opens it with its Laravel session cookie. Here the browser opens
//
//   GET /v1/organizations/{org}/deploy/terminal/ws?server={uuid}&token={64}   (Upgrade: websocket)
//
// with no session: a browser cannot put an Authorization header on a WebSocket, so the one-time token the console got
// from the (authenticated) Terminal page is the authentication, and deploy-core-worker redeems it. The edge checks that
// the page that opens it is the console's (the Origin, as CORS does for every other call: a WebSocket is not subject to
// CORS), and passes the upgrade through — the answer is the 101 with the socket, returned as it is (no CORS headers,
// no timing wrapper, which would drop the socket).
import type { Env } from "./env";
import { errorResponse } from "./http";
import { isAllowedOrigin } from "./cors";

const TERMINAL_WS_RE = /^\/v1\/organizations\/[^/]+\/deploy\/terminal\/ws\/?$/;

/** What the upgrade needs downstream; nothing else of the browser's request goes on. */
const FORWARDED_HEADERS = ["upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions"];

export function isTerminalSocketRoute(pathname: string): boolean {
  return TERMINAL_WS_RE.test(pathname);
}

export async function handleTerminalSocketRoute(request: Request, env: Env, requestId: string, pathname: string): Promise<Response> {
  if (request.method !== "GET") return errorResponse("method_not_allowed", "Method not allowed", 405, requestId);
  if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") return errorResponse("upgrade_required", "Expected a WebSocket upgrade", 426, requestId);
  if (!isAllowedOrigin(request.headers.get("origin"), env)) return errorResponse("forbidden", "Origin not allowed", 403, requestId);
  if (!env.DEPLOY_CORE_WORKER) return errorResponse("service_unavailable", "Deploy service unavailable", 503, requestId);
  const headers = new Headers();
  headers.set("x-request-id", requestId);
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const url = new URL(request.url);
  const target = new URL(pathname + url.search, "https://deploy-core.internal");
  try {
    return await env.DEPLOY_CORE_WORKER.fetch(target.toString(), { method: "GET", headers });
  } catch {
    return errorResponse("service_unavailable", "Deploy service unavailable", 503, requestId);
  }
}
