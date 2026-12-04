// POST /ingress/github/webhook — the verify-and-persist half of the inbound
// pipeline (design §5/§6, R2). Budget: verify + insert + ack; everything
// else is the cron drain's job.
//
// Rules on this bearer-less surface:
//   - raw body first: the HMAC is over raw bytes, verified before any parse
//   - constant-time compare (inside the provider adapter)
//   - body-size cap; immediate 401 on signature failure with no detail and
//     no tenant attribution cost
//   - the inbox row keyed by X-GitHub-Delivery is the idempotency ledger:
//     redeliveries are acknowledged no-ops

import type { Env } from "../env.js";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { createIntegrationsRepository, type IntegrationsRepository } from "@saas/db/integrations";
import { asUuid } from "@saas/db/ids";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { errorResponse, successResponse } from "../http.js";
import { generateUuid } from "../ids.js";
import { getConfiguredProvider } from "../providers/registry.js";
import type { FetchLike } from "../github-app.js";
import { INLINE_LEASE_MS, processLifecycleDeliveryInline } from "../drain.js";
import { LIFECYCLE_EVENT_TYPES } from "../normalize.js";
import { RELAY_FIRST_LEASE_MS } from "./relays.js";

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB — push payloads are chunky
const DELIVERY_KEY_RE = /^[\w-]{1,128}$/;
const EVENT_TYPE_RE = /^[a-z_]{1,64}$/;

export interface IngestDeps {
  executor?: SqlExecutor;
  fetchImpl?: FetchLike;
  now?: () => Date;
}

/**
 * DP-247: the events deploy-core-worker's GitHub receiver acts on (sources/github-webhook.ts): a push deploys, a pull
 * request opens, updates or cleans up a preview, a workflow_job asks for a runner.
 */
export const RELAYED_EVENTS = new Set(["push", "pull_request", "workflow_job"]);

/** The headers the route rides back to api-edge in (api-edge strips them before GitHub sees the answer). */
export const RELAY_HEADERS = {
  org: "x-freeploy-relay-org",
  connection: "x-freeploy-relay-connection",
  installation: "x-freeploy-relay-installation",
  /** DP-271: the inbox row the relay's outcome is reported against (POST /v1/internal/github/relays/{id}/outcome). */
  delivery: "x-freeploy-relay-delivery",
} as const;

export interface DeliveryRoute {
  orgId: string;
  connectionId: string;
  installationId: number;
}

/**
 * installation.id → the installation row → its connection → the owning org. Only an ACTIVE connection of an installation
 * that is bound (not orphaned) and not suspended routes; anything else stays in the inbox only.
 */
export async function routeDelivery(repo: IntegrationsRepository, payload: Record<string, unknown>): Promise<DeliveryRoute | null> {
  const installation = payload.installation as { id?: unknown } | null | undefined;
  const installationId = installation && typeof installation.id === "number" && Number.isInteger(installation.id) ? installation.id : null;
  if (installationId === null || installationId <= 0) return null;
  try {
    const row = await repo.getGithubInstallationByInstallationId(installationId);
    if (!row.ok || !row.value.connectionId || row.value.suspendedAt) return null;
    const connection = await repo.getConnectionById(asUuid(row.value.connectionId));
    if (!connection.ok || connection.value.status !== "active" || connection.value.provider !== "github") return null;
    return { orgId: connection.value.orgId, connectionId: connection.value.id, installationId };
  } catch {
    return null;
  }
}

export async function handleGithubWebhookIngest(
  request: Request,
  env: Env,
  requestId: string,
  deps?: IngestDeps,
): Promise<Response> {
  if (!env.PLATFORM_DB) {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
  // No webhook secret for this environment yet (D1) → nothing can verify.
  const configured = getConfiguredProvider(env, "github", deps?.fetchImpl);
  if (!configured) {
    return errorResponse("internal_error", "Ingress not configured", 503, requestId);
  }

  const deliveryKey = request.headers.get("x-github-delivery");
  const eventType = request.headers.get("x-github-event");
  if (!deliveryKey || !DELIVERY_KEY_RE.test(deliveryKey)) {
    return errorResponse("bad_request", "Missing delivery id", 400, requestId);
  }
  if (!eventType || !EVENT_TYPE_RE.test(eventType)) {
    return errorResponse("bad_request", "Missing event type", 400, requestId);
  }

  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (declaredLength > MAX_BODY_BYTES) {
    return errorResponse("bad_request", "Payload too large", 413, requestId);
  }

  let rawBody: ArrayBuffer;
  try {
    rawBody = await request.arrayBuffer();
  } catch {
    return errorResponse("bad_request", "Unreadable body", 400, requestId);
  }
  if (rawBody.byteLength === 0 || rawBody.byteLength > MAX_BODY_BYTES) {
    return errorResponse("bad_request", "Payload too large", 413, requestId);
  }

  // Verify BEFORE parse, immediate 401 without detail on failure.
  const signatureOk = await configured.provider.verifyInboundSignature(
    rawBody,
    request.headers.get("x-hub-signature-256"),
  );
  if (!signatureOk) {
    return errorResponse("unauthenticated", "Unauthorized", 401, requestId);
  }

  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBody));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return errorResponse("bad_request", "Invalid payload", 400, requestId);
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return errorResponse("bad_request", "Invalid payload", 400, requestId);
  }

  const action = typeof payload.action === "string" ? payload.action : null;

  const executor = deps?.executor ?? createSqlExecutor(env.PLATFORM_DB);
  const owned = !deps?.executor;
  const now = deps?.now ?? (() => new Date());
  // DP-270: installation lifecycle is processed here, inline (see processLifecycleDeliveryInline).
  const lifecycle = LIFECYCLE_EVENT_TYPES.has(eventType);
  try {
    const repo = createIntegrationsRepository(executor);
    const inserted = await repo.insertInboundDelivery({
      id: generateUuid(),
      provider: "github",
      deliveryKey,
      eventType,
      action,
      payload,
      signatureOk: true,
      // Leased to this request, so a cron drain running meanwhile does not process it twice.
      ...(lifecycle ? { nextAttemptAt: new Date(now().getTime() + INLINE_LEASE_MS) } : {}),
    });
    if (!inserted.ok) {
      // Durable-inbox write failed: surface 500 so GitHub redelivers.
      return errorResponse("internal_error", "Service unavailable", 500, requestId);
    }
    if (lifecycle) {
      // A first receipt is ours (leased above). A redelivery (GitHub's Redeliver) of a row that is still pending —
      // an inline pass that failed, with no drain on this environment — is taken when it is due.
      let pending = inserted.value.created ? inserted.value.delivery : null;
      if (!pending) {
        const claimed = await repo.claimInboundDelivery(asUuid(inserted.value.delivery.id), new Date(now().getTime() + INLINE_LEASE_MS));
        pending = claimed.ok ? claimed.value : null;
      }
      if (pending) await processLifecycleDeliveryInline(executor, pending, now);
    }
    const response = successResponse(
      { received: true, duplicate: !inserted.value.created },
      requestId,
      inserted.value.created ? 202 : 200,
    );
    // DP-247: a first receipt of an event deploy-core acts on is routed —
    // installation → its connection → the owning org — and the route rides
    // back to api-edge in headers, which relays the delivery to
    // deploy-core-worker and strips them. A redelivery (duplicate) is never
    // relayed twice.
    if (inserted.value.created && RELAYED_EVENTS.has(eventType)) {
      const route = await routeDelivery(repo, payload);
      if (route) {
        response.headers.set(RELAY_HEADERS.org, route.orgId);
        response.headers.set(RELAY_HEADERS.connection, route.connectionId);
        response.headers.set(RELAY_HEADERS.installation, String(route.installationId));
        // DP-271: the relay is durable — a pending relay on the row, leased to api-edge's first attempt; a failed or
        // unreported attempt is retried from deploy-core-worker's cron. Best effort: without it the relay still runs.
        try {
          const pending = await repo.markRelayPending(
            asUuid(inserted.value.delivery.id),
            { orgId: asUuid(route.orgId), connectionId: asUuid(route.connectionId), installationId: route.installationId },
            new Date(now().getTime() + RELAY_FIRST_LEASE_MS),
          );
          if (pending.ok) response.headers.set(RELAY_HEADERS.delivery, inserted.value.delivery.id);
        } catch {
          // Not durable, still relayed.
        }
      }
    }
    return response;
  } catch {
    return errorResponse("internal_error", "Service unavailable", 500, requestId);
  } finally {
    if (owned && "dispose" in executor && typeof (executor as { dispose?: unknown }).dispose === "function") {
      await (executor as unknown as { dispose: () => Promise<void> }).dispose();
    }
  }
}
