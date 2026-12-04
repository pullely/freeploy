// The Freeploy GitHub App (freeploy-coolify-parity DP6, DP-246) — Freeploy's own, no Coolify origin.
//
// One GitHub App, registered by Freeploy under its GitHub organization and installable on any account or organization;
// the connection to it is per org and lives in integrations-worker (the console's Sources page starts it there: the
// connect, the install on GitHub, the installer's consent). Here each connection of an org is mirrored as a GitHub App
// source (a deploy.github_apps row linked in deploy.platform_github_sources) so the repository picker, the clone,
// previews, pull request comments, GitHub Deployments and runners use it as they use a team's own App.
//
// The one difference is the installation token: a team's App signs a JWT with its own private key; the platform App's
// key is integrations-worker's alone, so the token is asked of integrations-worker over the INTEGRATIONS_WORKER service
// binding (POST /v1/internal/organizations/{org}/github/installation-token), each time a step needs one. It is never
// stored, logged, or returned by a Workflow step: githubInstallationToken() calls mintPlatformInstallationToken() inside
// the step that uses the token.
//
// The binding is per Worker, not per request, so the entry points (fetch, scheduled, each Workflow's run) bind it once
// with bindPlatformGithub(env); tests hand a fetcher in.

/** What a platform source's credentials carry instead of a private key: the connection the token is minted for. */
export interface PlatformGithubRef {
  /** The org's UUID (withOrg's). */
  orgId: string;
  /** integrations.connections.id */
  connectionId: string;
}

export interface IntegrationsFetcher {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

let bound: IntegrationsFetcher | null = null;

/** The Worker's INTEGRATIONS_WORKER binding, for the token mints of this isolate. */
export function bindPlatformGithub(env: { INTEGRATIONS_WORKER?: IntegrationsFetcher | undefined }): void {
  bound = env.INTEGRATIONS_WORKER ?? null;
}

/** The binding bound now (tests and the sync read it). */
export const platformGithubFetcher = (): IntegrationsFetcher | null => bound;

export const PLATFORM_GITHUB_MESSAGES = {
  unavailable: "The Freeploy GitHub App is not reachable from this service.",
  notConfigured: "The Freeploy GitHub App is not configured for this environment yet.",
  notActive: "The Freeploy GitHub App connection of this source is not active. Connect GitHub again from Sources.",
  /** DP-270: the installation was removed on GitHub (or the connection disconnected from Sources). */
  uninstalled: "The Freeploy GitHub App was uninstalled from this GitHub account, or its connection was disconnected. Install it again with Connect GitHub in Sources.",
  /** DP-270: the installation is suspended on GitHub. */
  suspended: "The Freeploy GitHub App installation of this source is suspended on GitHub. Unsuspend it in the GitHub account's installed GitHub Apps settings.",
  notFound: "The Freeploy GitHub App connection of this source was not found. Connect GitHub again from Sources.",
  failed: (status: number) => `The Freeploy GitHub App did not issue an installation token (HTTP ${status}).`,
  managed: "This source is your organization's connection to the Freeploy GitHub App: its installation, repositories and permissions are managed on GitHub, and it is disconnected from Sources.",
} as const;

const INTERNAL_BASE = "https://integrations.internal/v1/internal/organizations";

/**
 * A fresh installation token of the connection, from integrations-worker. Throws an Error with a message for the user
 * (githubInstallationToken() wraps it in Coolify's "Failed to get installation token for … with error: …").
 */
export async function mintPlatformInstallationToken(ref: PlatformGithubRef, fetcher: IntegrationsFetcher | null = bound): Promise<string> {
  if (!fetcher) throw new Error(PLATFORM_GITHUB_MESSAGES.unavailable);
  let res: Response;
  try {
    res = await fetcher.fetch(`${INTERNAL_BASE}/${encodeURIComponent(ref.orgId)}/github/installation-token`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-caller": "deploy-core-worker" },
      body: JSON.stringify({ connectionId: ref.connectionId }),
    });
  } catch {
    throw new Error(PLATFORM_GITHUB_MESSAGES.unavailable);
  }
  if (res.status === 201 || res.status === 200) {
    const body = (await res.json().catch(() => null)) as { data?: { token?: unknown } } | null;
    const token = body?.data?.token;
    if (typeof token === "string" && token !== "") return token;
    throw new Error(PLATFORM_GITHUB_MESSAGES.failed(res.status));
  }
  const reason = ((await res.json().catch(() => null)) as { error?: { details?: { reason?: unknown } } } | null)?.error?.details?.reason;
  if (res.status === 412 && reason === "not_configured") throw new Error(PLATFORM_GITHUB_MESSAGES.notConfigured);
  if (res.status === 412 && reason === "revoked") throw new Error(PLATFORM_GITHUB_MESSAGES.uninstalled);
  if (res.status === 412 && reason === "suspended") throw new Error(PLATFORM_GITHUB_MESSAGES.suspended);
  if (res.status === 412) throw new Error(PLATFORM_GITHUB_MESSAGES.notActive);
  if (res.status === 404) throw new Error(PLATFORM_GITHUB_MESSAGES.notFound);
  throw new Error(PLATFORM_GITHUB_MESSAGES.failed(res.status));
}

/** The platform App's public facts, as integrations-worker reports them. */
export interface PlatformGithubAppInfo {
  appId: number | null;
  slug: string | null;
  htmlUrl: string;
  apiUrl: string;
  configured: boolean;
}

export interface PlatformGithubConnection {
  id: string;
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

/** The org's GitHub connections (GET /v1/internal/organizations/{org}/github/connections); null when unreachable. */
export async function listPlatformGithubConnections(orgId: string, fetcher: IntegrationsFetcher | null = bound): Promise<{ app: PlatformGithubAppInfo; connections: PlatformGithubConnection[] } | null> {
  if (!fetcher) return null;
  try {
    const res = await fetcher.fetch(`${INTERNAL_BASE}/${encodeURIComponent(orgId)}/github/connections`, { method: "GET", headers: { "x-internal-caller": "deploy-core-worker" } });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { app?: PlatformGithubAppInfo; connections?: PlatformGithubConnection[] } };
    if (!body.data?.app || !Array.isArray(body.data.connections)) return null;
    return { app: body.data.app, connections: body.data.connections };
  } catch {
    return null;
  }
}
