import { createHyperdriveAdapter, runWithTimingSink, timed } from "@saas/db/hyperdrive";
import { appendTimingsToResponse, createTimings } from "@saas/contracts/timing";
import type { HealthStatus } from "@saas/contracts/health";
import type { Env } from "./env";
import { resolveRequestId, notFound } from "./http";
import { handlePreflight, applyCorsHeaders } from "./cors";
import { withJsonValidators } from "./http-cache";
import { isAuthRoute, handleAuthRoute } from "./auth-facade";
import { isOrgRoute, handleOrgRoute } from "./org-facade";
import { isProjectRoute, handleProjectRoute } from "./project-facade";
import { isDeployRoute, handleDeployRoute } from "./deploy-facade";
import { isAuditRoute, handleAuditRoute } from "./audit-facade";
import { isConfigRoute, handleConfigRoute } from "./config-facade";
import { isWebhooksRoute, handleWebhooksRoute } from "./webhooks-facade";
import { isMeteringRoute, handleMeteringRoute } from "./metering-facade";
import { isBillingRoute, handleBillingRoute } from "./billing-facade";
import { isBillingWebhookRoute, handleBillingWebhookRoute } from "./billing-webhooks-facade";
import { isNotificationsRoute, handleNotificationsRoute } from "./notifications-facade";
import {
  isIntegrationsRoute,
  isIntegrationsIngressRoute,
  handleIntegrationsRoute,
  handleIntegrationsIngressRoute,
} from "./integrations-facade";
import { isSoloMode, isSoloSuppressed } from "./solo-mode";
import { isApiV1Route, handleApiV1 } from "./api-v1/index";
import { isMcpRoute, handleMcp } from "./mcp/index";
import { handleMcpOauthPublic, handleMcpOauthSession, isMcpOauthPublicRoute, isMcpOauthSessionRoute } from "./mcp/oauth";
import { isGitWebhookRoute, handleGitWebhookRoute } from "./git-webhooks-facade";
import { isPlatformRoute, handlePlatformRoute } from "./platform-facade";
import { isTerminalSocketRoute, handleTerminalSocketRoute } from "./terminal-socket-facade";
import { twoFactorGate } from "./two-factor-gate";

// Durable Object class backing the PERF5 Stage B rate-limit counters. Must be
// exported from the Worker entry so the runtime can instantiate it for the
// `RATE_LIMITER_DO` binding.
export { RateLimiterDO } from "./rate-limit-do";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // DP-274: every hop's entries in one Server-Timing — the bearer's lookup and identity's call (`edge_auth_*`,
    // `idn_*`), the two-factor gate (`edge_2fa*`, `tfa_*`), and the facade's own (`edge_total`, `edge_downstream`,
    // with the downstream worker's: deploy-core's `dc_*`); `edge_request` is the whole request at the edge.
    const timings = createTimings();
    const started = Date.now();
    const response = await runWithTimingSink(timings, () => edge.fetch(request, env));
    timings.add("edge_request", Date.now() - started);
    return appendTimingsToResponse(response, timings, (r) => new Response(r.body, r));
  },
} satisfies ExportedHandler<Env>;

const edge = {
  async fetch(request: Request, env: Env): Promise<Response> {
    // freeploy-mcp-oauth: discovery, registration and token answer any origin, without credentials (mcp/oauth.ts).
    const pathname = new URL(request.url).pathname;
    if (isMcpOauthPublicRoute(pathname)) return handleMcpOauthPublic(request, env, resolveRequestId(request));
    const preflight = handlePreflight(request, env);
    if (preflight) return preflight;

    const url = new URL(request.url);
    const requestId = resolveRequestId(request);

    // The terminal's WebSocket (DP-192): its 101 goes back as it is, without the CORS headers.
    if (isTerminalSocketRoute(url.pathname)) return handleTerminalSocketRoute(request, env, requestId, url.pathname);

    let response: Response;
    // DP-265: RequireTeamTwoFactor, for an org-scoped request of a sign-in session (two-factor-gate.ts).
    let twoFactor: Response | null = null;

    if (url.pathname === "/health") {
      response = await handleHealth(env);
    } else if (isApiV1Route(url.pathname)) {
      // Coolify's API (DP-70): its own middleware, limiters and answers.
      response = await handleApiV1(request, env, requestId);
    } else if (isMcpRoute(url.pathname)) {
      // Coolify's MCP server (freeploy-mcp-server): its own middleware and JSON-RPC answers.
      response = await handleMcp(request, env, requestId);
    } else if (isSoloMode(env) && isSoloSuppressed(url.pathname, request.method)) {
      // M0 / Solo profile: org/team/project and platform-plumbing surfaces are
      // hidden. Suppress at the edge before any facade dispatch — the route
      // reads as "not found" to the single-user surface. Flip SOLO_MODE off and
      // this branch is dead, restoring the full baseline. (See ./solo-mode.ts.)
      response = notFound(requestId, url.pathname);
    } else if ((twoFactor = await timed("edge_2fa", () => twoFactorGate(request, env, requestId, url.pathname))) !== null) {
      response = twoFactor;
    } else if (isMcpOauthSessionRoute(url.pathname)) {
      // freeploy-mcp-oauth: the consent page and Keys & Tokens → MCP connections, as the signed-in user.
      response = await handleMcpOauthSession(request, env, requestId, url.pathname);
    } else if (isAuthRoute(url.pathname)) {
      response = await handleAuthRoute(request, env, requestId, url.pathname);
    } else if (isAuditRoute(url.pathname)) {
      response = await handleAuditRoute(request, env, requestId, url.pathname);
    } else if (isConfigRoute(url.pathname)) {
      response = await handleConfigRoute(request, env, requestId, url.pathname);
    } else if (isIntegrationsIngressRoute(url.pathname)) {
      // Public install-callback ingress (no session) — authenticated by the
      // signed single-use state verified in integrations-worker.
      response = await handleIntegrationsIngressRoute(request, env, requestId, url.pathname);
    } else if (isIntegrationsRoute(url.pathname)) {
      response = await handleIntegrationsRoute(request, env, requestId, url.pathname);
    } else if (isGitWebhookRoute(url.pathname)) {
      // Public inbound Git webhooks (no session, DP-72): Coolify's /webhooks/source/* paths; deploy-core-worker
      // checks the signature.
      response = await handleGitWebhookRoute(request, env, requestId, url.pathname);
    } else if (isBillingWebhookRoute(url.pathname)) {
      // Public inbound provider webhook (no session) — matched before the
      // authenticated webhooks/billing facades.
      response = await handleBillingWebhookRoute(request, env, requestId, url.pathname);
    } else if (isWebhooksRoute(url.pathname)) {
      response = await handleWebhooksRoute(request, env, requestId, url.pathname);
    } else if (isNotificationsRoute(url.pathname)) {
      response = await handleNotificationsRoute(request, env, requestId, url.pathname);
    } else if (isMeteringRoute(url.pathname)) {
      response = await handleMeteringRoute(request, env, requestId, url.pathname);
    } else if (isBillingRoute(url.pathname)) {
      response = await handleBillingRoute(request, env, requestId, url.pathname);
    } else if (isPlatformRoute(url.pathname)) {
      // The platform operator's pages (DP-79): every denial, and every failure to authenticate, is a 404.
      response = await handlePlatformRoute(request, env, requestId, url.pathname);
    } else if (isDeployRoute(url.pathname)) {
      response = await handleDeployRoute(request, env, requestId, url.pathname);
    } else if (isProjectRoute(url.pathname)) {
      response = await handleProjectRoute(request, env, requestId, url.pathname);
    } else if (isOrgRoute(url.pathname)) {
      response = await handleOrgRoute(request, env, requestId, url.pathname);
    } else {
      response = notFound(requestId, url.pathname);
    }

    // DP-262: an ETag on a JSON read, and 304 when the browser already holds those bytes.
    response = await withJsonValidators(request, response, url.pathname);
    return applyCorsHeaders(response, request, env);
  },
};

async function handleHealth(env: Env): Promise<Response> {
  const db = await checkDatabase(env);
  const identity = checkIdentityBinding(env);
  const membership = checkMembershipBinding(env);

  const status: HealthStatus = !db.configured
    ? "ok"
    : db.reachable
      ? "ok"
      : "degraded";

  const code = status === "ok" ? 200 : 503;

  return Response.json(
    {
      status,
      service: "api-edge",
      environment: env.ENVIRONMENT ?? "local",
      timestamp: new Date().toISOString(),
      checks: { database: db, identity, membership },
    },
    { status: code },
  );
}

function checkIdentityBinding(env: Env): { configured: boolean } {
  return { configured: !!env.IDENTITY_WORKER };
}

function checkMembershipBinding(env: Env): { configured: boolean } {
  return { configured: !!env.MEMBERSHIP_WORKER };
}

async function checkDatabase(
  env: Env,
): Promise<{ configured: boolean; reachable: boolean }> {
  if (!env.PLATFORM_DB) {
    return { configured: false, reachable: false };
  }

  const adapter = createHyperdriveAdapter(env.PLATFORM_DB);
  try {
    return await adapter.ping();
  } finally {
    await adapter.dispose();
  }
}
