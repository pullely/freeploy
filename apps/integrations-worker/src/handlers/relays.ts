// The Freeploy GitHub App's relays to deploy-core-worker, durable (DP-271).
//
// A first receipt of a push / pull_request / workflow_job routed to an org's active connection is marked a pending
// relay on its inbox row (990_integrations_platform_relays) and api-edge relays it to deploy-core-worker. Its outcome
// comes back here: from api-edge for the first attempt, from deploy-core-worker's cron for each retry, which pulls the
// due relays over its INTEGRATIONS_WORKER binding (integrations-worker binds nothing of deploy-core-worker). Internal
// only — api-edge never routes /v1/internal/… here, so these answer only a Worker with a binding to this one.
//
//   POST /v1/internal/github/relays/claim            { limit }  → the due relays with their payloads, leased
//   POST /v1/internal/github/relays/{id}/outcome     { ok, status, error? } (api-edge, deploy-core-worker)
//   GET  /v1/internal/github/relays?status=failed    the relays whose attempts are spent (no payload)
//   POST /v1/internal/github/relays/{id}/retry       a failed relay, queued again with a fresh budget

import type { Env } from "../env.js";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { createIntegrationsRepository, type InboundDelivery } from "@saas/db/integrations";
import { asUuid } from "@saas/db/ids";
import { errorResponse, successResponse, validationError } from "../http.js";
import { inboundDeliveryPublicId } from "../ids.js";

export const INTERNAL_RELAYS_PATH = "/v1/internal/github/relays";
export const INTERNAL_RELAYS_CLAIM_PATH = "/v1/internal/github/relays/claim";
export const INTERNAL_RELAY_RE = /^\/v1\/internal\/github\/relays\/([0-9a-f-]{36})\/(outcome|retry)$/i;

/** Attempts in all (api-edge's first, then the retries) before a relay is "failed". */
export const RELAY_MAX_ATTEMPTS = 6;
/** How long api-edge's first attempt holds a new relay before the sweep may take it. */
export const RELAY_FIRST_LEASE_MS = 2 * 60_000;
/** How long a claimed retry is held. */
export const RELAY_CLAIM_LEASE_MS = 5 * 60_000;
const MAX_CLAIM = 10;
const ERROR_RE = /^[a-z0-9_]{1,64}$/;

export interface RelaysDeps {
  executor?: SqlExecutor;
  now?: () => Date;
}

async function withExecutor<T>(env: Env, deps: RelaysDeps | undefined, fn: (executor: SqlExecutor) => Promise<T>): Promise<T> {
  const executor = deps?.executor ?? createSqlExecutor(env.PLATFORM_DB!);
  const owned = !deps?.executor;
  try {
    return await fn(executor);
  } finally {
    if (owned && "dispose" in executor && typeof (executor as { dispose?: unknown }).dispose === "function") {
      await (executor as unknown as { dispose: () => Promise<void> }).dispose();
    }
  }
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A relay's state, without its payload. */
export function relayView(d: InboundDelivery) {
  return {
    id: d.id,
    publicId: inboundDeliveryPublicId(d.id),
    deliveryKey: d.deliveryKey,
    eventType: d.eventType,
    action: d.action,
    orgId: d.relay?.orgId ?? null,
    connectionId: d.relay?.connectionId ?? null,
    installationId: d.relay?.installationId ?? null,
    status: d.relay?.status ?? null,
    attempts: d.relay?.attempts ?? 0,
    nextAttemptAt: d.relay?.nextAttemptAt ? d.relay.nextAttemptAt.toISOString() : null,
    lastStatus: d.relay?.lastStatus ?? null,
    lastError: d.relay?.lastError ?? null,
    relayedAt: d.relay?.relayedAt ? d.relay.relayedAt.toISOString() : null,
    receivedAt: d.receivedAt.toISOString(),
  };
}

export async function handleInternalClaimRelays(request: Request, env: Env, requestId: string, deps?: RelaysDeps): Promise<Response> {
  const body = (await readBody(request)) ?? {};
  const asked = typeof body.limit === "number" && Number.isInteger(body.limit) ? body.limit : 5;
  const limit = Math.max(1, Math.min(MAX_CLAIM, asked));
  const now = deps?.now ?? (() => new Date());
  try {
    return await withExecutor(env, deps, async (executor) => {
      const claimed = await createIntegrationsRepository(executor).claimDueRelays(limit, new Date(now().getTime() + RELAY_CLAIM_LEASE_MS));
      if (!claimed.ok) return errorResponse("internal_error", "Service unavailable", 503, requestId);
      const relays = claimed.value
        .filter((d) => d.relay && d.relay.orgId && d.relay.connectionId && d.relay.installationId)
        .map((d) => ({
          id: d.id,
          deliveryKey: d.deliveryKey,
          eventType: d.eventType,
          orgId: d.relay!.orgId,
          connectionId: d.relay!.connectionId,
          installationId: d.relay!.installationId,
          attempts: d.relay!.attempts,
          payload: d.payload,
        }));
      return successResponse({ relays }, requestId);
    });
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}

export async function handleInternalRelayOutcome(request: Request, env: Env, requestId: string, id: string, deps?: RelaysDeps): Promise<Response> {
  const body = await readBody(request);
  if (!body || typeof body.ok !== "boolean") return validationError(requestId, { ok: ["ok is required"] });
  const status = typeof body.status === "number" && Number.isInteger(body.status) && body.status >= 0 && body.status < 1000 ? body.status : 0;
  // A safe summary only (a code such as http_502 or binding_error), never a body.
  const error = body.ok ? null : typeof body.error === "string" && ERROR_RE.test(body.error) ? body.error : status > 0 ? `http_${status}` : "relay_error";
  try {
    return await withExecutor(env, deps, async (executor) => {
      const recorded = await createIntegrationsRepository(executor).recordRelayOutcome(asUuid(id.toLowerCase()), { ok: body.ok as boolean, status, error }, RELAY_MAX_ATTEMPTS);
      if (!recorded.ok) {
        return recorded.error.kind === "not_found" ? errorResponse("not_found", "Not found", 404, requestId) : errorResponse("internal_error", "Service unavailable", 503, requestId);
      }
      const relay = relayView(recorded.value);
      if (relay.status === "failed") {
        // The operator's signal (ids only, no payload): the relay's attempts are spent.
        console.warn(`[relays] failed after ${relay.attempts} attempts: ${relay.publicId} ${relay.eventType} (last ${relay.lastError ?? relay.lastStatus})`);
      }
      return successResponse({ relay }, requestId);
    });
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}

export async function handleInternalListRelays(request: Request, env: Env, requestId: string, deps?: RelaysDeps): Promise<Response> {
  const url = new URL(request.url);
  if (url.searchParams.get("status") !== "failed") return validationError(requestId, { status: ["Only status=failed is listed"] });
  const asked = Number(url.searchParams.get("limit") ?? "50");
  const limit = Number.isInteger(asked) ? Math.max(1, Math.min(200, asked)) : 50;
  try {
    return await withExecutor(env, deps, async (executor) => {
      const listed = await createIntegrationsRepository(executor).listFailedRelays(limit);
      if (!listed.ok) return errorResponse("internal_error", "Service unavailable", 503, requestId);
      return successResponse({ relays: listed.value.map(relayView) }, requestId);
    });
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}

export async function handleInternalRetryRelay(env: Env, requestId: string, id: string, deps?: RelaysDeps): Promise<Response> {
  try {
    return await withExecutor(env, deps, async (executor) => {
      const queued = await createIntegrationsRepository(executor).requeueRelay(asUuid(id.toLowerCase()));
      if (!queued.ok) {
        return queued.error.kind === "not_found" ? errorResponse("not_found", "Not found", 404, requestId) : errorResponse("internal_error", "Service unavailable", 503, requestId);
      }
      return successResponse({ relay: relayView(queued.value) }, requestId);
    });
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}
