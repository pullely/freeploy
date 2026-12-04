// DP-246: the Freeploy GitHub App as a Git source. One platform App, connected per org in integrations-worker; here each
// active connection is mirrored as a GitHub App source (synced from GET /v1/internal/organizations/{org}/github/connections
// over INTEGRATIONS_WORKER), and every GitHub call of that source — the repository picker, branches, the clone, a pull
// request comment — is authorized by an installation token minted by integrations-worker (POST …/installation-token),
// never by a JWT signed here. A fake integrations-worker and a fake GitHub; the SQL is tested in tests/db.
import type { Env } from "@deploy-core-worker/env";
import { handleSources, type SourceRunner } from "@deploy-core-worker/handlers/sources";
import type { SourceStore } from "@deploy-core-worker/sources/service";
import { githubApi, githubInstallationToken, InstallationTokens, type GithubAppCredentials, type SourceHttp } from "@deploy-core-worker/sources/github";
import { bindPlatformGithub, mintPlatformInstallationToken, PLATFORM_GITHUB_MESSAGES, type PlatformGithubConnection } from "@deploy-core-worker/sources/platform-github";
import { syncPlatformGithubSources, platformAppFacts, type PlatformSourceStore } from "@deploy-core-worker/sources/platform-sync";
import { sendPullRequestComment } from "@deploy-core-worker/sources/pr-comments";
import type { DeployGithubAppRow, PlatformGithubAppFacts, PlatformGithubSourceRow } from "@saas/db/deploy";

const ORG = "org_" + "0".repeat(31) + "a";
const ORG_UUID = "00000000-0000-0000-0000-00000000000a";
const CONN = "33333333-3333-4333-8333-333333333333";
const CONN2 = "44444444-4444-4444-8444-444444444444";
const actor = { subjectId: "usr_1", subjectType: "user" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetcher = (handler: (req: Request) => Promise<Response> | Response): Fetcher => ({ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) }) as unknown as Fetcher;

const APP_INFO = { appId: 4242, slug: "freeploy-stage", htmlUrl: "https://github.com", apiUrl: "https://api.github.com", configured: true };
const connection = (over: Partial<PlatformGithubConnection> = {}): PlatformGithubConnection => ({
  id: CONN,
  publicId: `int_${CONN.replace(/-/g, "")}`,
  status: "active",
  displayName: "acme",
  accountLogin: "acme",
  accountType: "Organization",
  installationId: 9912345,
  repositorySelection: "selected",
  permissions: { contents: "read", metadata: "read", pull_requests: "write", deployments: "write", organization_self_hosted_runners: "write", actions: "read" },
  suspendedAt: null,
  ...over,
});

/** A fake integrations-worker: the org's connections, and the token mint (recorded; the token is per call). */
function fakeIntegrations(opts: { connections?: PlatformGithubConnection[]; mint?: (body: { connectionId: string }) => Response } = {}) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  let minted = 0;
  const worker = fetcher(async (req) => {
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json() : null;
    calls.push({ method: req.method, path: url.pathname, body });
    if (req.method === "GET" && url.pathname === `/v1/internal/organizations/${encodeURIComponent(ORG)}/github/connections`) return json({ data: { app: APP_INFO, connections: opts.connections ?? [connection()] } });
    if (req.method === "POST" && url.pathname.endsWith("/github/installation-token")) {
      if (opts.mint) return opts.mint(body as { connectionId: string });
      minted++;
      return json({ data: { token: `ghs_platform_${minted}`, expiresAt: "2026-11-20T11:00:00Z", installationId: 9912345 } }, 201);
    }
    return json({ error: { code: "not_found" } }, 404);
  });
  return { worker, calls };
}

/** A GitHub that records each request's Authorization and answers what the test scripts. */
function fakeGithub(routes: Record<string, () => Response>) {
  const requests: Array<{ method: string; url: string; auth: string }> = [];
  const http: SourceHttp = {
    now: () => new Date("2026-11-20T10:11:12Z"),
    sleep: async () => undefined,
    fetch: async (url, init) => {
      requests.push({ method: init.method, url, auth: init.headers.Authorization ?? "" });
      for (const [pattern, answer] of Object.entries(routes)) if (new RegExp(pattern).test(`${init.method} ${url}`)) return answer();
      return json({ message: "Not Found" }, 404);
    },
  };
  return { http, requests };
}

/** The org's GitHub App rows and their platform links, in memory. */
class Rows {
  apps: DeployGithubAppRow[] = [];
  links: PlatformGithubSourceRow[] = [];
  private next = 1;
  row(over: Partial<DeployGithubAppRow>): DeployGithubAppRow {
    const row = {
      id: this.next++, uuid: `u${this.next}`, name: "x", organization: null, api_url: "https://api.github.com", html_url: "https://github.com", custom_user: "git", custom_port: 22,
      app_id: null, installation_id: null, installation_account: null, client_id: null, client_secret: null, webhook_secret: null, is_system_wide: false, is_public: false,
      private_key_id: null, contents: null, metadata: null, pull_requests: null, administration: null, deployments: null, organization_self_hosted_runners: null, actions: null,
      webhook_events: null, runner_group_id: null, created_at: null, updated_at: null, ...over,
    } as DeployGithubAppRow;
    this.apps.push(row);
    return row;
  }
  apply(id: string | number, f: PlatformGithubAppFacts) {
    Object.assign(this.apps.find((a) => a.id === id)!, {
      organization: f.organization, api_url: f.apiUrl, html_url: f.htmlUrl, app_id: f.appId, installation_id: f.installationId, installation_account: f.installationAccount,
      contents: f.contents, metadata: f.metadata, pull_requests: f.pullRequests, administration: f.administration, deployments: f.deployments,
      organization_self_hosted_runners: f.organizationSelfHostedRunners, actions: f.actions,
    });
  }
  platform(): PlatformSourceStore {
    return {
      links: async () => [...this.links],
      app: async (id) => this.apps.find((a) => a.id === id) ?? null,
      insert: async (uuid, connectionId, f) => {
        const row = this.row({ uuid, name: f.name });
        this.apply(row.id, f);
        this.links.push({ org_id: ORG_UUID, github_app_id: row.id, integration_connection_id: connectionId });
        return row;
      },
      link: async (id, connectionId) => {
        const l = this.links.find((x) => x.github_app_id === id);
        if (l) l.integration_connection_id = connectionId;
        else this.links.push({ org_id: ORG_UUID, github_app_id: id, integration_connection_id: connectionId });
      },
      update: async (id, f) => this.apply(id, f),
      clear: async (id) => void (this.apps.find((a) => a.id === id)!.installation_id = null),
    };
  }
  store(): SourceStore {
    return {
      list: async () =>
        [...this.apps]
          .sort((a, b) => Number(this.links.some((l) => l.github_app_id === b.id)) - Number(this.links.some((l) => l.github_app_id === a.id)))
          .map((a) => ({ kind: "github" as const, uuid: a.uuid, name: a.name, account: a.installation_account ?? a.organization, connected: a.app_id !== null && a.installation_id !== null, html_url: a.html_url, registered: a.app_id !== null, platform: this.links.some((l) => l.github_app_id === a.id) })),
      findByUuid: async (uuid: string) => this.apps.find((a) => a.uuid === uuid) ?? null,
      findById: async (id: string | number) => this.apps.find((a) => a.id === id) ?? null,
      privateKey: async () => null,
      privateKeys: async () => [],
      applications: async () => [],
      hasLiveRunners: async () => false,
      update: async (id: string | number, changes: Record<string, unknown>) => Object.assign(this.apps.find((a) => a.id === id)!, changes),
      delete: async () => true,
      platformSource: async (id: string | number) => this.links.find((l) => l.github_app_id === id) ?? null,
      platform: this.platform(),
    } as unknown as SourceStore;
  }
}

function setup(opts: { connections?: PlatformGithubConnection[]; github?: Record<string, () => Response>; mint?: (body: { connectionId: string }) => Response } = {}) {
  const rows = new Rows();
  const integrations = fakeIntegrations(opts);
  bindPlatformGithub({ INTEGRATIONS_WORKER: integrations.worker });
  const github = fakeGithub(opts.github ?? {});
  const env: Env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: "k",
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(() => json({ data: { decision: "allow", allow: true } })),
    INTEGRATIONS_WORKER: integrations.worker,
  };
  const runner: SourceRunner = async (_env, _orgId, org, http, fn) =>
    fn({ store: rows.store(), cipher: () => ({ encrypt: async (p: string) => p, decrypt: async (s: string) => s }), http, org, stateSecret: "s", resolve: async () => ["140.82.112.3"] });
  const call = async (method: string, path = "", body?: unknown) => {
    const init: RequestInit = { method };
    if (body !== undefined) init.body = JSON.stringify(body);
    const segments = path.split("?")[0]!.split("/").filter(Boolean);
    const res = await handleSources(env, "req_1", actor, ORG_UUID, ORG, segments, new Request(`https://x/v1/organizations/${ORG}/deploy/sources${path ? `/${path}` : ""}`, init), { runner, http: github.http });
    return { status: res.status, body: (await res.json()) as { data?: Record<string, unknown>; error?: { message: string } } };
  };
  return { rows, integrations, github, call };
}

afterEach(() => bindPlatformGithub({}));

describe("the org's connection appears as a GitHub source, first in the list", () => {
  it("lists the Freeploy GitHub App source with no manifest, key or per-team App", async () => {
    const t = setup();
    t.rows.row({ uuid: "own", name: "team-app" });
    const r = await t.call("GET");
    expect(r.status).toBe(200);
    expect(r.body.data!.sources).toEqual([
      { kind: "github", uuid: expect.any(String), name: "Freeploy GitHub App (acme)", provider: "GitHub", account: "acme", connected: true, htmlUrl: "https://github.com", registered: true, platform: true },
      { kind: "github", uuid: "own", name: "team-app", provider: "GitHub", account: null, connected: false, htmlUrl: "https://github.com", registered: false, platform: false },
    ]);
    const platform = t.rows.apps.find((a) => a.name.startsWith("Freeploy"))!;
    expect(platform).toMatchObject({ app_id: 4242, installation_id: 9912345, installation_account: "acme", organization: "acme", private_key_id: null, webhook_secret: null, deployments: "write", pull_requests: "write", organization_self_hosted_runners: "write" });
    expect(t.rows.links).toEqual([{ org_id: ORG_UUID, github_app_id: platform.id, integration_connection_id: CONN }]);
    // Listing again changes nothing.
    await t.call("GET");
    expect(t.rows.apps).toHaveLength(2);
  });

  it("a source's page names its connection and the installation's settings on GitHub; no manifest state, no install URL", async () => {
    const t = setup();
    await t.call("GET");
    const uuid = t.rows.apps[0]!.uuid;
    const r = await t.call("GET", `github/${uuid}`);
    expect(r.body.data).toMatchObject({
      isConnected: true,
      manifestState: null,
      installationUrl: null,
      platform: { connectionId: `int_${CONN.replace(/-/g, "")}`, state: "connected", installationSettingsUrl: "https://github.com/organizations/acme/settings/installations/9912345" },
      settingsUrl: "https://github.com/organizations/acme/settings/installations/9912345",
    });
  });

  it("DP-270: a suspension or an uninstall on GitHub shows on the source's page at once (the connection's state)", async () => {
    const connections = [connection()];
    const t = setup({ connections });
    await t.call("GET");
    const uuid = t.rows.apps[0]!.uuid;
    connections[0] = { ...connection(), status: "suspended" };
    const suspended = await t.call("GET", `github/${uuid}`);
    expect(suspended.body.data).toMatchObject({ isConnected: false, platform: { state: "suspended" } });
    connections.length = 0;
    const gone = await t.call("GET", `github/${uuid}`);
    expect(gone.body.data).toMatchObject({ isConnected: false, platform: { state: "disconnected" } });
    connections.push(connection());
    const back = await t.call("GET", `github/${uuid}`);
    expect(back.body.data).toMatchObject({ isConnected: true, platform: { state: "connected" } });
  });

  it("refuses what only a team's own App can do: the form, the manifest, a manual setup, Sync name, delete", async () => {
    const t = setup();
    await t.call("GET");
    const uuid = t.rows.apps[0]!.uuid;
    for (const [method, path, body] of [
      ["PATCH", `github/${uuid}`, { name: "x" }],
      ["DELETE", `github/${uuid}`, undefined],
      ["POST", `github/${uuid}/manual`, undefined],
      ["POST", `github/${uuid}/sync-name`, { appId: 1, privateKeyId: 1 }],
    ] as const) {
      const r = await t.call(method, path, body);
      expect(r.status).toBe(403);
      expect(r.body.error!.message).toBe(PLATFORM_GITHUB_MESSAGES.managed);
    }
    expect(t.rows.apps[0]!.name).toBe("Freeploy GitHub App (acme)");
  });
});

describe("repositories and branches come through an installation token minted by integrations-worker", () => {
  it("lists the installation's repositories and a repository's branches with the minted token, never signing a JWT", async () => {
    const t = setup({
      github: {
        "/installation/repositories\\?per_page=100&page=1$": () => json({ total_count: 1, repositories: [{ id: 7, name: "web", full_name: "acme/web", owner: { login: "acme" }, default_branch: "main" }] }),
        "/repos/acme/web/branches\\?per_page=100&page=1$": () => json([{ name: "dev" }, { name: "main" }]),
      },
    });
    await t.call("GET");
    const uuid = t.rows.apps[0]!.uuid;
    const repos = await t.call("GET", `github/${uuid}/repositories`);
    expect(repos.body.data).toEqual({ repositories: [{ id: 7, name: "web", full_name: "acme/web", owner: { login: "acme" }, default_branch: "main" }], total_count: 1 });
    const branches = await t.call("GET", `github/${uuid}/repositories/acme/web/branches`);
    expect(branches.body.data).toEqual({ branches: ["main", "dev"], selected: "main" });
    // Every GitHub request carried a minted installation token; none went to /app/… with a JWT.
    expect(t.github.requests.every((r) => /^Bearer ghs_platform_\d+$/.test(r.auth))).toBe(true);
    expect(t.github.requests.some((r) => r.url.includes("/app/installations/"))).toBe(false);
    const mints = t.integrations.calls.filter((c) => c.path.endsWith("/installation-token"));
    expect(mints.length).toBeGreaterThan(0);
    expect(mints.every((c) => c.path === `/v1/internal/organizations/${ORG_UUID}/github/installation-token` && (c.body as { connectionId: string }).connectionId === CONN)).toBe(true);
  });

  it("Test connection mints a token; a refusal says why", async () => {
    const ok = setup();
    await ok.call("GET");
    expect((await ok.call("POST", `github/${ok.rows.apps[0]!.uuid}/test`)).body.data).toEqual({ message: "Connection successful! Authenticated as GitHub App: Freeploy GitHub App (acme)" });
    const refused = setup({ mint: () => json({ error: { code: "precondition_failed", details: { reason: "revoked" } } }, 412) });
    await refused.call("GET");
    const r = await refused.call("POST", `github/${refused.rows.apps[0]!.uuid}/test`);
    expect(r.body.error!.message).toBe(`Connection failed: Failed to get installation token for Freeploy GitHub App (acme) with error: ${PLATFORM_GITHUB_MESSAGES.uninstalled}`);
  });
});

describe("the installation token, inside the step that uses it", () => {
  const platformCredentials: GithubAppCredentials = { name: "Freeploy GitHub App (acme)", organization: "acme", api_url: "https://api.github.com", html_url: "https://github.com", app_id: 4242, installation_id: 9912345, is_public: false, privateKey: null, platform: { orgId: ORG_UUID, connectionId: CONN } };

  it("is minted per call by integrations-worker for the source's connection", async () => {
    const t = fakeIntegrations();
    expect(await mintPlatformInstallationToken({ orgId: ORG_UUID, connectionId: CONN }, t.worker)).toBe("ghs_platform_1");
    expect(await mintPlatformInstallationToken({ orgId: ORG_UUID, connectionId: CONN }, t.worker)).toBe("ghs_platform_2");
    expect(t.calls.map((c) => c.body)).toEqual([{ connectionId: CONN }, { connectionId: CONN }]);
  });

  it("maps integrations-worker's refusals to messages, and never to a token", async () => {
    const answer = (status: number, reason?: string) => fakeIntegrations({ mint: () => json({ error: { code: "x", details: reason ? { reason } : {} } }, status) }).worker;
    await expect(mintPlatformInstallationToken({ orgId: ORG_UUID, connectionId: CONN }, answer(412, "not_configured"))).rejects.toThrow(PLATFORM_GITHUB_MESSAGES.notConfigured);
    await expect(mintPlatformInstallationToken({ orgId: ORG_UUID, connectionId: CONN }, answer(412, "suspended"))).rejects.toThrow(PLATFORM_GITHUB_MESSAGES.suspended);
    // DP-270: an uninstall on GitHub (or a disconnect) says so; any other inactive state keeps the general message.
    await expect(mintPlatformInstallationToken({ orgId: ORG_UUID, connectionId: CONN }, answer(412, "revoked"))).rejects.toThrow(PLATFORM_GITHUB_MESSAGES.uninstalled);
    await expect(mintPlatformInstallationToken({ orgId: ORG_UUID, connectionId: CONN }, answer(412, "pending"))).rejects.toThrow(PLATFORM_GITHUB_MESSAGES.notActive);
    await expect(mintPlatformInstallationToken({ orgId: ORG_UUID, connectionId: CONN }, answer(404))).rejects.toThrow(PLATFORM_GITHUB_MESSAGES.notFound);
    await expect(mintPlatformInstallationToken({ orgId: ORG_UUID, connectionId: CONN }, null)).rejects.toThrow(PLATFORM_GITHUB_MESSAGES.unavailable);
  });

  it("githubInstallationToken() asks the bound integrations-worker for a platform source (the clone's token)", async () => {
    const t = fakeIntegrations();
    bindPlatformGithub({ INTEGRATIONS_WORKER: t.worker });
    const { http, requests } = fakeGithub({});
    expect(await githubInstallationToken(http, platformCredentials)).toBe("ghs_platform_1");
    expect(requests).toEqual([]);
  });

  it("a pull request comment on a platform source is posted with the minted token", async () => {
    const { http, requests } = fakeGithub({ "POST .*/issues/12/comments$": () => json({ id: 555 }, 201) });
    const platformHttp: SourceHttp = { ...http, platformToken: async (ref) => `ghs_for_${ref.connectionId.slice(0, 4)}` };
    const saved: string[] = [];
    const result = await sendPullRequestComment(
      { github: { http: platformHttp, tokens: new InstallationTokens(platformHttp) }, baseUrl: "https://app.freeploy.io", now: () => new Date("2026-11-20T10:00:00Z"), saveCommentId: async (id) => void saved.push(id) },
      { name: "web", uuid: "app1", project_uuid: "p", environment_uuid: "e", build_pack: "nixpacks", git_repository: "acme/web" },
      { pull_request_id: 12, fqdn: "https://12.web.example.com", docker_compose_domains: null, pull_request_issue_comment_id: null },
      platformCredentials,
      "in_progress",
      "dep1",
    );
    expect(result).toBe("created");
    expect(saved).toEqual(["555"]);
    expect(requests.map((r) => r.auth)).toEqual(["Bearer ghs_for_3333"]);
  });

  it("githubApi() for a platform source never signs a JWT", async () => {
    const { http, requests } = fakeGithub({ "GET .*/repos/acme/web$": () => json({ id: 7 }) });
    const platformHttp: SourceHttp = { ...http, platformToken: async () => "ghs_x" };
    expect((await githubApi(platformHttp, new InstallationTokens(platformHttp), platformCredentials, "repos/acme/web")).data).toEqual({ id: 7 });
    expect(requests).toEqual([{ method: "GET", url: "https://api.github.com/repos/acme/web", auth: "Bearer ghs_x" }]);
  });
});

describe("the sync keeps the sources in step with the connections", () => {
  it("inserts, updates, relinks a reconnect of the same account, clears a connection that is gone, and never deletes", async () => {
    const rows = new Rows();
    const store = rows.platform();
    expect(await syncPlatformGithubSources(store, { app: APP_INFO, connections: [connection()] })).toEqual({ inserted: 1, relinked: 0, cleared: 0 });
    const id = rows.apps[0]!.id;
    // The installation's permissions changed on GitHub.
    await syncPlatformGithubSources(store, { app: APP_INFO, connections: [connection({ permissions: { contents: "read" } })] });
    expect(rows.apps[0]).toMatchObject({ deployments: null, contents: "read" });
    // Revoked: the source stays (applications use it) without an installation.
    expect(await syncPlatformGithubSources(store, { app: APP_INFO, connections: [connection({ status: "revoked" })] })).toEqual({ inserted: 0, relinked: 0, cleared: 1 });
    expect(rows.apps[0]!.installation_id).toBeNull();
    // Reconnecting the same account relinks that source to the new connection.
    expect(await syncPlatformGithubSources(store, { app: APP_INFO, connections: [connection({ id: CONN2, installationId: 777 })] })).toEqual({ inserted: 0, relinked: 1, cleared: 0 });
    expect(rows.apps).toHaveLength(1);
    expect(rows.apps[0]).toMatchObject({ id, installation_id: 777 });
    expect(rows.links).toEqual([{ org_id: ORG_UUID, github_app_id: id, integration_connection_id: CONN2 }]);
    // Another account is another source.
    await syncPlatformGithubSources(store, { app: APP_INFO, connections: [connection({ id: CONN2, installationId: 777 }), connection({ id: CONN, accountLogin: "jane", accountType: "User", installationId: 888 })] });
    expect(rows.apps.map((a) => [a.name, a.organization])).toEqual([
      ["Freeploy GitHub App (acme)", "acme"],
      ["Freeploy GitHub App (jane)", null],
    ]);
  });

  it("an unreachable integrations-worker changes nothing; a suspended installation is not usable", async () => {
    const rows = new Rows();
    expect(await syncPlatformGithubSources(rows.platform(), null)).toEqual({ inserted: 0, relinked: 0, cleared: 0 });
    expect(await syncPlatformGithubSources(rows.platform(), { app: APP_INFO, connections: [connection({ suspendedAt: "2026-11-20T00:00:00Z" })] })).toEqual({ inserted: 0, relinked: 0, cleared: 0 });
    expect(platformAppFacts(APP_INFO, connection({ permissions: { deployments: "admin", contents: "nope" } }))).toMatchObject({ deployments: "admin", contents: null });
  });
});
