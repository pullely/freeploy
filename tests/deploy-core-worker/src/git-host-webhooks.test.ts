// DP-153: the GitLab, Gitea and Bitbucket webhooks and the Git import commands of repositories on those hosts, replayed
// against Coolify's own PHP (fixtures/git-hosts: cases.py writes the signed deliveries, emit.php runs them through
// Coolify's Gitlab, Gitea and Bitbucket controllers and Application::generateGitImportCommands()).
//
// Every delivery goes through Freeploy's receiver twice, over an in-memory store built from the case's rows: with the SSH
// executor and the deployment Workflow, where the answers, the deployments queued (commit, pull request, git type), the
// previews and the cleanups must be Coolify's; and without them, where a queued deployment is Freeploy's "not available
// yet" and a closed preview without deployments goes at once.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DeployApplicationPreviewRow, DeployDeploymentRow, DeployOauthSourceRow, DeployWebhookApplicationRow } from "@saas/db/deploy";
import type { PreviewJobParams } from "@deploy-core-worker/deployments/preview-jobs";
import { WEBHOOK_MESSAGES, type WebhookDeps, type WebhookOrgContext } from "@deploy-core-worker/sources/github-webhook";
import {
  bitbucketManualWebhook,
  giteaAppWebhook,
  giteaManualWebhook,
  gitlabAppWebhook,
  gitlabManualWebhook,
  isPreviewDeploymentRepositoryTrusted,
  isPreviewFromSameRepository,
} from "@deploy-core-worker/sources/git-host-webhooks";
import { handleGitWebhook, webhookResponse } from "@deploy-core-worker/handlers/git-webhooks";
import { InstallationTokens, type SourceHttp } from "@deploy-core-worker/sources/github";
import { fetchesPullRequestRef, gitImportCommand, gitPullRequestEchoCommand, gitSshCommand } from "@deploy-core-worker/deployments/build";
import { convertGitUrl } from "@deploy-core-worker/applications/source";

type Json = Record<string, unknown>;

interface WebhookCase {
  id: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  setup: { servers: Array<{ name: string; functional: boolean; ip?: string }>; applications: Json[]; previews?: Json[]; deployments?: Json[]; gitlabApp?: Json; giteaApp?: Json };
}

interface GoldenWebhook {
  status: number;
  contentType: string;
  retryAfter: string | null;
  body: string;
  previews: Array<{ application: number; pull_request_id: number; pull_request_html_url: string; fqdn: string | null; git_type: string | null; is_same_repository: boolean; deleted: boolean }>;
  deployments: Array<{ application: number; status: string; pull_request_id: number; commit: string; git_type: string | null; is_webhook: boolean }>;
  jobs: Array<[string, number]>;
}

interface GitImportCase {
  id: string;
  application: { git_repository: string; git_branch: string; deployKey?: string; settings: Record<string, boolean> };
  args: { deploymentUuid: string; pullRequestId?: number; gitType?: string; commit?: string };
}

type GoldenGitImport = { ok: true; commands: string | Array<{ command: string; hidden: boolean; skip_command_log: boolean }>; branch: string; fullRepoUrl: string } | { ok: false; error: string };

const dir = join(process.cwd(), "fixtures", "git-hosts");
const cases = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8")) as { gitImports: GitImportCase[]; webhooks: WebhookCase[] };
const goldens = JSON.parse(readFileSync(join(dir, "goldens.json"), "utf8")) as { now: string; gitImports: Record<string, GoldenGitImport>; webhooks: Record<string, GoldenWebhook> };
const NOW = new Date(goldens.now.replace(/\.\d+Z$/, "Z"));
const ORG = "00000000-0000-4000-8000-000000000001";

interface World {
  deps: WebhookDeps;
  previews: DeployApplicationPreviewRow[];
  queued: Array<{ application: number; commit: string | null; pullRequestId: number; gitType: string | null }>;
  started: string[];
  cleanups: PreviewJobParams[];
}

const noHttp: SourceHttp = { now: () => NOW, sleep: async () => undefined, fetch: async () => new Response("{}", { status: 404 }) };

function world(c: WebhookCase, bound: boolean): World {
  const s = c.setup;
  const servers = s.servers.map((server, i) => ({ id: i + 1, name: server.name, ip: server.ip ?? `10.0.0.${i + 2}`, functional: server.functional }));
  const sourceKind = s.gitlabApp ? "gitlab" : s.giteaApp ? "gitea" : null;
  const source = sourceKind
    ? ({ id: 1, uuid: "src", name: sourceKind, webhook_token: sourceKind === "gitlab" ? String(s.gitlabApp!.webhook_token) : null, webhook_secret: sourceKind === "gitea" ? String(s.giteaApp!.webhook_secret) : null } as unknown as DeployOauthSourceRow)
    : null;
  const applications: DeployWebhookApplicationRow[] = s.applications.map((a: Json, i) => {
    const server = servers[Number(a.server ?? 0)]!;
    const settings = (a.settings ?? {}) as Json;
    return {
      id: i + 1,
      uuid: `app${String(i + 1).padStart(22, "0")}`,
      name: String(a.name),
      git_repository: (a.git_repository as string | null) ?? null,
      git_branch: String(a.git_branch ?? "main"),
      watch_paths: (a.watch_paths as string | undefined) ?? null,
      build_pack: String(a.build_pack ?? "nixpacks"),
      fqdn: (a.fqdn as string | null | undefined) ?? null,
      docker_compose_domains: (a.docker_compose_domains as string | undefined) ?? null,
      preview_url_template: "{{pr_id}}.{{domain}}",
      domain_port_overrides: null,
      repository_project_id: (a.repository_project_id as number | undefined) ?? null,
      source_id: a.source === "app" ? 1 : null,
      source_type: a.source === "app" ? (sourceKind === "gitlab" ? "App\\Models\\GitlabApp" : "App\\Models\\GiteaApp") : null,
      manual_webhook_secret_github: null,
      manual_webhook_secret_gitlab: (a.manual_webhook_secret_gitlab as string | undefined) ?? null,
      manual_webhook_secret_bitbucket: (a.manual_webhook_secret_bitbucket as string | undefined) ?? null,
      manual_webhook_secret_gitea: (a.manual_webhook_secret_gitea as string | undefined) ?? null,
      is_auto_deploy_enabled: settings.is_auto_deploy_enabled !== false,
      is_preview_deployments_enabled: settings.is_preview_deployments_enabled === true,
      is_pr_deployments_public_enabled: settings.is_pr_deployments_public_enabled === true,
      destination_id: server.id,
      server_id: server.id,
      server_name: server.name,
      server_ip: server.ip,
      server_wildcard_domain: null,
      server_is_reachable: server.functional,
      server_is_usable: server.functional,
      server_force_disabled: false,
      project_uuid: "prj0000000000000000000001",
      environment_uuid: "env0000000000000000000001",
    };
  });
  let previewId = 0;
  const previews: DeployApplicationPreviewRow[] = (s.previews ?? []).map((p: Json) => ({
    id: ++previewId,
    uuid: `prv${String(previewId).padStart(22, "0")}`,
    application_id: Number(p.application) + 1,
    pull_request_id: Number(p.pull_request_id),
    pull_request_html_url: String(p.pull_request_html_url),
    pull_request_issue_comment_id: null,
    fqdn: null,
    status: "exited",
    git_type: (p.git_type as string | undefined) ?? null,
    docker_compose_domains: null,
    domain_port_overrides: null,
    is_same_repository: false,
    created_at: null,
    updated_at: null,
  }));
  const queued: World["queued"] = [];
  const started: string[] = [];
  const cleanups: PreviewJobParams[] = [];
  const ctx: WebhookOrgContext = {
    orgId: ORG,
    githubApp: async () => null,
    decrypt: async (_column, stored) => stored,
    applications: async (ids) => applications.filter((a) => ids.map(Number).includes(Number(a.id))),
    githubAppApplications: async () => [],
    credentials: async () => {
      throw new Error("no GitHub App");
    },
    findPreview: async (applicationId, pullRequestId) => previews.find((p) => Number(p.application_id) === Number(applicationId) && p.pull_request_id === pullRequestId) ?? null,
    insertPreview: async (p) => {
      const row: DeployApplicationPreviewRow = { id: ++previewId, uuid: p.uuid, application_id: p.applicationId, pull_request_id: p.pullRequestId, pull_request_html_url: p.pullRequestHtmlUrl, pull_request_issue_comment_id: null, fqdn: null, status: "exited", git_type: p.gitType, docker_compose_domains: p.dockerComposeDomains, domain_port_overrides: null, is_same_repository: false, created_at: null, updated_at: null };
      previews.push(row);
      return row;
    },
    updatePreview: async (id, changes) => {
      Object.assign(previews.find((p) => p.id === id)!, changes);
    },
    previewHasDeployments: async () => false,
    deletePreview: async (id) => {
      const at = previews.findIndex((p) => p.id === id);
      if (at >= 0) previews.splice(at, 1);
      return at >= 0;
    },
    insertSkippedDeployment: async () => undefined,
    syncPermissions: async () => undefined,
    oauthSource: async (kind, id) => (source && kind === sourceKind && Number(id) === 1 ? source : null),
    oauthSourceApplications: async (kind, sourceId, repositoryProjectId, branch) =>
      applications.filter((a) => kind === sourceKind && Number(a.source_id) === Number(sourceId) && a.repository_project_id === repositoryProjectId && (branch === null || a.git_branch === branch)),
  };
  const deps: WebhookDeps = {
    http: noHttp,
    tokens: new InstallationTokens(noHttp),
    now: () => NOW,
    githubAppTarget: async () => null,
    manualTargets: async (pattern, branches) => {
      const needle = pattern.slice(1, -1).replace(/\\_/g, "_");
      return applications.filter((a) => (a.git_repository ?? "").toLowerCase().includes(needle) && (branches === null || branches.includes(a.git_branch))).map((a) => ({ org_id: ORG, id: a.id }));
    },
    oauthSourceTargets: async (kind) => (source && kind === sourceKind ? [{ org_id: ORG, id: 1 }] : []),
    inOrg: async (_orgId, fn) => fn(ctx),
  };
  if (bound) {
    ctx.queueDeployment = async (uuid, options) => {
      const n = queued.push({ application: applications.findIndex((a) => a.uuid === uuid), commit: options.commit, pullRequestId: options.pullRequestId ?? 0, gitType: options.gitType ?? null });
      const deploymentUuid = `dpl${String(n).padStart(21, "0")}`;
      return { status: "queued", message: "Deployment queued.", deploymentUuid, redirect: "", dispatch: { deployment_uuid: deploymentUuid } as DeployDeploymentRow };
    };
    // DP-149's per-service domains are compose-previews.ts's; here the preview only has to exist.
    ctx.generateComposePreviewDomains = async () => undefined;
    deps.startDeployment = async (_orgId, deployment) => void started.push(deployment.deployment_uuid);
    deps.cleanupPreview = async (_orgId, _uuid, params) => void cleanups.push(params);
  }
  return { deps, previews, queued, started, cleanups };
}

function receiverOf(path: string) {
  if (path.endsWith("/gitlab/events/manual")) return gitlabManualWebhook;
  if (path.endsWith("/gitlab/events")) return gitlabAppWebhook;
  if (path.endsWith("/gitea/events/manual")) return giteaManualWebhook;
  if (path.endsWith("/gitea/events")) return giteaAppWebhook;
  return bitbucketManualWebhook;
}

/** A preview's random domain part, numbered as the golden numbers it. */
const maskRandoms = (value: string | null, seen: Map<string, string>): string | null =>
  value === null
    ? null
    : value.replace(/(?<![a-z0-9])[a-z0-9]{24}(?![a-z0-9])/g, (m) => {
        if (!seen.has(m)) seen.set(m, `<uuid:${seen.size + 1}>`);
        return seen.get(m)!;
      });

const jobCount = (golden: GoldenWebhook, name: string): number => golden.jobs.find(([job]) => job === name)?.[1] ?? 0;

describe("the GitLab, Gitea and Bitbucket webhooks with the SSH executor and the deployment Workflow, replayed against Coolify's controllers", () => {
  it.each(cases.webhooks.map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const golden = goldens.webhooks[id]!;
    const w = world(c, true);
    const handled = await receiverOf(c.path)(w.deps, { headers: new Headers(c.headers), raw: c.body });
    for (const job of handled.after) await job();
    const response = webhookResponse(handled.answer);
    expect(response.status).toBe(golden.status);
    expect(response.headers.get("content-type")).toBe(golden.contentType);
    expect(response.headers.get("retry-after")).toBe(golden.retryAfter);
    const body = await response.text();
    // Laravel's JSON escapes "/": the answer's JSON is compared as data.
    if (golden.body.startsWith("[") || golden.body.startsWith("{")) expect(JSON.parse(body)).toEqual(JSON.parse(golden.body));
    else expect(body).toBe(golden.body);

    // The deployments Coolify queued, with their commit, pull request and git type; each started.
    expect(w.queued.map((q) => ({ application: q.application, pull_request_id: q.pullRequestId, commit: q.commit, git_type: q.gitType }))).toEqual(
      golden.deployments.filter((d) => d.is_webhook).map((d) => ({ application: d.application, pull_request_id: d.pull_request_id, commit: d.commit, git_type: d.git_type })),
    );
    expect(w.started).toHaveLength(jobCount(golden, "App\\Jobs\\ApplicationDeploymentJob"));
    // CleanupPreviewDeployment's DeleteResourceJob: here the cleanup's Workflow instance.
    expect(w.cleanups).toHaveLength(jobCount(golden, "App\\Jobs\\DeleteResourceJob"));
    for (const cleanup of w.cleanups) expect(cleanup).toMatchObject({ job: "cleanup-preview", closed: true, pullRequestId: 7 });

    const seen = new Map<string, string>();
    const compose = c.setup.applications.some((a) => a.build_pack === "dockercompose");
    expect(
      w.previews.map((p) => ({
        application: Number(p.application_id) - 1,
        pull_request_id: p.pull_request_id,
        pull_request_html_url: p.pull_request_html_url,
        ...(compose ? {} : { fqdn: maskRandoms(p.fqdn, seen) }),
        git_type: p.git_type,
        is_same_repository: p.is_same_repository,
      })),
    ).toEqual(
      golden.previews.map((p) => ({
        application: p.application,
        pull_request_id: p.pull_request_id,
        pull_request_html_url: p.pull_request_html_url,
        ...(compose ? {} : { fqdn: p.fqdn }),
        git_type: p.git_type,
        is_same_repository: p.is_same_repository,
      })),
    );
  });
});

describe("the GitLab, Gitea and Bitbucket webhooks without the SSH executor", () => {
  it.each(cases.webhooks.map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const golden = goldens.webhooks[id]!;
    const w = world(c, false);
    const handled = await receiverOf(c.path)(w.deps, { headers: new Headers(c.headers), raw: c.body });
    for (const job of handled.after) await job();
    expect(w.queued).toEqual([]);
    expect(handled.answer.status).toBe(golden.status);
    if (typeof handled.answer.body !== "string") {
      // Where Coolify queued a deployment, Freeploy says that deploying needs the SSH executor.
      const queued = (golden.deployments.length > 0 ? JSON.parse(golden.body) : []) as Json[];
      const answered = (Array.isArray(handled.answer.body) ? handled.answer.body : [handled.answer.body]) as Json[];
      if (queued.length > 0) for (const p of answered) expect(p.message).toBe(WEBHOOK_MESSAGES.deployUnavailable);
      else expect(handled.answer.body).toEqual(JSON.parse(golden.body));
    }
    // A closed preview without deployments goes at once.
    if (jobCount(golden, "App\\Jobs\\DeleteResourceJob") > 0) expect(w.previews).toEqual([]);
  });
});

describe("the Git import commands of GitLab, Gitea and Bitbucket repositories, against Application::generateGitImportCommands()", () => {
  it.each(cases.gitImports.map((c) => [c.id, c] as const))("%s", (id, c) => {
    const golden = goldens.gitImports[id]!;
    if (!golden.ok) throw new Error(golden.error);
    const a = c.application;
    const deployKey = a.deployKey !== undefined;
    const { repository, port } = convertGitUrl(a.git_repository, deployKey ? "deploy_key" : "other", null);
    const uuid = c.args.deploymentUuid;
    const pr = c.args.pullRequestId ?? 0;
    const gitType = c.args.gitType ?? null;
    const input = {
      deploymentUuid: uuid,
      fullRepoUrl: repository,
      branch: a.git_branch,
      commit: c.args.commit ?? "HEAD",
      isShallowCloneEnabled: a.settings.is_git_shallow_clone_enabled === true,
      isSubmodulesEnabled: a.settings.is_git_submodules_enabled === true,
      isLfsEnabled: a.settings.is_git_lfs_enabled === true,
      pullRequest: pr !== 0 ? { id: pr, gitType, via: deployKey ? ("deploy_key" as const) : ("other" as const), port } : null,
    };
    expect(golden.fullRepoUrl).toBe(repository);
    if (!deployKey) {
      expect(gitImportCommand(input)).toBe(golden.commands);
      return;
    }
    // A deploy key: its three setup commands (the engine's deployKeyCommands()), then what checks the repository out.
    const commands = golden.commands as Array<{ command: string; hidden: boolean; skip_command_log: boolean }>;
    const echo = pr !== 0 && fetchesPullRequestRef(gitType) ? [gitPullRequestEchoCommand(uuid, pr, gitType, a.git_branch)] : [];
    const clone = gitImportCommand({ ...input, isPublic: false, sshCommand: gitSshCommand(uuid, port, `/root/.ssh/id_rsa_coolify_${uuid}`) });
    expect(commands.slice(3).map((x) => x.command)).toEqual([...echo, clone]);
    expect(commands.slice(3).every((x) => x.hidden)).toBe(true);
  });
});

describe("the receivers' edges", () => {
  const gitlab = cases.webhooks.find((c) => c.id === "gitlab.manual.push.deploy")!;

  it("routes every provider's paths, and answers 404 where Coolify has no route", async () => {
    const w = world(gitlab, false);
    const request = (body: string, headers: Record<string, string>) => new Request("https://deploy-core.internal/", { method: "POST", headers, body });
    const ok = await handleGitWebhook(request(gitlab.body, gitlab.headers), { ENVIRONMENT: "test" }, "r1", "gitlab", true, w.deps);
    expect(ok.status).toBe(200);
    const bitbucketApp = await handleGitWebhook(request("{}", {}), { ENVIRONMENT: "test" }, "r1", "bitbucket", false, w.deps);
    expect(bitbucketApp.status).toBe(404);
  });

  it("checks the GitLab token and the HMAC signatures over the raw bytes", async () => {
    const tampered = await gitlabManualWebhook(world(gitlab, true).deps, { headers: new Headers({ ...gitlab.headers, "X-Gitlab-Token": "gitlab-manual-secret-012345678" }), raw: gitlab.body });
    expect(tampered.answer.body).toEqual([{ status: "failed", message: "No matching application or invalid signature." }]);
    for (const id of ["gitea.manual.push.deploy", "bitbucket.manual.push.deploy"]) {
      const c = cases.webhooks.find((x) => x.id === id)!;
      const handled = await receiverOf(c.path)(world(c, true).deps, { headers: new Headers(c.headers), raw: c.body.replace('"Change"', '"Chang3"') });
      expect(c.body).toContain('"Change"');
      expect(handled.answer.body).toEqual([{ status: "failed", message: "No matching application or invalid signature." }]);
    }
  });

  it("never throws on a body that is not JSON", async () => {
    for (const c of cases.webhooks.filter((x) => x.id.endsWith(".push.deploy"))) {
      for (const raw of ["", "{", "[]", "null", "\u0000"]) {
        const handled = await receiverOf(c.path)(world(c, true).deps, { headers: new Headers(c.headers), raw });
        expect([200, 401]).toContain(handled.answer.status);
      }
    }
  });

  it("trusts a preview's repository as Coolify does", () => {
    expect(isPreviewDeploymentRepositoryTrusted(15, 15, 15, false)).toBe(true);
    expect(isPreviewDeploymentRepositoryTrusted(16, 15, 15, false)).toBe(false);
    expect(isPreviewDeploymentRepositoryTrusted(16, 15, 15, true)).toBe(true);
    expect(isPreviewDeploymentRepositoryTrusted(15, 15, 16, true)).toBe(false);
    expect(isPreviewDeploymentRepositoryTrusted(" 15 ", "15", 15, false)).toBe(true);
    expect(isPreviewDeploymentRepositoryTrusted(null, 15, 15, true)).toBe(false);
    expect(isPreviewDeploymentRepositoryTrusted(false, 15, 15, true)).toBe(false);
    expect(isPreviewFromSameRepository("{a}", "{a}")).toBe(true);
    expect(isPreviewFromSameRepository("{a}", "")).toBe(false);
  });
});
