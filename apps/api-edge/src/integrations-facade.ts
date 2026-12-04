import type { Env } from "./env.js";
import { errorResponse } from "./http.js";
import { replayOrExecute } from "./idempotency.js";
import { enforceRateLimit, mergeRateLimitHeaders } from "./rate-limit.js";
import { resolveActor } from "./resolve-actor.js";

// Authenticated org-scoped integration routes → integrations-worker.
const ORG_INTEGRATIONS_RE = /^\/v1\/organizations\/[^/]+\/integrations(\/.*)?$/;
// Project-scoped repo links (IG3) live in the integrations bounded context.
const PROJECT_REPO_LINKS_RE = /^\/v1\/organizations\/[^/]+\/projects\/[^/]+\/repo-links(\/.*)?$/;

// Public install-callback ingress (design §5): GitHub redirects the installing
// user's BROWSER here after an App install. There is no bearer token — the
// request authenticates via the signed single-use state inside the query
// string, which integrations-worker (owner of the state secret) verifies.
// Allowlist-routed: exactly this one path, GET only, rate-limited.
const GITHUB_SETUP_PATH = "/ingress/github/setup";

// Public inbound webhook ingress (design §5): GitHub POSTs signed deliveries
// here. The edge does NOT verify or parse — it streams the RAW body plus the
// signature headers to integrations-worker, which owns the webhook secret
// and verifies over raw bytes before any parse (same posture as the Polar
// billing webhook). Allowlist-routed; rate-limited per source.
const GITHUB_WEBHOOK_PATH = "/ingress/github/webhook";

// DP-247: the Freeploy GitHub App — ONE webhook URL for every tenant. The
// route integrations-worker found for a delivery (installation → connection →
// org) comes back in these headers; the edge relays the delivery to
// deploy-core-worker with them and never lets them reach GitHub. A caller
// cannot set them: only FORWARDED_WEBHOOK_HEADERS reach integrations-worker.
export const RELAY_HEADERS = {
  org: "x-freeploy-relay-org",
  connection: "x-freeploy-relay-connection",
  installation: "x-freeploy-relay-installation",
  /** DP-271: the inbox row the relay's outcome is reported against. */
  delivery: "x-freeploy-relay-delivery",
} as const;
/** DP-271: where the first attempt's outcome goes (integrations-worker keeps the relay durable and retries it). */
const RELAY_OUTCOME_TARGET = (deliveryId: string) => `https://integrations.internal/v1/internal/github/relays/${encodeURIComponent(deliveryId)}/outcome`;
const RELAY_DELIVERY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLATFORM_WEBHOOK_TARGET = "https://deploy-core.internal/v1/internal/webhooks/platform/github";
/** GitHub's largest delivery (integrations-worker keeps its own, lower cap). */
const PLATFORM_WEBHOOK_MAX_BYTES = 25 * 1024 * 1024;

const FORWARDED_WEBHOOK_HEADERS = [
  "content-type",
  "x-github-delivery",
  "x-github-event",
  "x-hub-signature-256",
];

const FORWARDED_HEADERS = [
  "content-type",
  "x-request-id",
  "traceparent",
  "idempotency-key",
];

export function isIntegrationsRoute(pathname: string): boolean {
  return ORG_INTEGRATIONS_RE.test(pathname) || PROJECT_REPO_LINKS_RE.test(pathname);
}

export function isIntegrationsIngressRoute(pathname: string): boolean {
  return pathname === GITHUB_SETUP_PATH || pathname === GITHUB_WEBHOOK_PATH;
}

export async function handleIntegrationsIngressRoute(
  request: Request,
  env: Env,
  requestId: string,
  pathname: string,
): Promise<Response> {
  if (!env.INTEGRATIONS_WORKER) {
    return errorResponse("internal_error", "Integrations service unavailable", 503, requestId);
  }

  if (pathname === GITHUB_WEBHOOK_PATH) {
    if (request.method !== "POST") {
      return errorResponse("unsupported", "Method not allowed", 405, requestId);
    }
    const rateDecision = await enforceRateLimit(request, requestId, env, "integrations");
    if (rateDecision.kind === "denied") {
      return rateDecision.response;
    }
    const headers = new Headers();
    headers.set("x-request-id", requestId);
    headers.set("x-internal-caller", "api-edge");
    for (const name of FORWARDED_WEBHOOK_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const target = new URL(pathname, "https://integrations.internal");
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > PLATFORM_WEBHOOK_MAX_BYTES) {
      return errorResponse("payload_too_large", "Payload too large", 413, requestId);
    }
    try {
      // The raw bytes, unchanged, so the bytes GitHub signed reach the
      // verifier intact — read once here because a routed delivery is relayed
      // to deploy-core-worker too (DP-247).
      const raw = await request.arrayBuffer();
      const downstream = await env.INTEGRATIONS_WORKER.fetch(target.toString(), {
        method: "POST",
        headers,
        body: raw,
      });
      const route = {
        org: downstream.headers.get(RELAY_HEADERS.org),
        connection: downstream.headers.get(RELAY_HEADERS.connection),
        installation: downstream.headers.get(RELAY_HEADERS.installation),
        delivery: downstream.headers.get(RELAY_HEADERS.delivery),
      };
      const answer = new Headers(downstream.headers);
      for (const name of Object.values(RELAY_HEADERS)) answer.delete(name);

      // DP-247: integrations-worker verified the platform App's signature
      // and routed the delivery by installation id to the owning org's
      // connection; deploy-core-worker's receiver acts on it (deployments,
      // previews, PR cleanup, runners) and its answer goes back to GitHub.
      if (route.org && route.connection && route.installation && env.DEPLOY_CORE_WORKER) {
        const relay = new Headers();
        relay.set("x-request-id", requestId);
        relay.set("x-internal-caller", "api-edge");
        relay.set(RELAY_HEADERS.org, route.org);
        relay.set(RELAY_HEADERS.connection, route.connection);
        relay.set(RELAY_HEADERS.installation, route.installation);
        for (const name of ["content-type", "x-github-event", "x-github-delivery"]) {
          const value = request.headers.get(name);
          if (value) relay.set(name, value);
        }
        // DP-271: the attempt's outcome goes back to integrations-worker, which retries a failed relay (deploy-core's
        // cron pulls it); no answer at all leaves it pending, retried once its lease lapses.
        const deliveryId = route.delivery && RELAY_DELIVERY_RE.test(route.delivery) ? route.delivery : null;
        const report = async (outcome: { ok: boolean; status: number; error?: string }) => {
          if (!deliveryId) return;
          try {
            const res = await env.INTEGRATIONS_WORKER!.fetch(RELAY_OUTCOME_TARGET(deliveryId), {
              method: "POST",
              headers: { "content-type": "application/json", "x-request-id": requestId, "x-internal-caller": "api-edge" },
              body: JSON.stringify(outcome),
            });
            void res.body?.cancel().catch(() => undefined);
          } catch {
            // Unreported: the relay stays pending and is retried after its lease.
          }
        };
        try {
          const handled = await env.DEPLOY_CORE_WORKER.fetch(PLATFORM_WEBHOOK_TARGET, {
            method: "POST",
            headers: relay,
            body: raw,
          });
          if (handled.status < 500) {
            await report({ ok: true, status: handled.status });
            return mergeRateLimitHeaders(
              new Response(handled.body, { status: handled.status, headers: handled.headers }),
              rateDecision.headers,
            );
          }
          void handled.body?.cancel().catch(() => undefined);
          await report({ ok: false, status: handled.status, error: `http_${handled.status}` });
        } catch {
          // The delivery is in integrations-worker's inbox; the ack stands, and the relay is retried.
          await report({ ok: false, status: 0, error: "binding_error" });
        }
      }
      return mergeRateLimitHeaders(
        new Response(downstream.body, {
          status: downstream.status,
          headers: answer,
        }),
        rateDecision.headers,
      );
    } catch {
      return errorResponse("internal_error", "Integrations service unavailable", 503, requestId);
    }
  }

  if (request.method !== "GET") {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  // Per-source rate limit on the bearer-less surface (keyed by IP for
  // anonymous callers). No resolveActor, no tenant lookup at the edge.
  const rateDecision = await enforceRateLimit(request, requestId, env, "integrations");
  if (rateDecision.kind === "denied") {
    return rateDecision.response;
  }

  const headers = new Headers();
  headers.set("x-request-id", requestId);
  headers.set("x-internal-caller", "api-edge");

  const url = new URL(request.url);
  const target = new URL(pathname + url.search, "https://integrations.internal");
  try {
    const downstream = await env.INTEGRATIONS_WORKER.fetch(target.toString(), {
      method: "GET",
      headers,
    });
    return mergeRateLimitHeaders(
      new Response(downstream.body, {
        status: downstream.status,
        headers: downstream.headers,
      }),
      rateDecision.headers,
    );
  } catch {
    return errorResponse("internal_error", "Integrations service unavailable", 503, requestId);
  }
}

export async function handleIntegrationsRoute(
  request: Request,
  env: Env,
  requestId: string,
  pathname: string,
): Promise<Response> {
  const allowedMethods = ["GET", "POST", "PATCH", "DELETE"];
  if (!allowedMethods.includes(request.method)) {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  const rateDecision = await enforceRateLimit(request, requestId, env, "integrations");
  if (rateDecision.kind === "denied") {
    return rateDecision.response;
  }
  const rateHeaders = rateDecision.headers;

  return replayOrExecute(request, requestId, env, "integrations", async () => {
    if (!env.IDENTITY_WORKER) {
      return mergeRateLimitHeaders(
        errorResponse("internal_error", "Authentication service unavailable", 503, requestId),
        rateHeaders,
      );
    }
    if (!env.INTEGRATIONS_WORKER) {
      return mergeRateLimitHeaders(
        errorResponse("internal_error", "Integrations service unavailable", 503, requestId),
        rateHeaders,
      );
    }

    const sessionResult = await resolveActor(request, env, requestId);
    if ("error" in sessionResult) {
      return mergeRateLimitHeaders(sessionResult.error, rateHeaders);
    }

    const headers = new Headers();
    headers.set("x-request-id", requestId);
    headers.set("x-actor-subject-id", sessionResult.subjectId);
    headers.set("x-actor-subject-type", sessionResult.subjectType);
    headers.set("x-actor-email", sessionResult.email);
    for (const name of FORWARDED_HEADERS) {
      if (name === "x-request-id") continue;
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }

    const url = new URL(request.url);
    const target = new URL(pathname + url.search, "https://integrations.internal");

    try {
      const fetchInit: RequestInit = {
        method: request.method,
        headers,
      };
      if (request.method === "POST" || request.method === "PATCH") {
        fetchInit.body = request.body;
      }
      const downstream = await env.INTEGRATIONS_WORKER.fetch(target.toString(), fetchInit);
      return mergeRateLimitHeaders(
        new Response(downstream.body, {
          status: downstream.status,
          headers: downstream.headers,
        }),
        rateHeaders,
      );
    } catch {
      return mergeRateLimitHeaders(
        errorResponse("internal_error", "Integrations service unavailable", 503, requestId),
        rateHeaders,
      );
    }
  });
}
