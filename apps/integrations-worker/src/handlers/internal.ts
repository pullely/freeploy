// The platform GitHub App for deploy-core-worker (DP-245/DP-246): the two
// internal endpoints deploy-core-worker calls over its INTEGRATIONS_WORKER
// service binding. Never public — api-edge routes only /v1/organizations/…
// and /ingress/github/{setup,webhook} here, so /v1/internal/… is reachable
// only by a worker that holds a binding to this one.
//
//   GET  /v1/internal/organizations/{org}/github/connections
//        The org's GitHub connections (one per installation of the single
//        platform App), with the installation facts deploy-core's "Freeploy
//        GitHub App" source rows mirror. No secret in it.
//
//   POST /v1/internal/organizations/{org}/github/installation-token
//        { "connectionId": "<uuid | int_…>" } → { token, expiresAt }
//        A fresh installation token for an ACTIVE connection of THIS org —
//        minted per call, never cached, never logged, never in an event.
//        The caller uses it inside the step that needs it (clone, PR
//        comment, GitHub Deployment, runner registration) and drops it.

import type { Env } from "../env.js";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { createIntegrationsRepository } from "@saas/db/integrations";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { asUuid, type Uuid } from "@saas/db/ids";
import type { FetchLike } from "../github-app.js";
import { createInstallationToken, mintAppJwt } from "../github-app.js";
import { errorResponse, successResponse, validationError } from "../http.js";
import { connectionPublicId, parseConnectionPublicId, parseOrgPublicId } from "../ids.js";

export const INTERNAL_GITHUB_CONNECTIONS_RE = /^\/v1\/internal\/organizations\/([^/]+)\/github\/connections$/;
export const INTERNAL_GITHUB_TOKEN_RE = /^\/v1\/internal\/organizations\/([^/]+)\/github\/installation-token$/;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_LIMIT = 100;

/** The platform App's public facts (no secret): what deploy-core shows and stores on its source row. */
export interface PlatformGithubApp {
  appId: number | null;
  slug: string | null;
  htmlUrl: string;
  apiUrl: string;
  configured: boolean;
}

export interface InternalGithubConnection {
  /** Connection UUID. */
  id: string;
  /** int_… */
  publicId: string;
  status: string;
  displayName: string | null;
  accountLogin: string | null;
  accountType: string | null;
  installationId: number | null;
  repositorySelection: string | null;
  permissions: Record<string, unknown> | null;
  suspendedAt: string | null;
}

export interface InternalDeps {
  executor?: SqlExecutor;
  fetchImpl?: FetchLike;
}

/** An org reference as either a UUID (deploy-core's) or an org_… public id. */
export function parseOrgRef(ref: string): Uuid | null {
  if (UUID_RE.test(ref)) return asUuid(ref.toLowerCase());
  return parseOrgPublicId(ref);
}

function parseConnectionRef(ref: unknown): Uuid | null {
  if (typeof ref !== "string") return null;
  if (UUID_RE.test(ref)) return asUuid(ref.toLowerCase());
  const parsed = parseConnectionPublicId(ref);
  return parsed ? asUuid(parsed) : null;
}

export function platformGithubApp(env: Env): PlatformGithubApp {
  const appId = Number(env.GITHUB_APP_ID);
  return {
    appId: Number.isInteger(appId) && appId > 0 ? appId : null,
    slug: env.GITHUB_APP_SLUG ?? null,
    htmlUrl: "https://github.com",
    apiUrl: "https://api.github.com",
    configured: Boolean(env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY && env.GITHUB_APP_SLUG),
  };
}

async function withExecutor<T>(env: Env, deps: InternalDeps | undefined, fn: (executor: SqlExecutor) => Promise<T>): Promise<T> {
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

export async function handleInternalListGithubConnections(
  env: Env,
  requestId: string,
  orgId: Uuid,
  deps?: InternalDeps,
): Promise<Response> {
  try {
    return await withExecutor(env, deps, async (executor) => {
      const repo = createIntegrationsRepository(executor);
      const listed = await repo.listConnections(orgId, { limit: PAGE_LIMIT, cursor: null }, { provider: "github" });
      if (!listed.ok) return errorResponse("internal_error", "Service unavailable", 503, requestId);
      const connections: InternalGithubConnection[] = [];
      for (const c of listed.value.items) {
        // Pending connects are the console's popup in flight; revoked ones are history.
        if (c.status !== "active" && c.status !== "suspended") continue;
        const installation = await repo.getGithubInstallationByConnectionId(asUuid(c.id));
        const i = installation.ok ? installation.value : null;
        connections.push({
          id: c.id,
          publicId: connectionPublicId(c.id),
          status: c.status,
          displayName: c.displayName,
          accountLogin: i?.accountLogin ?? c.externalAccountLogin,
          accountType: i?.accountType ?? c.externalAccountType,
          installationId: i?.installationId ?? null,
          repositorySelection: i?.repositorySelection ?? null,
          permissions: i?.permissions ?? null,
          suspendedAt: i?.suspendedAt ? i.suspendedAt.toISOString() : null,
        });
      }
      return successResponse({ app: platformGithubApp(env), connections }, requestId);
    });
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}

export async function handleInternalGithubInstallationToken(
  request: Request,
  env: Env,
  requestId: string,
  orgId: Uuid,
  deps?: InternalDeps,
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return errorResponse("bad_request", "Invalid JSON body", 400, requestId);
  }
  const connectionId = parseConnectionRef(body?.connectionId);
  if (!connectionId) return validationError(requestId, { connectionId: ["A connection id is required"] });

  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) {
    return errorResponse("precondition_failed", "The GitHub App for this environment is not configured yet", 412, requestId, {
      reason: "not_configured",
      gate: "github_app_registration",
    });
  }

  try {
    return await withExecutor(env, deps, async (executor) => {
      const repo = createIntegrationsRepository(executor);
      // Org-scoped read: another org's connection id is simply not found.
      const connection = await repo.getConnection(orgId, connectionId);
      if (!connection.ok || connection.value.provider !== "github") return errorResponse("not_found", "Not found", 404, requestId);
      if (connection.value.status !== "active") {
        // DP-270: the reason says which — "revoked" (uninstalled on GitHub, or disconnected), "suspended", "pending".
        const message =
          connection.value.status === "revoked"
            ? "The GitHub App was uninstalled or disconnected for this connection"
            : connection.value.status === "suspended"
              ? "The GitHub App installation of this connection is suspended on GitHub"
              : "The GitHub connection is not active";
        return errorResponse("precondition_failed", message, 412, requestId, { reason: connection.value.status });
      }
      const installation = await repo.getGithubInstallationByConnectionId(connectionId);
      if (!installation.ok) return errorResponse("not_found", "Not found", 404, requestId);
      if (installation.value.suspendedAt) {
        return errorResponse("precondition_failed", "The GitHub installation is suspended", 412, requestId, { reason: "suspended" });
      }
      const jwt = await mintAppJwt(env.GITHUB_APP_ID!, env.GITHUB_APP_PRIVATE_KEY!, Date.now());
      if (!jwt) return errorResponse("internal_error", "Token minting unavailable", 503, requestId);
      const minted = await createInstallationToken(jwt, installation.value.installationId, deps?.fetchImpl);
      if (!minted) return errorResponse("internal_error", "GitHub did not issue a token", 502, requestId);
      return successResponse({ token: minted.token, expiresAt: minted.expiresAt, installationId: installation.value.installationId }, requestId, 201);
    });
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}
