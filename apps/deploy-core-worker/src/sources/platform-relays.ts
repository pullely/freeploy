// The Freeploy GitHub App's relays, retried (freeploy-coolify-parity DP6, DP-271) — Freeploy's own.
//
// A push, pull_request or workflow_job that integrations-worker's ingress routes to an org is relayed by api-edge to
// POST /v1/internal/webhooks/platform/github (DP-247). GitHub already has integrations-worker's 202 then and never
// redelivers on its own, so integrations-worker keeps each relay's outcome on its inbox row
// (990_integrations_platform_relays): api-edge reports the first attempt, and a relay deploy-core failed (an answer of
// 500 or more, or a binding that threw) or never answered is due again with backoff (1, 2, 4, 8, 16 minutes; six
// attempts, then "failed" for the operator).
//
// integrations-worker binds nothing of deploy-core-worker (a binding back would close a loop the config test forbids),
// so the retry is pulled from here: on deploy-core's own cron (stage and prod, every two minutes — no new trigger),
// the due relays are claimed over the INTEGRATIONS_WORKER binding (leased for five minutes), each runs through the same
// handler api-edge's relay reaches, and its outcome goes back. The handler claims the delivery id in the transaction
// that acts on it (deploy.platform_github_deliveries, 991), so a retry of a delivery that was acted on does nothing.
//
// No payload, token or secret is logged; a failure is recorded as its HTTP status or "binding_error".
import type { Env } from "../env.js";
import type { IntegrationsFetcher } from "./platform-github.js";

const INTERNAL_RELAYS = "https://integrations.internal/v1/internal/github/relays";
const HEADERS = { "content-type": "application/json", "x-internal-caller": "deploy-core-worker" } as const;

/** How many due relays one tick claims: each carries its delivery's payload (up to 5 MiB). */
export const RELAY_CLAIM_LIMIT = 5;

/** A due relay, as integrations-worker hands it out. */
export interface ClaimedRelay {
  /** The inbox row's UUID. */
  id: string;
  deliveryKey: string;
  eventType: string;
  orgId: string;
  connectionId: string;
  installationId: number;
  attempts: number;
  payload: Record<string, unknown>;
}

/** What one attempt came to. ok = deploy-core answered below 500. */
export interface RelayOutcome {
  ok: boolean;
  status: number;
  error?: string;
}

/** A relay whose attempts are spent: no payload, ids and the last failure only. */
export interface FailedRelay {
  id: string;
  publicId: string;
  deliveryKey: string;
  eventType: string;
  action: string | null;
  orgId: string | null;
  connectionId: string | null;
  installationId: number | null;
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  receivedAt: string;
}

async function call<T>(fetcher: IntegrationsFetcher, url: string, init: RequestInit): Promise<T | null> {
  try {
    const res = await fetcher.fetch(url, init);
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: T };
    return body.data ?? null;
  } catch {
    return null;
  }
}

/** The due relays, leased to this tick; [] when integrations-worker is unreachable. */
export async function claimPlatformRelays(fetcher: IntegrationsFetcher, limit = RELAY_CLAIM_LIMIT): Promise<ClaimedRelay[]> {
  const data = await call<{ relays?: ClaimedRelay[] }>(fetcher, `${INTERNAL_RELAYS}/claim`, { method: "POST", headers: HEADERS, body: JSON.stringify({ limit }) });
  return Array.isArray(data?.relays) ? data.relays : [];
}

/** Records one attempt's outcome on the relay; false when it could not be recorded (the lease lapses, it is retried). */
export async function reportPlatformRelay(fetcher: IntegrationsFetcher, id: string, outcome: RelayOutcome): Promise<boolean> {
  const data = await call<unknown>(fetcher, `${INTERNAL_RELAYS}/${encodeURIComponent(id)}/outcome`, { method: "POST", headers: HEADERS, body: JSON.stringify(outcome) });
  return data !== null;
}

/** The relays whose attempts are spent, newest first (the operator's list); null when unreachable. */
export async function listFailedPlatformRelays(fetcher: IntegrationsFetcher, limit = 50): Promise<FailedRelay[] | null> {
  const data = await call<{ relays?: FailedRelay[] }>(fetcher, `${INTERNAL_RELAYS}?status=failed&limit=${limit}`, { method: "GET", headers: { "x-internal-caller": "deploy-core-worker" } });
  return data && Array.isArray(data.relays) ? data.relays : null;
}

/** Queues a failed relay again, with a fresh budget of attempts; false when it is not a failed relay. */
export async function retryPlatformRelay(fetcher: IntegrationsFetcher, id: string): Promise<boolean> {
  const data = await call<unknown>(fetcher, `${INTERNAL_RELAYS}/${encodeURIComponent(id)}/retry`, { method: "POST", headers: HEADERS, body: "{}" });
  return data !== null;
}

/** The request api-edge's relay sends, rebuilt from the inbox row (the route is the authentication; no signature). */
export function relayRequest(relay: ClaimedRelay): Request {
  const headers = new Headers({
    "content-type": "application/json",
    "x-internal-caller": "deploy-core-worker",
    "x-freeploy-relay-org": relay.orgId,
    "x-freeploy-relay-connection": relay.connectionId,
    "x-freeploy-relay-installation": String(relay.installationId),
    "x-github-event": relay.eventType,
    "x-github-delivery": relay.deliveryKey,
  });
  return new Request("https://deploy-core.internal/v1/internal/webhooks/platform/github", { method: "POST", headers, body: JSON.stringify(relay.payload) });
}

export interface RelayRetryDeps {
  fetcher: IntegrationsFetcher | null;
  /** handlePlatformGithubWebhook(), bound to the env. */
  handle(request: Request, requestId: string): Promise<Response>;
}

export interface RelayRetrySummary {
  claimed: number;
  relayed: number;
  failed: number;
}

/** One pass: claim the due relays, run each, report each outcome. */
export async function retryPlatformRelays(deps: RelayRetryDeps, limit = RELAY_CLAIM_LIMIT): Promise<RelayRetrySummary | null> {
  if (!deps.fetcher) return null;
  const relays = await claimPlatformRelays(deps.fetcher, limit);
  const out: RelayRetrySummary = { claimed: relays.length, relayed: 0, failed: 0 };
  for (const relay of relays) {
    let outcome: RelayOutcome;
    try {
      const res = await deps.handle(relayRequest(relay), `relay_${relay.id}`);
      void res.body?.cancel().catch(() => undefined);
      outcome = res.status < 500 ? { ok: true, status: res.status } : { ok: false, status: res.status, error: `http_${res.status}` };
    } catch {
      outcome = { ok: false, status: 0, error: "handler_error" };
    }
    if (outcome.ok) out.relayed++;
    else out.failed++;
    await reportPlatformRelay(deps.fetcher, relay.id, outcome);
  }
  return out;
}

/** deploy-core's cron: the due relays of the Freeploy GitHub App, retried. */
export async function runPlatformRelayRetryCron(env: Env, handle: RelayRetryDeps["handle"]): Promise<RelayRetrySummary | null> {
  if (!env.PLATFORM_DB || !env.INTEGRATIONS_WORKER) return null;
  return retryPlatformRelays({ fetcher: env.INTEGRATIONS_WORKER, handle });
}
