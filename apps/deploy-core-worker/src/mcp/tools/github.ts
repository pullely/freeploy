// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListGithubApps,ListGithubRepositories,ListGithubBranches}.php,
// app/Models/GithubApp.php (type) and bootstrap/helpers/github.php (generateGithubInstallationToken,
// githubRateLimitMessage) (Apache-2.0), modified.
//
// freeploy-mcp-server MC2 (mc2-config, part C): the org's GitHub Apps (never a secret), and through one of them the
// installation's repositories and a repository's branches. GithubApp::where(team_id)->orWhere(is_system_wide) is the
// org's rows within withOrg(): Freeploy has no system-wide App. GitHub is asked as Http::GitHub($api_url, $token)
// ->timeout(20)->get(…) asks it: no retry, and a dropped connection is the tool's "Failed to load …" error.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { paginationArgs, paginationMeta, scrubSensitive, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import type { ApiRow } from "@saas/db/deploy";
import { rowsOf } from "../../api-v1/context.js";
import { rowValue } from "../../api-v1/models.js";
import { providerSend, type ProviderResponse } from "../../api-v1/cloud-providers.js";
import { githubInstallationTokenOf } from "../../api-v1/github-repositories.js";
import { githubRateLimitMessage, USER_AGENT } from "../../sources/github.js";
import type { NativeTool, NativeToolContext } from "../native.js";

const fail = (error: string, context?: Record<string, unknown>): NativeToolResult => ({ ok: false, error, ...(context ? { context } : {}) });
const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
/** filled() / blank() of a column. */
const filled = (v: unknown) => v !== null && v !== undefined && String(v).trim() !== "";

/** ->timeout(20) */
const TIMEOUT_MS = 20_000;
const MAX_PAGES = 20;

// ── list_github_apps ─────────────────────────────────────────────────────────

/** ListGithubApps::handle(): ordered by name, paged; the secrets are not among the fields. */
export const listGithubApps: NativeTool = async (tx, _c, args) => {
  const page = paginationArgs(args);
  const total = Number((await tx.execute<{ n: string }>("SELECT count(*) AS n FROM deploy.github_apps")).rows[0]!.n);
  const apps = (
    await tx.execute<{ uuid: string; name: string; organization: string | null; api_url: string; html_url: string; is_system_wide: boolean; is_public: boolean }>(
      "SELECT uuid, name, organization, api_url, html_url, is_system_wide, is_public FROM deploy.github_apps ORDER BY name, id LIMIT $1 OFFSET $2",
      [page.per_page, page.offset],
    )
  ).rows.map((a) =>
    scrubSensitive({
      uuid: a.uuid,
      name: a.name,
      organization: a.organization,
      api_url: a.api_url,
      html_url: a.html_url,
      is_system_wide: Boolean(a.is_system_wide),
      is_public: Boolean(a.is_public),
      // GithubApp::type(): 'github' for a GithubApp (`$app->type ?? 'github_app'`).
      type: "github",
    }),
  );
  return { ok: true, data: apps, pagination: paginationMeta("list_github_apps", page, total) };
};

// ── GitHub ───────────────────────────────────────────────────────────────────

/** GithubApp::query()->where('uuid', $uuid)->where(team or system wide)->first() */
const githubAppByUuid = async (tx: SqlExecutor, uuid: string): Promise<ApiRow | null> => (await rowsOf(tx)("github_apps", "t.uuid = $1", [uuid]))[0] ?? null;

/** Http::GitHub($api_url, $token)->timeout(20)->get($path, $query): the token's headers only for a private App. */
function githubGet(c: NativeToolContext, app: ApiRow, token: string | null, path: string, query: Array<[string, number]>): Promise<ProviderResponse> {
  const headers: Record<string, string> =
    token === null
      ? { Accept: "application/vnd.github.v3+json", "User-Agent": USER_AGENT }
      : { "X-GitHub-Api-Version": "2022-11-28", Accept: "application/vnd.github.v3+json", Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT };
  return providerSend(c.providers, { method: "get", url: `${String(rowValue(app, "api_url")).replace(/\/+$/, "")}${path}`, query, headers, timeoutMs: TIMEOUT_MS });
}

/** $response->json() as plain JavaScript. */
const jsonOf = (r: ProviderResponse): unknown => {
  try {
    return JSON.parse(r.text);
  } catch {
    return null;
  }
};

/** data_get($item, $key) of one decoded JSON item. */
const get = (v: unknown, key: string): unknown => (v !== null && typeof v === "object" && !Array.isArray(v) ? ((v as Record<string, unknown>)[key] ?? null) : null);
/** collect($json): a list's items, an object's values. */
const itemsOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : v !== null && typeof v === "object" ? Object.values(v) : []);

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ── list_github_repositories ─────────────────────────────────────────────────

/** ListGithubRepositories::handle() */
export const listGithubRepositories: NativeTool = async (tx, c, args) => {
  const appUuid = args.github_app_uuid;
  if (!isText(appUuid)) return fail("github_app_uuid argument is required.");
  const app = await githubAppByUuid(tx, appUuid);
  const context = { resource_uuid: appUuid };
  if (!app) return fail(`GitHub app [${appUuid}] not found.`, context);
  // Public (anonymous) GitHub sources have no app credentials / installation.
  if (rowValue(app, "is_public") === true || !filled(rowValue(app, "app_id")) || !filled(rowValue(app, "installation_id")) || !filled(rowValue(app, "private_key_id"))) {
    return fail(
      "This GitHub source is public or missing app installation credentials. list_github_repositories requires a configured GitHub App with installation access. Use list_github_apps to pick a non-public app, or list_github_branches with owner/repo for public repositories.",
      context,
    );
  }
  try {
    const token = await githubInstallationTokenOf(tx, c, app);
    const repositories: unknown[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await githubGet(c, app, token, "/installation/repositories", [
        ["per_page", 100],
        ["page", page],
      ]);
      if (response.status >= 400) {
        const status = response.status;
        const hint = status === 401 || status === 403 ? "GitHub app credentials/installation invalid or missing permissions." : status === 404 ? "GitHub installation or endpoint not found." : "GitHub API request failed.";
        return fail(`${hint} (HTTP ${status})`, context);
      }
      const batch = itemsOf(get(jsonOf(response), "repositories"));
      if (batch.length === 0) break;
      repositories.push(...batch);
      if (batch.length < 100) break;
    }
    const summaries = repositories.map((r) => ({
      id: get(r, "id"),
      name: get(r, "name"),
      full_name: get(r, "full_name"),
      private: get(r, "private"),
      html_url: get(r, "html_url"),
      default_branch: get(r, "default_branch"),
    }));
    return { ok: true, data: { github_app_uuid: appUuid, repositories: summaries }, context };
  } catch (e) {
    return fail(`Failed to load repositories: ${errorMessage(e)}`, context);
  }
};

// ── list_github_branches ─────────────────────────────────────────────────────

/** GitHub owner/repo path segments: letters, digits, underscore, period, hyphen only. */
const GITHUB_PATH_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/** ListGithubBranches::handle() */
export const listGithubBranches: NativeTool = async (tx, c, args) => {
  const { github_app_uuid: appUuid, owner, repo } = args;
  if (!isText(appUuid)) return fail("github_app_uuid argument is required.");
  if (!isText(owner)) return fail("owner argument is required.");
  if (!isText(repo)) return fail("repo argument is required.");
  // GitHub path segments only — reject /, .., spaces, etc. before interpolating into the API path.
  if (!GITHUB_PATH_SEGMENT.test(owner)) return fail("owner must be a valid GitHub login or organization name.");
  if (!GITHUB_PATH_SEGMENT.test(repo)) return fail("repo must be a valid GitHub repository name.");
  const app = await githubAppByUuid(tx, appUuid);
  const context = { resource_uuid: appUuid };
  if (!app) return fail(`GitHub app [${appUuid}] not found.`, context);
  try {
    // Anonymous access only for public sources: a private App without credentials is a configuration error.
    const isPublic = rowValue(app, "is_public") === true;
    const hasInstallationCredentials = filled(rowValue(app, "app_id")) && filled(rowValue(app, "installation_id")) && filled(rowValue(app, "private_key_id"));
    if (!isPublic && !hasInstallationCredentials) {
      return fail("This GitHub app is not public and is missing installation credentials. Configure the app, or use a public GitHub source.", context);
    }
    const token = isPublic ? null : await githubInstallationTokenOf(tx, c, app);
    const branches: unknown[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await githubGet(c, app, token, `/repos/${owner}/${repo}/branches`, [
        ["per_page", 100],
        ["page", page],
      ]);
      if (response.status >= 400) {
        const rateLimit = githubRateLimitMessage(new Response(null, { status: response.status, headers: response.headers }), jsonOf(response), (c.providers.now ?? c.now)());
        if (rateLimit !== null) return fail(rateLimit, context);
        const status = response.status;
        const hint = status === 401 || status === 403 ? "GitHub app credentials/installation invalid or missing permissions." : status === 404 ? "Repository not found or not accessible to this GitHub app." : "GitHub API request failed.";
        return fail(`${hint} (HTTP ${status})`, context);
      }
      const batch = itemsOf(jsonOf(response));
      if (batch.length === 0) break;
      branches.push(...batch);
      if (batch.length < 100) break;
    }
    const summaries = branches.map((b) => ({ name: get(b, "name"), protected: get(b, "protected"), commit_sha: get(get(b, "commit"), "sha") }));
    return { ok: true, data: { github_app_uuid: appUuid, owner, repo, branches: summaries }, context };
  } catch (e) {
    return fail(`Failed to load branches: ${errorMessage(e)}`, context);
  }
};

export const GITHUB_TOOLS: Record<string, NativeTool> = {
  list_github_apps: listGithubApps,
  list_github_repositories: listGithubRepositories,
  list_github_branches: listGithubBranches,
};
