// The Freeploy GitHub App's webhook deliveries (freeploy-coolify-parity DP6, DP-247) — Freeploy's own.
//
//   POST /v1/internal/webhooks/platform/github
//
// The platform App has ONE webhook URL for every tenant: integrations-worker's /ingress/github/webhook. There the
// delivery's signature is checked once, with the platform App's webhook secret, the delivery is kept in the inbox, and a
// new push, pull_request or workflow_job is routed by its installation id to the org's active connection. api-edge then
// relays the same bytes here with the route — x-freeploy-relay-org (the org's UUID), -connection, -installation — and
// returns this answer to GitHub. No signature is checked again: the route is the authentication, and only a Worker with
// a service binding to deploy-core-worker can reach a /v1/internal/… path (api-edge forwards only its own allowlist).
//
// The org's source of that connection (deploy.platform_github_sources) is found inside the org — synced from
// integrations-worker first when the connection is newer than the source — and the delivery goes to
// sources/github-webhook.ts's platformGithubAppWebhook(): the same deployments, previews, pull request cleanup and runner
// demand as a team's own GitHub App (Github::normal()).
import type { Env } from "../env.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { withOrg, asPlatformAdmin, findPlatformGithubSourceByConnection, findGithubAppById, prunePlatformGithubDeliveries } from "@saas/db/deploy";
import { errorResponse } from "../http.js";
import { platformGithubAppWebhook, type Handled, type WebhookDeps } from "../sources/github-webhook.js";
import { listPlatformGithubConnections } from "../sources/platform-github.js";
import { syncPlatformGithubSources } from "../sources/platform-sync.js";
import { sqlPlatformSourceStore } from "./sources.js";
import { sqlWebhookDeps, webhookResponse, WEBHOOK_MAX_BODY_BYTES, GIT_WEBHOOK_MESSAGES } from "./git-webhooks.js";

export const PLATFORM_WEBHOOK_INTERNAL_PATH = "/v1/internal/webhooks/platform/github";

const RELAY = { org: "x-freeploy-relay-org", connection: "x-freeploy-relay-connection", installation: "x-freeploy-relay-installation" } as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PLATFORM_WEBHOOK_MESSAGES = {
  notRouted: "Nothing to do. The delivery was not routed to an organization.",
  noSource: "Nothing to do. No GitHub App found.",
  /** DP-271: a retried relay of a delivery that was acted on. */
  duplicate: "Nothing to do. This delivery was already processed.",
} as const;

const DELIVERY_ID_RE = /^[\w-]{1,128}$/;

/** DP-271: the delivery was acted on before (its claim exists): the retry does nothing. */
class DuplicateDelivery extends Error {}
/** DP-271: an answer of 500 or more rolls the delivery's transaction back — its claim with it — so it is retried. */
class FailedAnswer extends Error {
  constructor(readonly handled: Handled) {
    super("failed answer");
  }
}

/**
 * DP-271: the delivery acted on at most once. Its id is claimed in the transaction that acts on it (the org's
 * deployments, previews, runner demand), so a relay retried after its first attempt succeeded — the answer lost, or
 * integrations-worker never told — finds the claim and does nothing, and an attempt that failed left no claim behind.
 */
export function oncePerDelivery(webhook: WebhookDeps, deliveryId: string | null, event: string): WebhookDeps {
  if (!deliveryId) return webhook;
  return {
    ...webhook,
    inOrg: (orgId, fn) =>
      webhook.inOrg(orgId, async (ctx) => {
        if (ctx.claimDelivery && !(await ctx.claimDelivery(deliveryId, event))) throw new DuplicateDelivery();
        const result = await fn(ctx);
        const answer = (result as Partial<Handled> | null)?.answer;
        if (answer && answer.status >= 500) throw new FailedAnswer(result as Handled);
        if (answer && ctx.recordDeliveryAnswer) await ctx.recordDeliveryAnswer(deliveryId, answer.status);
        return result;
      }),
  };
}

export interface PlatformWebhookDeps {
  webhook: WebhookDeps;
  /** The org's source row of the connection, if the installation is still the connection's; synced when missing. */
  source(orgId: string, connectionId: string, installationId: number): Promise<string | number | null>;
}

/** The source row of a connection in the org (withOrg), synced from integrations-worker when the connection is new. */
export function sqlPlatformWebhookSource(env: Env): PlatformWebhookDeps["source"] {
  return async (orgId, connectionId, installationId) => {
    const db = createSqlExecutor(env.PLATFORM_DB!);
    try {
      return await withOrg(db, orgId, async (tx) => {
        let link = await findPlatformGithubSourceByConnection(tx, connectionId);
        if (!link) {
          await syncPlatformGithubSources(sqlPlatformSourceStore(tx, orgId), await listPlatformGithubConnections(orgId));
          link = await findPlatformGithubSourceByConnection(tx, connectionId);
        }
        if (!link) return null;
        const row = await findGithubAppById(tx, link.github_app_id);
        // The source must still be that installation's (a reconnect relinks; a revoke clears it).
        return row && row.installation_id !== null && Number(row.installation_id) === installationId ? row.id : null;
      });
    } finally {
      await db.dispose();
    }
  };
}

export async function handlePlatformGithubWebhook(request: Request, env: Env, requestId: string, deps?: PlatformWebhookDeps): Promise<Response> {
  if (request.method !== "POST") return errorResponse("unsupported", "Method not allowed", 405, requestId);
  if (!deps && !env.PLATFORM_DB) return errorResponse("internal_error", "Service unavailable", 503, requestId);
  const orgId = request.headers.get(RELAY.org) ?? "";
  const connectionId = request.headers.get(RELAY.connection) ?? "";
  const installationId = Number(request.headers.get(RELAY.installation) ?? "");
  if (!UUID_RE.test(orgId) || !UUID_RE.test(connectionId) || !Number.isInteger(installationId) || installationId <= 0) {
    return webhookResponse({ status: 200, body: PLATFORM_WEBHOOK_MESSAGES.notRouted });
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > WEBHOOK_MAX_BODY_BYTES) return errorResponse("payload_too_large", GIT_WEBHOOK_MESSAGES.tooLarge, 413, requestId);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > WEBHOOK_MAX_BODY_BYTES) return errorResponse("payload_too_large", GIT_WEBHOOK_MESSAGES.tooLarge, 413, requestId);
  const raw = new TextDecoder().decode(bytes);
  const d: PlatformWebhookDeps = deps ?? { webhook: sqlWebhookDeps(env), source: sqlPlatformWebhookSource(env) };
  const deliveryHeader = request.headers.get("x-github-delivery");
  const deliveryId = deliveryHeader && DELIVERY_ID_RE.test(deliveryHeader) ? deliveryHeader : null;
  const event = (request.headers.get("x-github-event") ?? "").toLowerCase();
  try {
    const githubAppId = await d.source(orgId.toLowerCase(), connectionId.toLowerCase(), installationId);
    if (githubAppId === null) return webhookResponse({ status: 200, body: PLATFORM_WEBHOOK_MESSAGES.noSource });
    let handled: Handled;
    try {
      handled = await platformGithubAppWebhook(oncePerDelivery(d.webhook, deliveryId, event), { headers: request.headers, raw }, { orgId: orgId.toLowerCase(), githubAppId });
    } catch (e) {
      if (e instanceof DuplicateDelivery) return webhookResponse({ status: 200, body: PLATFORM_WEBHOOK_MESSAGES.duplicate });
      if (e instanceof FailedAnswer) return webhookResponse(e.handled.answer);
      throw e;
    }
    // What Coolify queues runs after the answer is made; its failure does not change the answer.
    for (const job of handled.after) {
      try {
        await job();
      } catch {
        // ProcessGithubPullRequestWebhook failing is the queue's, not the delivery's.
      }
    }
    return webhookResponse(handled.answer);
  } catch {
    return errorResponse("internal_error", "Internal error", 500, requestId);
  }
}

/** DP-271: hourly (minute 0 of deploy-core's two-minute cron), the delivery claims older than a day are forgotten — a relay is retried for about half an hour. */
export async function prunePlatformDeliveriesCron(env: Env, at: Date): Promise<number | null> {
  if (!env.PLATFORM_DB || at.getUTCMinutes() !== 0) return null;
  const db = createSqlExecutor(env.PLATFORM_DB);
  try {
    return await asPlatformAdmin(db, (tx) => prunePlatformGithubDeliveries(tx, new Date(at.getTime() - 24 * 60 * 60_000)));
  } finally {
    await db.dispose();
  }
}
