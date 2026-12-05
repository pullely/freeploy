import type { Env } from "./env.js";
import { hyperdriveAuditSink, type AuditSink } from "./audit/audit-log.js";
import { handleEdgeAuditLine, writeRecordedLines } from "./audit/action-lines.js";
import { API_AUDIT_ROUTES, UI_AUDIT_ROUTES, hyperdriveFieldReader, hyperdriveRowReader, hyperdriveSnapshotReader, hyperdriveStateReader, withPolicyDenialAudit, withRequestAudit, type AuditFieldReader, type AuditRowReader, type AuditSnapshotReader, type AuditStateReader } from "./audit/request-audit.js";
import { errorResponse, notFound } from "./http.js";
import { generateRequestId, parseOrgPublicId } from "./ids.js";
import { passwordConfirmedRoute, passwordGate, type PasswordConfirmationDeps } from "./password-confirmation.js";
import { withRequestAccess } from "./access-scope.js";
import { MCP_ENABLED_INTERNAL_PATH, MCP_REST_BRIDGE_HEADER, MCP_TOOL_INTERNAL_RE } from "./mcp/paths.js";
import {
  API_V1_AUDIT_INTERNAL_RE,
  API_V1_INTERNAL_RE,
  ENVIRONMENT_RESOURCE_PAGES,
  GIT_WEBHOOK_INTERNAL_RE,
  ORG_DEPLOY_ANALYTICS_RE,
  ORG_DEPLOY_CANVAS_RE,
  ORG_DEPLOY_DASHBOARD_RE,
  ORG_DEPLOY_PASSWORD_CONFIRMATION_RE,
  ORG_DEPLOY_STORAGES_RE,
  ORG_DEPLOY_TAGS_RE,
  ORG_DEPLOY_TEAM_IMAGE_SCANNING_RE,
  ORG_DEPLOY_VULNERABILITIES_RE,
  PLATFORM_RE,
  PLATFORM_WEBHOOK_INTERNAL_PATH,
  SENTINEL_PUSH_INTERNAL_PATH,
  TERMINAL_PAGE_RE,
  TERMINAL_WS_RE,
} from "./routes.js";

/**
 * DP-277: each route family's handlers load on the family's first request, so an isolate starts with the router alone
 * and a console read initialises its own family's modules (the projects list: about 100 KB of the bundle's 4.8 MB),
 * not the servers', the deployments' or Coolify's API. After the first, an import is a resolved promise.
 */
const handlers = {
  applications: () => import("./handlers/applications.js"),
  databases: () => import("./handlers/databases.js"),
  destinations: () => import("./handlers/destinations.js"),
  health: () => import("./handlers/health.js"),
  cloudTokens: () => import("./handlers/cloud-tokens.js"),
  integrationTokens: () => import("./handlers/integration-tokens.js"),
  cloudInitScripts: () => import("./handlers/cloud-init-scripts.js"),
  projects: () => import("./handlers/projects.js"),
  privateKeys: () => import("./handlers/private-keys.js"),
  registries: () => import("./handlers/registries.js"),
  servers: () => import("./handlers/servers.js"),
  cloudServerCreate: () => import("./handlers/cloud-server-create.js"),
  sharedVariables: () => import("./handlers/shared-variables.js"),
  services: () => import("./handlers/services.js"),
  s3Storages: () => import("./handlers/s3-storages.js"),
  notifications: () => import("./handlers/notifications.js"),
  apiV1: () => import("./api-v1/handler.js"),
  sources: () => import("./handlers/sources.js"),
  gitWebhooks: () => import("./handlers/git-webhooks.js"),
  platformWebhooks: () => import("./handlers/platform-webhooks.js"),
  sentinelPush: () => import("./handlers/sentinel-push.js"),
  platform: () => import("./handlers/platform.js"),
  deployCanvas: () => import("./handlers/deploy-canvas.js"),
  canvasApi: () => import("./handlers/canvas-api.js"),
  tagPages: () => import("./handlers/tag-pages.js"),
  dashboard: () => import("./handlers/dashboard.js"),
  trafficAnalytics: () => import("./handlers/traffic-analytics.js"),
  passwordConfirmation: () => import("./handlers/password-confirmation.js"),
  imageScanPages: () => import("./handlers/image-scan-pages.js"),
  imageScanSettings: () => import("./handlers/image-scan-settings.js"),
  environmentClone: () => import("./handlers/environment-clone.js"),
  environmentDuplicates: () => import("./handlers/environment-duplicates.js"),
  terminal: () => import("./handlers/terminal.js"),
  mcpEnabled: () => import("./mcp/enabled.js"),
  mcpTool: () => import("./mcp/native.js"),
};

const REQUEST_ID_RE = /^[\w-]{1,128}$/;

export interface ActorContext {
  subjectId: string;
  subjectType: string;
  /** DP-235: the sign-in session's public id (`ses_<hex>`, api-edge's x-actor-session), when the actor used one. */
  sessionId?: string;
  /** DP-254: the browser's address (api-edge's x-actor-ip, from CF-Connecting-IP). */
  clientIp?: string;
  /** DP-254: the browser's user agent (api-edge's x-actor-user-agent, 200 characters at most). */
  userAgent?: string;
  /**
   * DP-266: set for a console request of PASSWORD_CONFIRMED_ROUTES — authorizeDeploy() then asks whether the session
   * confirmed its password (verifyPasswordConfirmation()) once the actor is authorized.
   */
  passwordConfirmation?: PasswordConfirmationDeps;
}

const SESSION_ID_RE = /^ses_[0-9a-f]{32}$/;

/** DP-266: the requests route() found among PASSWORD_CONFIRMED_ROUTES, with the questions to ask for them. */
const passwordConfirmedRequests = new WeakMap<Request, PasswordConfirmationDeps>();

function resolveRequestId(request: Request): string {
  const header = request.headers.get("x-request-id");
  return header && REQUEST_ID_RE.test(header) ? header : generateRequestId();
}

function resolveActor(request: Request): ActorContext | null {
  const subjectId = request.headers.get("x-actor-subject-id");
  const subjectType = request.headers.get("x-actor-subject-type");
  if (!subjectId || !subjectType) return null;
  const sessionId = request.headers.get("x-actor-session");
  const actor: ActorContext = sessionId && SESSION_ID_RE.test(sessionId) ? { subjectId, subjectType, sessionId } : { subjectId, subjectType };
  // DP-254: the browser's address and user agent, as api-edge forwards them (the terminal's audit lines).
  const clientIp = request.headers.get("x-actor-ip");
  if (clientIp && /^[0-9a-fA-F:.]{2,45}$/.test(clientIp)) actor.clientIp = clientIp;
  const userAgent = request.headers.get("x-actor-user-agent");
  if (userAgent) actor.userAgent = userAgent.slice(0, 200);
  const confirmation = passwordConfirmedRequests.get(request);
  if (confirmation) actor.passwordConfirmation = confirmation;
  return actor;
}

/** Projects: the collection and up to four segments below it (a page of a project's environment), six for the environment canvas's save actions (DP-92). */
export const ORG_DEPLOY_PROJECTS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/projects((?:\/[^/]+){0,6})\/?$/;
/** Applications: the collection and up to four segments below it (an application, one of its actions or pages, a row of a page). */
export const ORG_DEPLOY_APPLICATIONS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/applications((?:\/[^/]+){0,4})\/?$/;
/** Standalone databases: the collection and up to four segments below it (a database, one of its actions or pages, a row of a page). */
export const ORG_DEPLOY_DATABASES_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/databases((?:\/[^/]+){0,4})\/?$/;
/** One-click services (DP-59): the collection, the template catalogue and a service; its configuration pages five segments deep (DP-66). */
export const ORG_DEPLOY_SERVICES_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/services((?:\/[^/]+){0,5})\/?$/;
/** Keys & Tokens → Cloud Tokens: the collection, a token, and a token's validate action. */
export const ORG_DEPLOY_CLOUD_TOKENS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/cloud-tokens((?:\/[^/]+){0,2})\/?$/;
/** Keys & Tokens → Cloud-Init Scripts: the collection and a script. */
/** DP-104: Keys & Tokens → Integration Tokens: [/{uuid}[/refresh-zones]]. */
export const ORG_DEPLOY_INTEGRATION_TOKENS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/integration-tokens((?:\/[^/]+){0,2})\/?$/;
export const ORG_DEPLOY_CLOUD_INIT_SCRIPTS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/cloud-init-scripts((?:\/[^/]+){0,1})\/?$/;
/** Keys & Tokens → Private Keys: the collection and up to two segments below it. */
export const ORG_DEPLOY_PRIVATE_KEYS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/private-keys((?:\/[^/]+){0,2})\/?$/;
/** Servers: the collection and up to four segments below it (a settings page's action; a registry's login check). */
export const ORG_DEPLOY_SERVERS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/servers((?:\/[^/]+){0,4})\/?$/;
/** Destinations: the collection, one destination, and its resources. */
export const ORG_DEPLOY_DESTINATIONS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/destinations((?:\/[^/]+){0,2})\/?$/;

/** Integrations → Registries: the overview (a server's registries are below /servers). */
export const ORG_DEPLOY_REGISTRIES_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/registries\/?$/;
/** Shared Variables: the overview and up to four segments below it (a scope's kind and uuid, a variable, its lock). */
export const ORG_DEPLOY_SHARED_VARIABLES_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/shared-variables((?:\/[^/]+){0,4})\/?$/;

/** Notifications (DP-67): the summary, a channel's page, and its test send. */
export const ORG_DEPLOY_NOTIFICATIONS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/notifications((?:\/[^/]+){0,2})\/?$/;

/** Integrations → Git sources (DP-72): the list, a GitHub App and its actions, GitHub's two redirects, repositories and branches. */
export const ORG_DEPLOY_SOURCES_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/sources((?:\/[^/]+){0,6})\/?$/;

/** The console's deploy routes below the org, for their audit lines (DP-241). */
const ORG_DEPLOY_AUDIT_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/(.+?)\/?$/;

/** Replaceable for tests: where the audit lines go and how a resource's row is read (DP-241). */
export interface AuditDeps {
  sink: (env: Env) => AuditSink;
  rows: (env: Env, orgId: string) => AuditRowReader;
  /** DP-252: a column of a sub-resource read before the request (a deleted variable's key). */
  fields?: (env: Env, orgId: string) => AuditFieldReader;
  /** DP-272: an Auditable model's whole row, before and after the request (its field changes). */
  snapshots?: (env: Env, orgId: string) => AuditSnapshotReader;
  /** DP-317: a component's row, before and after the request (component-lines.ts). */
  states?: (env: Env, orgId: string) => AuditStateReader;
}
export const auditDeps: AuditDeps = { sink: hyperdriveAuditSink, rows: hyperdriveRowReader, fields: hyperdriveFieldReader, snapshots: hyperdriveSnapshotReader, states: hyperdriveStateReader };

/**
 * freeploy-mcp-server: auditLog()'s rename for a REST route an MCP tool runs (CallsRestApi's `mcp_rest_bridge` request
 * attribute, which api-edge sends as MCP_REST_BRIDGE_HEADER over the service binding only): `api.*` lines are `mcp.*`.
 */
export function mcpBridgeSink(request: Request, sink: AuditSink): AuditSink {
  if (request.headers.get(MCP_REST_BRIDGE_HEADER) !== "1") return sink;
  return (actor, event, context, level) => sink(actor, event.startsWith("api.") ? `mcp.${event.slice(4)}` : event, context, level);
}

/**
 * DP-241: every request, with the audit line Coolify writes for its action once it succeeded (audit/request-audit.ts):
 * the console's /deploy/… (`ui.*`) and Coolify's /api/v1 (`api.*`). Requests with no listed action pass straight through.
 */
export async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const actor = resolveActor(request);
  const apiV1 = url.pathname.match(API_V1_INTERNAL_RE);
  const console_ = apiV1 ? null : url.pathname.match(ORG_DEPLOY_AUDIT_RE);
  const match = apiV1 ?? console_;
  const orgId = match ? parseOrgPublicId(match[1]!) : null;
  // DP-264: the request inside its actor's access scope (access-scope.ts); the audit reads around it are the system's.
  const requestId = resolveRequestId(request);
  const run = async () => {
    const response = await withRequestAccess(request, env, requestId, actor, orgId, () => dispatch(request, env));
    // DP-340: the lines the action wrote while it ran (its failure lines), before the request's own line.
    if (actor && orgId) await writeRecordedLines(request, mcpBridgeSink(request, auditDeps.sink(env)), { orgId, subjectId: actor.subjectId, subjectType: actor.subjectType, requestId });
    return response;
  };
  if (request.method === "GET" && !apiV1) return run();
  if (!match || !actor || !orgId) return run();
  const path = apiV1 ? apiV1[2]!.replace(/^\/+|\/+$/g, "") : console_![2]!;
  // DP-266: the actions whose Livewire method calls verifyPasswordConfirmation() wait for the session's confirmation,
  // which authorizeDeploy() asks for once the actor is authorized (Coolify's order: authorize, then the password),
  // inside the request's access scope (run()).
  if (console_ && passwordConfirmedRoute(request.method, path)) passwordConfirmedRequests.set(request, passwordGate.deps(env, requestId));
  const audit = { routes: apiV1 ? API_AUDIT_ROUTES : UI_AUDIT_ROUTES, path, orgId, actor, requestId };
  const sink = mcpBridgeSink(request, auditDeps.sink(env));
  const response = await withRequestAudit(request, audit, sink, auditDeps.rows(env, orgId), run, auditDeps.fields?.(env, orgId) ?? null, auditDeps.snapshots?.(env, orgId) ?? null, auditDeps.states?.(env, orgId) ?? null);
  // DP-252: Handler::render()'s api.auth.policy_denied for an /api/v1 request a policy refused.
  return apiV1 ? withPolicyDenialAudit(response, audit, sink) : response;
}

async function dispatch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const requestId = resolveRequestId(request);
  try {
    if (url.pathname === "/health" && request.method === "GET") return (await handlers.health()).handleHealth(env, requestId);

    // Coolify's /api/v1 (DP-70), from api-edge once it has resolved the token: Coolify's answers, not Freeploy's envelope.
    const apiV1 = url.pathname.match(API_V1_INTERNAL_RE);
    if (apiV1) {
      const orgId = parseOrgPublicId(apiV1[1]!);
      const actor = resolveActor(request);
      if (!orgId || !actor) return new Response('{"message":"Unauthenticated."}', { status: 401, headers: { "content-type": "application/json" } });
      return (await handlers.apiV1()).handleApiV1(request, env, requestId, actor, orgId, apiV1[1]!, apiV1[2]!);
    }

    // DP-340: api-edge's token denials (ApiAbility, EnsureTokenBelongsToCurrentTeamMember), the token's user as the actor.
    const edgeAudit = url.pathname.match(API_V1_AUDIT_INTERNAL_RE);
    if (edgeAudit) {
      const orgId = parseOrgPublicId(edgeAudit[1]!);
      const actor = resolveActor(request);
      if (!orgId || !actor) return new Response(null, { status: 422 });
      return await handleEdgeAuditLine(request, auditDeps.sink(env), { orgId, subjectId: actor.subjectId, subjectType: actor.subjectType, requestId });
    }

    // The Git webhooks (DP-72), from api-edge's public /webhooks/source/*: no actor, the signature is the authentication.
    const gitWebhook = url.pathname.match(GIT_WEBHOOK_INTERNAL_RE);
    if (gitWebhook) return await (await handlers.gitWebhooks()).handleGitWebhook(request, env, requestId, gitWebhook[1]!, gitWebhook[2] === "/manual");

    // DP-247: the Freeploy GitHub App's deliveries, relayed by api-edge once integrations-worker verified and routed them.
    if (url.pathname === PLATFORM_WEBHOOK_INTERNAL_PATH) return await (await handlers.platformWebhooks()).handlePlatformGithubWebhook(request, env, requestId);

    // freeploy-mcp-server: a native MCP tool, from api-edge's /mcp once it resolved the token and checked the ability.
    const mcpTool = url.pathname.match(MCP_TOOL_INTERNAL_RE);
    if (mcpTool) {
      const orgId = parseOrgPublicId(mcpTool[1]!);
      if (!orgId || !resolveActor(request)) return new Response('{"message":"Unauthenticated."}', { status: 401, headers: { "content-type": "application/json" } });
      return await (await handlers.mcpTool()).handleMcpTool(request, env, orgId, mcpTool[1]!, mcpTool[2]!);
    }

    // freeploy-mcp-server: api-edge's mcp.enabled (row 0's is_mcp_server_enabled).
    if (url.pathname === MCP_ENABLED_INTERNAL_PATH && request.method === "GET") return await (await handlers.mcpEnabled()).handleMcpEnabled(env);

    // Sentinel's push (DP-178), from api-edge's public /api/v1/sentinel/push: no actor, the Sentinel token is the authentication.
    if (url.pathname === SENTINEL_PUSH_INTERNAL_PATH) return await (await handlers.sentinelPush()).handleSentinelPush(request, env);

    // The terminal's WebSocket (DP-192), from api-edge: no actor, the one-time token is the authentication.
    const terminalSocket = url.pathname.match(TERMINAL_WS_RE);
    if (terminalSocket) return await (await handlers.terminal()).handleTerminalSocket(env, requestId, request, terminalSocket[1]!);
    // The global Terminal page (DP-236).
    const terminalPage = url.pathname.match(TERMINAL_PAGE_RE);
    if (terminalPage) {
      const orgId = parseOrgPublicId(terminalPage[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      return await (await handlers.terminal()).handleGlobalTerminal(env, requestId, actor, orgId, request);
    }

    // The platform operator's pages (DP-79): no org; policy-worker's platform actions decide, a denial is a 404.
    const platform = url.pathname.match(PLATFORM_RE);
    if (platform) return await (await handlers.platform()).handlePlatform(env, requestId, resolveActor(request), platform[1] ?? "", request);

    const sources = url.pathname.match(ORG_DEPLOY_SOURCES_RE);
    if (sources) {
      const orgId = parseOrgPublicId(sources[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      return await (await handlers.sources()).handleSources(env, requestId, actor, orgId, sources[1]!, (sources[2] ?? "").split("/").filter(Boolean), request);
    }

    // The deploy canvas (DP-94): /canvas's page data, its option lists, its "New project" rows and its run.
    const deployCanvas = url.pathname.match(ORG_DEPLOY_CANVAS_RE);
    if (deployCanvas) {
      const orgId = parseOrgPublicId(deployCanvas[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const below = (deployCanvas[2] ?? "").split("/").filter(Boolean);
      // /canvas/api/… (Coolify's paths): the projects, servers, dashboard, shared variable and tag canvases (DP-98), and the
      // GETs Coolify answers with its /api/v1 controllers and the environment canvas's (DP-119).
      if (below[0] === "api") return await (await handlers.canvasApi()).handleCanvasApi(env, requestId, actor, orgId, deployCanvas[1]!, below.slice(1), request);
      return await (await handlers.deployCanvas()).handleDeployCanvas(env, requestId, actor, orgId, deployCanvas[1]!, below, request);
    }

    const projects = url.pathname.match(ORG_DEPLOY_PROJECTS_RE);
    const below = (projects?.[2] ?? "").split("/").filter(Boolean);
    // Five or six segments are the canvas's save actions only; any other path that deep is not a route of projects.
    if (projects && (below.length <= 4 || (below[1] === "environments" && below[3] === "canvas"))) {
      const orgId = parseOrgPublicId(projects[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (projects[2] ?? "").split("/").filter(Boolean);
      // …/projects/{uuid}/environments/{env_uuid}/{new,resources}: the New Resource page and the environment's resources.
      if (segments.length === 4 && segments[1] === "environments" && ENVIRONMENT_RESOURCE_PAGES.includes(segments[3]!)) {
        return (await handlers.applications()).handleEnvironmentResources(env, requestId, actor, orgId, { projectUuid: segments[0]!, environmentUuid: segments[2]!, page: segments[3]! }, request);
      }
      // …/projects/{uuid}/environments/{env_uuid}/clone: the environment's Clone page (DP-100).
      if (segments.length === 4 && segments[1] === "environments" && segments[3] === "clone") {
        return (await handlers.environmentClone()).handleEnvironmentClone(env, requestId, actor, orgId, { projectUuid: segments[0]!, environmentUuid: segments[2]! }, request);
      }
      // …/projects/{uuid}/environments/{env_uuid}/duplicates: the never-started duplicates of DP-296's bug (DP-309).
      if (segments.length === 4 && segments[1] === "environments" && segments[3] === "duplicates") {
        return (await handlers.environmentDuplicates()).handleEnvironmentDuplicates(env, requestId, actor, orgId, { projectUuid: segments[0]!, environmentUuid: segments[2]! }, request);
      }
      // …/projects/{uuid}/environments/{env_uuid}/canvas/{positions,links[/{link_uuid}]}: the canvas's save actions (DP-92).
      if (segments.length > 4 && segments[1] === "environments" && segments[3] === "canvas") {
        return (await handlers.applications()).handleEnvironmentCanvas(env, requestId, actor, orgId, { projectUuid: segments[0]!, environmentUuid: segments[2]!, rest: segments.slice(4) }, request);
      }
      return (await handlers.projects()).handleProjects(env, requestId, actor, orgId, segments, request);
    }

    const applications = url.pathname.match(ORG_DEPLOY_APPLICATIONS_RE);
    if (applications) {
      const orgId = parseOrgPublicId(applications[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (applications[2] ?? "").split("/").filter(Boolean);
      return (await handlers.applications()).handleApplications(env, requestId, actor, orgId, segments, request);
    }

    const databases = url.pathname.match(ORG_DEPLOY_DATABASES_RE);
    if (databases) {
      const orgId = parseOrgPublicId(databases[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (databases[2] ?? "").split("/").filter(Boolean);
      return (await handlers.databases()).handleDatabases(env, requestId, actor, orgId, segments, request);
    }

    const cloudTokens = url.pathname.match(ORG_DEPLOY_CLOUD_TOKENS_RE);
    const cloud = cloudTokens ?? url.pathname.match(ORG_DEPLOY_CLOUD_INIT_SCRIPTS_RE);
    if (cloud) {
      const orgId = parseOrgPublicId(cloud[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (cloud[2] ?? "").split("/").filter(Boolean);
      return (cloudTokens ? (await handlers.cloudTokens()).handleCloudTokens : (await handlers.cloudInitScripts()).handleCloudInitScripts)(env, requestId, actor, orgId, segments, request);
    }

    const integrationTokens = url.pathname.match(ORG_DEPLOY_INTEGRATION_TOKENS_RE);
    if (integrationTokens) {
      const orgId = parseOrgPublicId(integrationTokens[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (integrationTokens[2] ?? "").split("/").filter(Boolean);
      return (await handlers.integrationTokens()).handleIntegrationTokens(env, requestId, actor, orgId, segments, request);
    }

    // DP-243: shouldSkipPasswordConfirmation() for the console's password steps.
    const passwordConfirmation = url.pathname.match(ORG_DEPLOY_PASSWORD_CONFIRMATION_RE);
    if (passwordConfirmation) {
      const orgId = parseOrgPublicId(passwordConfirmation[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      return (await handlers.passwordConfirmation()).handlePasswordConfirmation(env, requestId, actor, orgId, request);
    }

    const privateKeys = url.pathname.match(ORG_DEPLOY_PRIVATE_KEYS_RE);
    if (privateKeys) {
      const orgId = parseOrgPublicId(privateKeys[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (privateKeys[2] ?? "").split("/").filter(Boolean);
      return (await handlers.privateKeys()).handlePrivateKeys(env, requestId, actor, orgId, segments, request);
    }

    const servers = url.pathname.match(ORG_DEPLOY_SERVERS_RE);
    if (servers) {
      const orgId = parseOrgPublicId(servers[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (servers[2] ?? "").split("/").filter(Boolean);
      // DP-118: /servers/new/{type}[/{token_uuid}[/catalog]], the console's create-a-cloud-server flow.
      if (segments[0] === "new" && segments.length >= 2) return (await handlers.cloudServerCreate()).handleCloudServerCreate(env, requestId, actor, orgId, servers[1]!, segments.slice(1), request);
      return (await handlers.servers()).handleServers(env, requestId, actor, orgId, segments, request);
    }

    const destinations = url.pathname.match(ORG_DEPLOY_DESTINATIONS_RE);
    if (destinations) {
      const orgId = parseOrgPublicId(destinations[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (destinations[2] ?? "").split("/").filter(Boolean);
      return (await handlers.destinations()).handleDestinations(env, requestId, actor, orgId, segments, request);
    }

    const registries = url.pathname.match(ORG_DEPLOY_REGISTRIES_RE);
    if (registries) {
      const orgId = parseOrgPublicId(registries[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      return (await handlers.registries()).handleRegistries(env, requestId, actor, orgId, [], request);
    }

    const sharedVariables = url.pathname.match(ORG_DEPLOY_SHARED_VARIABLES_RE);
    if (sharedVariables) {
      const orgId = parseOrgPublicId(sharedVariables[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (sharedVariables[2] ?? "").split("/").filter(Boolean);
      return (await handlers.sharedVariables()).handleSharedVariables(env, requestId, actor, orgId, segments, request);
    }
    const services = url.pathname.match(ORG_DEPLOY_SERVICES_RE);
    if (services) {
      const orgId = parseOrgPublicId(services[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (services[2] ?? "").split("/").filter(Boolean);
      return (await handlers.services()).handleServices(env, requestId, actor, orgId, segments, request);
    }
    const storages = url.pathname.match(ORG_DEPLOY_STORAGES_RE);
    if (storages) {
      const orgId = parseOrgPublicId(storages[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (storages[2] ?? "").split("/").filter(Boolean);
      return (await handlers.s3Storages()).handleS3Storages(env, requestId, actor, orgId, segments, request);
    }

    const notifications = url.pathname.match(ORG_DEPLOY_NOTIFICATIONS_RE);
    if (notifications) {
      const orgId = parseOrgPublicId(notifications[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (notifications[2] ?? "").split("/").filter(Boolean);
      return (await handlers.notifications()).handleNotifications(env, requestId, actor, orgId, segments, request);
    }

    // The dashboard at / (DP-100).
    const dashboard = url.pathname.match(ORG_DEPLOY_DASHBOARD_RE);
    if (dashboard) {
      const orgId = parseOrgPublicId(dashboard[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (dashboard[2] ?? "").split("/").filter(Boolean);
      return (await handlers.dashboard()).handleDashboard(env, requestId, actor, orgId, segments, request);
    }

    // The team's Analytics page at /analytics (DP-323).
    const analytics = url.pathname.match(ORG_DEPLOY_ANALYTICS_RE);
    if (analytics) {
      const orgId = parseOrgPublicId(analytics[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      return (await handlers.trafficAnalytics()).handleTeamAnalytics(env, requestId, actor, orgId, [], request);
    }

    // The team's Security page at /vulnerabilities (DP-114).
    const vulnerabilities = url.pathname.match(ORG_DEPLOY_VULNERABILITIES_RE);
    if (vulnerabilities) {
      const orgId = parseOrgPublicId(vulnerabilities[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      const segments = (vulnerabilities[2] ?? "").split("/").filter(Boolean);
      return (await handlers.imageScanPages()).handleFleetVulnerabilities(env, requestId, actor, orgId, vulnerabilities[1]!, segments, request);
    }

    // The team's Image Scanning settings at /team/image-scanning (DP-116).
    const teamImageScanning = url.pathname.match(ORG_DEPLOY_TEAM_IMAGE_SCANNING_RE);
    if (teamImageScanning) {
      const orgId = parseOrgPublicId(teamImageScanning[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      return (await handlers.imageScanSettings()).handleTeamImageScanning(env, requestId, actor, orgId, teamImageScanning[1]!, request);
    }

    // The team's Tags page (DP-97): a tag is named in the path, so each segment is decoded.
    const tags = url.pathname.match(ORG_DEPLOY_TAGS_RE);
    if (tags) {
      const orgId = parseOrgPublicId(tags[1]!);
      if (!orgId) return errorResponse("not_found", "Not found", 404, requestId);
      const actor = resolveActor(request);
      if (!actor) return errorResponse("unauthenticated", "Authentication required", 401, requestId);
      let segments: string[];
      try {
        segments = (tags[2] ?? "").split("/").filter(Boolean).map(decodeURIComponent);
      } catch {
        return errorResponse("not_found", "Not found", 404, requestId);
      }
      return (await handlers.tagPages()).handleTagPages(env, requestId, actor, orgId, segments, request);
    }
    return notFound(requestId, url.pathname);
  } catch {
    return errorResponse("internal_error", "Internal error", 500, requestId);
  }
}
