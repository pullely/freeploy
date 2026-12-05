// freeploy-mcp-server MC2 (mc2-config, part C): list_github_apps, list_github_repositories and list_github_branches
// against a real Postgres with the deploy schema and GitHub faked — the cases of
// coollabsio/coolify@91b7e3e:tests/Feature/Mcp/McpReadToolsTest.php for these tools, through deploy-core's
// POST /v1/internal/mcp/{org}/tools/{tool} and respond().
import type { PGlite } from "@electric-sql/pglite";
import { asPlatformAdmin, withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { respond, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { handleMcpTool } from "@deploy-core-worker/mcp/native";
import { bindPlatformGithub } from "@deploy-core-worker/sources/platform-github";
import type { Env } from "@deploy-core-worker/env";
import { deployDatabase, executor } from "./pglite-deploy.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const ORG_A = "org_0000000000004000800000000000000a";
const CONN = "33333333-3333-4333-8333-333333333333";

let db: PGlite;
let ex: TransactionalSqlExecutor;
const admin = async (sql: string, params: unknown[] = []) => asPlatformAdmin(ex, async (tx) => (await tx.execute<{ id: string }>(sql, params)).rows);

interface AppRow {
  uuid: string;
  name: string;
  org?: string;
  isPublic?: boolean;
  appId?: number | null;
  installationId?: number | null;
  privateKeyId?: number | null;
}
async function githubApp(a: AppRow): Promise<string> {
  const rows = await admin(
    `INSERT INTO deploy.github_apps (uuid, name, api_url, html_url, app_id, installation_id, private_key_id, client_id, client_secret, webhook_secret, is_public, org_id)
     VALUES ($1, $2, 'https://api.github.com', 'https://github.com', $3, $4, $5, 'client-id', 'super-client-secret', 'super-webhook-secret', $6, $7) RETURNING id`,
    [a.uuid, a.name, a.appId ?? null, a.installationId ?? null, a.privateKeyId ?? null, a.isPublic ?? false, a.org ?? A],
  );
  return String(rows[0]!.id);
}

/** GitHub as Http::fake() answers it: the first route whose pattern fits "METHOD URL", else a 404; every request recorded. */
function github(routes: Record<string, () => Response>) {
  const requests: Array<{ method: string; url: string; authorization: string | null }> = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    requests.push({ method, url, authorization: new Headers(init?.headers).get("authorization") });
    for (const [pattern, answer] of Object.entries(routes)) if (new RegExp(pattern).test(`${method} ${url}`)) return answer();
    return Response.json({ message: "Not Found" }, { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
}, 120_000);
afterAll(async () => db?.close());
beforeEach(async () => {
  await ex.execute("TRUNCATE deploy.github_apps, deploy.platform_github_sources");
});
afterEach(() => bindPlatformGithub({}));

const env = { ENVIRONMENT: "test" } as Env;
const runner = <T>(_env: Env, orgId: string, fn: (tx: never) => Promise<T>) => withOrg(ex, orgId, fn as never);

async function run(tool: string, args: Record<string, unknown> = {}, fetch?: typeof globalThis.fetch): Promise<NativeToolResult> {
  const req = new Request(`https://deploy-core.internal/v1/internal/mcp/${ORG_A}/tools/${tool}`, { method: "POST", body: JSON.stringify({ args, can_read_sensitive: false, abilities: ["read"] }) });
  const unexpected = (async (input: RequestInfo | URL) => Promise.reject(new Error(`no GitHub request expected: ${String(input)}`))) as typeof globalThis.fetch;
  const res = await handleMcpTool(req, env, A, ORG_A, tool, runner as never, { providers: { fetch: fetch ?? unexpected, sleep: async () => undefined } });
  expect(res.status).toBe(200);
  return (await res.json()) as NativeToolResult;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function body(tool: string, args: Record<string, unknown> = {}, fetch?: typeof globalThis.fetch): Promise<Record<string, any>> {
  const r = await run(tool, args, fetch);
  if (!r.ok) throw new Error(`${tool}: ${r.error}`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return JSON.parse(respond(r.data, r.actions ?? [], r.pagination ?? null).text) as Record<string, any>;
}
const errorOf = async (tool: string, args: Record<string, unknown>, fetch?: typeof globalThis.fetch) => {
  const r = await run(tool, args, fetch);
  return r.ok ? null : r.error;
};

describe("list_github_apps", () => {
  it("is team scoped and scrubs secrets", async () => {
    await githubApp({ uuid: "app-mine", name: "Mine", appId: 1, installationId: 1 });
    await githubApp({ uuid: "app-theirs", name: "Theirs", org: B, appId: 2, installationId: 2 });
    const b = await body("list_github_apps");
    expect(b.data).toEqual([{ uuid: "app-mine", name: "Mine", organization: null, api_url: "https://api.github.com", html_url: "https://github.com", is_system_wide: false, is_public: false, type: "github" }]);
    const raw = JSON.stringify(b);
    expect(raw).not.toContain("Theirs");
    expect(raw).not.toContain("super-client-secret");
    expect(raw).not.toContain("super-webhook-secret");
  });

  it("orders by name and pages", async () => {
    for (const name of ["Charlie", "Alpha", "Bravo"]) await githubApp({ uuid: `app-${name}`, name });
    const page1 = await body("list_github_apps", { per_page: 2 });
    expect(page1.data.map((a: { name: string }) => a.name)).toEqual(["Alpha", "Bravo"]);
    expect(page1._pagination).toMatchObject({ total: 3, next: { tool: "list_github_apps", args: { page: 2, per_page: 2 } } });
    expect((await body("list_github_apps", { page: 2, per_page: 2 })).data.map((a: { name: string }) => a.name)).toEqual(["Charlie"]);
  });
});

describe("list_github_repositories", () => {
  it("rejects public github sources cleanly", async () => {
    await githubApp({ uuid: "github-public-test", name: "Public Source", isPublic: true });
    const error = await errorOf("list_github_repositories", { github_app_uuid: "github-public-test" });
    expect(error).toContain("public or missing app installation credentials");
    expect(error).not.toContain("private_key");
  });

  it("validates its argument and is team scoped", async () => {
    expect(await errorOf("list_github_repositories", {})).toBe("github_app_uuid argument is required.");
    await githubApp({ uuid: "app-theirs", name: "Theirs", org: B, appId: 2, installationId: 2, privateKeyId: 9 });
    expect(await errorOf("list_github_repositories", { github_app_uuid: "app-theirs" })).toBe("GitHub app [app-theirs] not found.");
  });

  it("lists every page of the installation's repositories with an installation token", async () => {
    const id = await githubApp({ uuid: "app-mine", name: "Mine", appId: 1, installationId: 7, privateKeyId: 3 });
    await admin("INSERT INTO deploy.platform_github_sources (org_id, github_app_id, integration_connection_id) VALUES ($1, $2, $3)", [A, id, CONN]);
    bindPlatformGithub({ INTEGRATIONS_WORKER: { fetch: async () => new Response(JSON.stringify({ data: { token: "ghs_platform", expiresAt: "2026-01-01T01:00:00Z" } }), { status: 201 }) } });
    const repo = (n: number) => ({ id: n, name: `repo-${n}`, full_name: `acme/repo-${n}`, private: n % 2 === 0, html_url: `https://github.com/acme/repo-${n}`, default_branch: "main", owner: { login: "acme" } });
    const gh = github({
      "page=1$": () => Response.json({ total_count: 101, repositories: Array.from({ length: 100 }, (_, i) => repo(i + 1)) }),
      "page=2$": () => Response.json({ total_count: 101, repositories: [repo(101)] }),
    });
    const b = await body("list_github_repositories", { github_app_uuid: "app-mine" }, gh.fetch);
    expect(b.data.github_app_uuid).toBe("app-mine");
    expect(b.data.repositories).toHaveLength(101);
    expect(b.data.repositories[0]).toEqual({ id: 1, name: "repo-1", full_name: "acme/repo-1", private: false, html_url: "https://github.com/acme/repo-1", default_branch: "main" });
    expect(gh.requests.map((r) => `${r.method} ${r.url} ${r.authorization}`)).toEqual([
      "GET https://api.github.com/installation/repositories?per_page=100&page=1 Bearer ghs_platform",
      "GET https://api.github.com/installation/repositories?per_page=100&page=2 Bearer ghs_platform",
    ]);
  });

  it("answers GitHub's refusal with Coolify's hint, and a failed token as Failed to load repositories", async () => {
    const id = await githubApp({ uuid: "app-mine", name: "Mine", appId: 1, installationId: 7, privateKeyId: 3 });
    await admin("INSERT INTO deploy.platform_github_sources (org_id, github_app_id, integration_connection_id) VALUES ($1, $2, $3)", [A, id, CONN]);
    bindPlatformGithub({ INTEGRATIONS_WORKER: { fetch: async () => new Response(JSON.stringify({ data: { token: "ghs_platform", expiresAt: "2026-01-01T01:00:00Z" } }), { status: 201 }) } });
    const forbidden = github({ repositories: () => Response.json({ message: "Bad credentials" }, { status: 401 }) });
    expect(await errorOf("list_github_repositories", { github_app_uuid: "app-mine" }, forbidden.fetch)).toBe("GitHub app credentials/installation invalid or missing permissions. (HTTP 401)");
    const down = github({ repositories: () => Response.json({}, { status: 502 }) });
    expect(await errorOf("list_github_repositories", { github_app_uuid: "app-mine" }, down.fetch)).toBe("GitHub API request failed. (HTTP 502)");
    expect(down.requests).toHaveLength(1);

    bindPlatformGithub({ INTEGRATIONS_WORKER: { fetch: async () => Response.json({ message: "no connection" }, { status: 404 }) } });
    expect(await errorOf("list_github_repositories", { github_app_uuid: "app-mine" })).toMatch(/^Failed to load repositories: Failed to get installation token for Mine with error: /);
  });
});

describe("list_github_branches", () => {
  it("uses anonymous github api for public sources", async () => {
    await githubApp({ uuid: "github-public-branches", name: "Public Source", isPublic: true });
    const gh = github({
      "/repos/coollabsio/coolify/branches": () =>
        Response.json([
          { name: "v4.x", protected: true, commit: { sha: "abc123" } },
          { name: "next", protected: false, commit: { sha: "def456" } },
        ]),
    });
    const b = await body("list_github_branches", { github_app_uuid: "github-public-branches", owner: "coollabsio", repo: "coolify" }, gh.fetch);
    expect(b.data).toEqual({
      github_app_uuid: "github-public-branches",
      owner: "coollabsio",
      repo: "coolify",
      branches: [
        { name: "v4.x", protected: true, commit_sha: "abc123" },
        { name: "next", protected: false, commit_sha: "def456" },
      ],
    });
    expect(gh.requests).toEqual([{ method: "GET", url: "https://api.github.com/repos/coollabsio/coolify/branches?per_page=100&page=1", authorization: null }]);
  });

  it("rejects private apps missing installation credentials", async () => {
    await githubApp({ uuid: "github-private-incomplete", name: "Incomplete Private App" });
    const error = await errorOf("list_github_branches", { github_app_uuid: "github-private-incomplete", owner: "coollabsio", repo: "coolify" });
    expect(error).toContain("missing installation credentials");
    expect(error).not.toContain("private_key");
  });

  it("rejects owner or repo path segment injection", async () => {
    await githubApp({ uuid: "github-public-path-check", name: "Public Source Path Check", isPublic: true });
    expect(await errorOf("list_github_branches", { github_app_uuid: "github-public-path-check", owner: "cool/../labs", repo: "coolify" })).toContain("valid GitHub login");
    expect(await errorOf("list_github_branches", { github_app_uuid: "github-public-path-check", owner: "coollabsio", repo: "coolify/extra" })).toContain("valid GitHub repository");
  });

  it("validates its arguments in order, and answers a rate limit and a missing repository", async () => {
    expect(await errorOf("list_github_branches", { owner: "a", repo: "b" })).toBe("github_app_uuid argument is required.");
    expect(await errorOf("list_github_branches", { github_app_uuid: "x", repo: "b" })).toBe("owner argument is required.");
    expect(await errorOf("list_github_branches", { github_app_uuid: "x", owner: "a" })).toBe("repo argument is required.");
    expect(await errorOf("list_github_branches", { github_app_uuid: "x", owner: "a", repo: "b" })).toBe("GitHub app [x] not found.");
    await githubApp({ uuid: "pub", name: "Public", isPublic: true });
    const limited = github({ branches: () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "1767225600", "X-GitHub-Request-Id": "ABC" } }) });
    expect(await errorOf("list_github_branches", { github_app_uuid: "pub", owner: "a", repo: "b" }, limited.fetch)).toBe(
      "GitHub API rate limit exceeded. Try again after 2026-01-01 00:00:00 UTC. See https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api. GitHub request ID: ABC.",
    );
    expect(await errorOf("list_github_branches", { github_app_uuid: "pub", owner: "a", repo: "b" }, github({}).fetch)).toBe("Repository not found or not accessible to this GitHub app. (HTTP 404)");
  });
});
