// The platform operator's view of the Freeploy GitHub App's failed relays (freeploy-coolify-parity DP6, DP-271).
//
//   GET  /v1/platform/admin/github-relays               the relays whose attempts are spent (platform.admin.read)
//   POST /v1/platform/admin/github-relays/{id}/retry    one queued again, with a fresh budget (platform.settings.update)
//
// The relays are integrations-worker's (990_integrations_platform_relays), read over the INTEGRATIONS_WORKER binding;
// nothing of a delivery's payload is shown — its ids, event, org and connection, its attempts and last failure.
import type { Env } from "../env.js";
import { errorResponse, methodNotAllowed, successResponse } from "../http.js";
import { platformGithubFetcher, type IntegrationsFetcher } from "../sources/platform-github.js";
import { listFailedPlatformRelays, retryPlatformRelay } from "../sources/platform-relays.js";

export const PLATFORM_RELAYS_PAGE = "admin/github-relays";
export const PLATFORM_RELAY_RETRY_RE = /^admin\/github-relays\/([0-9a-f-]{36})\/retry$/i;

export function isPlatformRelaysPage(page: string): boolean {
  return page === PLATFORM_RELAYS_PAGE || PLATFORM_RELAY_RETRY_RE.test(page);
}

/** `allowed(action)` is the platform gate: null when the actor may, else the denial to answer. */
export async function handlePlatformRelays(
  env: Env,
  requestId: string,
  page: string,
  request: Request,
  allowed: (action: string) => Promise<Response | null>,
  fetcher: IntegrationsFetcher | null = platformGithubFetcher() ?? env.INTEGRATIONS_WORKER ?? null,
): Promise<Response> {
  if (page === PLATFORM_RELAYS_PAGE) {
    if (request.method !== "GET") return methodNotAllowed(requestId);
    const denied = await allowed("platform.admin.read");
    if (denied) return denied;
    if (!fetcher) return errorResponse("internal_error", "Service unavailable", 503, requestId);
    const relays = await listFailedPlatformRelays(fetcher);
    if (relays === null) return errorResponse("internal_error", "Service unavailable", 503, requestId);
    return successResponse({ relays }, requestId);
  }
  const id = page.match(PLATFORM_RELAY_RETRY_RE)![1]!;
  if (request.method !== "POST") return methodNotAllowed(requestId);
  const denied = await allowed("platform.settings.update");
  if (denied) return denied;
  if (!fetcher) return errorResponse("internal_error", "Service unavailable", 503, requestId);
  if (!(await retryPlatformRelay(fetcher, id))) return errorResponse("not_found", "Not found", 404, requestId);
  return successResponse({ message: "The relay is queued again." }, requestId);
}
