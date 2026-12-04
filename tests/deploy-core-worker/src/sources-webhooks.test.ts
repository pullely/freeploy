// The Git webhook receivers (DP-72) replayed against Coolify's own controllers: every delivery of
// fixtures/sources (push, pull_request, ping, installation, workflow_job; good, bad and missing signatures;
// unknown events; malformed payloads; servers that are and are not functional) went through Coolify's
// Github::manual() / Github::normal() and the jobs they queue, and goes through Freeploy's receiver here, over
// an in-memory store built from the same rows. The answers must be the same — status, content type and body —
// as must the preview rows, the skipped deployments, and the requests sent to GitHub, with one mapping, the
// one thing Freeploy cannot do: where Coolify queued a deployment ("Deployment queued."), Freeploy answers that
// deploying needs the SSH executor, and no deployment row is stored. Coolify queues the cleanup of a closed pull
// request's preview (DeleteResourceJob); Freeploy removes the row at once when no deployment of the pull
// request was ever queued, and keeps it otherwise (stopping its containers needs the SSH executor).
// DP-144: every case is replayed a second time with the SSH executor and the deployment Workflow, where the answers
// are Coolify's own ("Deployment queued." with its deployment), the deployments queued are Coolify's (the push's
// commit; a pull request's number, head commit and git type) and started, and a closed pull request's cleanup queued.
import type { DeployApplicationPreviewRow, DeployDeploymentRow, DeployGithubAppRow, DeployWebhookApplicationRow } from "@saas/db/deploy";
import type { PreviewJobParams } from "@deploy-core-worker/deployments/preview-jobs";
import { githubAppWebhook, githubManualWebhook, platformGithubAppWebhook, WEBHOOK_MESSAGES, type WebhookDeps, type WebhookOrgContext } from "@deploy-core-worker/sources/github-webhook";
import { handlePlatformGithubWebhook, oncePerDelivery, PLATFORM_WEBHOOK_MESSAGES } from "@deploy-core-worker/handlers/platform-webhooks";
import { manualWebhookRepositoryMatches } from "@deploy-core-worker/sources/webhook-payload";
import { InstallationTokens, type SourceHttp } from "@deploy-core-worker/sources/github";
import { handleGitWebhook, webhookResponse } from "@deploy-core-worker/handlers/git-webhooks";
import { sourceCases, sourceGoldens, SOURCE_NOW, type GithubAnswer, type Json, type WebhookCase } from "./source-goldens";

const ORG = "00000000-0000-4000-8000-000000000001";

interface World {
  deps: WebhookDeps;
  applications: DeployWebhookApplicationRow[];
  previews: DeployApplicationPreviewRow[];
  skipped: Array<Record<string, unknown>>;
  preexisting: Array<{ application_id: number; pull_request_id: number; status: string }>;
  requests: Array<{ method: string; url: string; body?: unknown }>;
  /** DP-144, with the executor: the deployments queued, the Workflows started, the previews' cleanups. */
  queued: Array<{ application: string; commit: string | null; pullRequestId: number; gitType: string | null }>;
  started: string[];
  cleanups: PreviewJobParams[];
}

function fakeHttp(answers: GithubAnswer[], requests: World["requests"]): SourceHttp {
  return {
    now: () => SOURCE_NOW,
    sleep: async () => undefined,
    fetch: async (url, init) => {
      requests.push({ method: init.method, url, ...(init.body === undefined ? {} : { body: JSON.parse(init.body) as unknown }) });
      for (const a of answers) {
        if (new RegExp(a.match).test(`${init.method} ${url}`)) return new Response(JSON.stringify(a.body ?? []), { status: a.status ?? 200, headers: a.headers ?? {} });
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    },
  };
}

/** The rows of a case as Freeploy stores them (one org), with Coolify's defaults for what the case leaves out. */
function world(c: WebhookCase, bound = false): World {
  const requests: World["requests"] = [];
  const http = fakeHttp(c.github ?? [], requests);
  const s = c.setup;
  const servers = s.servers.map((server, i) => ({ id: i + 1, name: server.name, ip: server.ip ?? `10.0.0.${i + 2}`, functional: server.functional }));
  const appRow = s.githubApp
    ? ({ id: 1, uuid: "gha0000000000000000000001", name: String(s.githubApp.name), organization: null, api_url: "https://api.github.com", html_url: "https://github.com", app_id: Number(s.githubApp.app_id), installation_id: Number(s.githubApp.installation_id), webhook_secret: String(s.githubApp.webhook_secret), is_public: false, private_key_id: 2 } as unknown as DeployGithubAppRow)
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
      fqdn: (a.fqdn as string | undefined) ?? null,
      docker_compose_domains: null,
      preview_url_template: (a.preview_url_template as string | undefined) ?? "{{pr_id}}.{{domain}}",
      domain_port_overrides: null,
      repository_project_id: (a.repository_project_id as number | undefined) ?? null,
      source_id: a.source === "app" ? 1 : a.source === "public" ? 0 : null,
      source_type: a.source ? "App\\Models\\GithubApp" : null,
      manual_webhook_secret_github: (a.manual_webhook_secret_github as string | null | undefined) ?? null,
      manual_webhook_secret_gitlab: null,
      manual_webhook_secret_bitbucket: null,
      manual_webhook_secret_gitea: null,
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
    fqdn: (p.fqdn as string | undefined) ?? null,
    status: "exited",
    git_type: null,
    docker_compose_domains: null,
    domain_port_overrides: null,
    is_same_repository: p.is_same_repository === true,
    created_at: null,
    updated_at: null,
  }));
  const preexisting = (s.deployments ?? []).map((d: Json) => ({ application_id: Number(d.application) + 1, pull_request_id: Number(d.pull_request_id ?? 0), status: String(d.status) }));
  const skipped: World["skipped"] = [];
  const ctx: WebhookOrgContext = {
    orgId: ORG,
    githubApp: async (id) => (appRow && Number(id) === 1 ? appRow : null),
    decrypt: async (_column, stored) => stored,
    applications: async (ids) => applications.filter((a) => ids.map(Number).includes(Number(a.id))),
    githubAppApplications: async (appId, repositoryProjectId, branch) =>
      applications.filter((a) => Number(a.source_id) === Number(appId) && a.source_type === "App\\Models\\GithubApp" && a.repository_project_id === repositoryProjectId && (branch === null || a.git_branch === branch)),
    credentials: async (app) => ({ name: app.name, organization: null, api_url: app.api_url, html_url: app.html_url, app_id: app.app_id, installation_id: app.installation_id, is_public: false, privateKey: String(s.githubApp!.privateKey) }),
    findPreview: async (applicationId, pullRequestId) => previews.find((p) => Number(p.application_id) === Number(applicationId) && p.pull_request_id === pullRequestId) ?? null,
    insertPreview: async (p) => {
      const row: DeployApplicationPreviewRow = { id: ++previewId, uuid: p.uuid, application_id: p.applicationId, pull_request_id: p.pullRequestId, pull_request_html_url: p.pullRequestHtmlUrl, pull_request_issue_comment_id: null, fqdn: null, status: "exited", git_type: p.gitType, docker_compose_domains: p.dockerComposeDomains, domain_port_overrides: null, is_same_repository: false, created_at: null, updated_at: null };
      previews.push(row);
      return row;
    },
    updatePreview: async (id, changes) => {
      Object.assign(previews.find((p) => p.id === id)!, changes);
    },
    previewHasDeployments: async (applicationId, pullRequestId) => preexisting.some((d) => d.application_id === Number(applicationId) && d.pull_request_id === pullRequestId && d.status !== "skipped"),
    deletePreview: async (id) => {
      const at = previews.findIndex((p) => p.id === id);
      if (at >= 0) previews.splice(at, 1);
      return at >= 0;
    },
    insertSkippedDeployment: async (d) => {
      skipped.push(d as unknown as Record<string, unknown>);
    },
    syncPermissions: async () => undefined,
  };
  const deps: WebhookDeps = {
    http,
    tokens: new InstallationTokens(http),
    now: () => SOURCE_NOW,
    githubAppTarget: async (appId, installationId) => {
      if (!appRow || appRow.app_id !== appId) return null;
      void installationId;
      return { org_id: ORG, id: 1 };
    },
    manualTargets: async (pattern, branches) => {
      const needle = pattern.slice(1, -1).replace(/\\_/g, "_");
      return applications.filter((a) => (a.git_repository ?? "").toLowerCase().includes(needle) && (branches === null || branches.includes(a.git_branch))).map((a) => ({ org_id: ORG, id: a.id }));
    },
    inOrg: async (_orgId, fn) => fn(ctx),
  };
  const queued: World["queued"] = [];
  const started: string[] = [];
  const cleanups: PreviewJobParams[] = [];
  if (bound) {
    // DP-144: queue_application_deployment() as the queue admits a deployment on an empty queue, and the Workflows.
    ctx.queueDeployment = async (uuid, options) => {
      const n = queued.push({ application: uuid, commit: options.commit, pullRequestId: options.pullRequestId ?? 0, gitType: options.gitType ?? null });
      const deploymentUuid = `dpl${String(n).padStart(21, "0")}`;
      return { status: "queued", message: "Deployment queued.", deploymentUuid, redirect: "", dispatch: { deployment_uuid: deploymentUuid } as DeployDeploymentRow };
    };
    deps.startDeployment = async (_orgId, deployment) => void started.push(deployment.deployment_uuid);
    deps.cleanupPreview = async (_orgId, _uuid, params) => void cleanups.push(params);
  }
  return { deps, applications, previews, skipped, preexisting, requests, queued, started, cleanups };
}

/** Coolify's answer with the one mapping: a queued deployment is Freeploy's "not available yet". */
function expectedBody(c: WebhookCase, body: string): string {
  if (!body.startsWith("[")) return body;
  const manual = c.path.endsWith("/manual");
  const payloads = JSON.parse(body) as Array<Record<string, unknown>>;
  return JSON.stringify(
    payloads.map((p) => {
      if (p.message !== "Deployment queued.") return p;
      return manual
        ? { application: p.application, status: "failed", message: WEBHOOK_MESSAGES.deployUnavailable, application_uuid: p.application_uuid, application_name: p.application_name }
        : { status: "failed", message: WEBHOOK_MESSAGES.deployUnavailable, application_uuid: p.application_uuid, application_name: p.application_name, deployment_uuid: null };
    }),
  );
}

/** A preview's random domain part (new_public_id()), numbered as the golden numbers it. */
function maskRandoms(value: string | null, seen: Map<string, string>): string | null {
  if (value === null) return null;
  return value.replace(/(?<![a-z0-9])[a-z0-9]{24}(?![a-z0-9])/g, (m) => {
    if (!seen.has(m)) seen.set(m, `<uuid:${seen.size + 1}>`);
    return seen.get(m)!;
  });
}

describe("the GitHub webhooks, replayed against Coolify's controllers", () => {
  it.each(sourceCases.webhooks.map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const golden = sourceGoldens.webhooks[id]!;
    const w = world(c);
    const delivery = { headers: new Headers(c.headers), raw: c.body };
    const handled = c.path.endsWith("/manual") ? await githubManualWebhook(w.deps, delivery) : await githubAppWebhook(w.deps, delivery);
    for (const job of handled.after) await job();
    const response = webhookResponse(handled.answer);
    expect(response.status).toBe(golden.status);
    expect(response.headers.get("content-type")).toBe(golden.contentType);
    // Laravel's JSON escapes "/" — the answer's JSON is compared as data.
    const body = await response.text();
    if (golden.body.startsWith("[")) expect(JSON.parse(body)).toEqual(JSON.parse(expectedBody(c, golden.body)));
    else expect(body).toBe(golden.body);

    // The previews: what Coolify stored, less what its queued DeleteResourceJob removes when nothing was deployed.
    const deleteQueued = golden.jobs.some(([job]) => job === "App\\Jobs\\DeleteResourceJob");
    const expectedPreviews = golden.previews.filter((p) => {
      if (!deleteQueued) return true;
      return w.preexisting.some((d) => d.application_id === Number(p.application) + 1 && d.pull_request_id === p.pull_request_id && d.status !== "skipped");
    });
    const seen = new Map<string, string>();
    expect(
      w.previews.map((p) => ({
        application: Number(p.application_id) - 1,
        pull_request_id: p.pull_request_id,
        pull_request_html_url: p.pull_request_html_url,
        fqdn: maskRandoms(p.fqdn, seen),
        domain_port_overrides:
          p.domain_port_overrides === null ? null : Object.fromEntries(Object.entries(p.domain_port_overrides as Record<string, number>).map(([k, v]) => [maskRandoms(k, seen), v])),
        is_same_repository: p.is_same_repository,
      })),
    ).toEqual(
      expectedPreviews.map((p) => ({
        application: p.application,
        pull_request_id: p.pull_request_id,
        pull_request_html_url: p.pull_request_html_url,
        fqdn: p.fqdn,
        domain_port_overrides: p.domain_port_overrides,
        is_same_repository: p.is_same_repository,
      })),
    );

    // The deployment rows: the skipped ones as Coolify stores them; none that Coolify queued to run.
    const goldenSkipped = golden.deployments.filter((d) => d.status === "skipped");
    expect(w.skipped.map((d) => ({ commit_message: d.commitMessage, pull_request_id: d.pullRequestId, git_type: d.gitType, logs: (d.logs as Array<{ output: string }>).map((l) => l.output) }))).toEqual(
      goldenSkipped.map((d) => ({ commit_message: d.commit_message, pull_request_id: d.pull_request_id, git_type: d.git_type, logs: d.logs })),
    );

    // What was asked of GitHub (the installation tokens aside: Freeploy keeps one per delivery).
    const asked = (list: Array<{ method: string; url: string }>) => list.filter((r) => !r.url.endsWith("/access_tokens")).map((r) => `${r.method} ${r.url}`);
    expect(asked(w.requests)).toEqual(asked(golden.requests));
    expect(w.requests.some((r) => r.url.endsWith("/access_tokens"))).toBe(golden.requests.some((r) => r.url.endsWith("/access_tokens")));
  });
});

/** Each deployment_uuid of an answer, numbered in the order it appears, as the golden numbers Coolify's. */
function numberedDeployments(body: unknown): unknown {
  const seen = new Map<string, string>();
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => {
          if (k === "deployment_uuid" && typeof x === "string") {
            if (!seen.has(x)) seen.set(x, x.startsWith("<uuid:") ? x : `<uuid:${seen.size + 1}>`);
            return [k, seen.get(x)];
          }
          return [k, walk(x)];
        }),
      );
    }
    return v;
  };
  return walk(body);
}

describe("the GitHub webhooks with the SSH executor and the deployment Workflow (DP-144), replayed against Coolify's controllers", () => {
  // Every case again, where deployments can run: the answers are Coolify's own, "Deployment queued." included.
  it.each(sourceCases.webhooks.map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const golden = sourceGoldens.webhooks[id]!;
    const w = world(c, true);
    const delivery = { headers: new Headers(c.headers), raw: c.body };
    const handled = c.path.endsWith("/manual") ? await githubManualWebhook(w.deps, delivery) : await githubAppWebhook(w.deps, delivery);
    for (const job of handled.after) await job();
    const response = webhookResponse(handled.answer);
    expect(response.status).toBe(golden.status);
    expect(response.headers.get("content-type")).toBe(golden.contentType);
    const body = await response.text();
    if (golden.body.startsWith("[")) expect(numberedDeployments(JSON.parse(body))).toEqual(JSON.parse(golden.body));
    else expect(body).toBe(golden.body);

    // The deployments Coolify queued, with their pull request, commit and git type; each one started.
    const queued = golden.deployments.filter((d) => d.is_webhook === true && d.status !== "skipped");
    expect(w.queued.map((q) => ({ application: q.application, pull_request_id: q.pullRequestId, commit: q.commit, git_type: q.gitType }))).toEqual(
      queued.map((d) => ({ application: `app${String(Number(d.application) + 1).padStart(22, "0")}`, pull_request_id: d.pull_request_id, commit: d.commit, git_type: d.git_type })),
    );
    const jobCount = (name: string) => golden.jobs.find(([job]) => job === name)?.[1] ?? 0;
    expect(w.started).toHaveLength(jobCount("App\\Jobs\\ApplicationDeploymentJob"));
    // A closed pull request's preview: DeleteResourceJob (here the cleanup's Workflow instance); its row stays until then.
    expect(w.cleanups).toHaveLength(jobCount("App\\Jobs\\DeleteResourceJob"));
    for (const cleanup of w.cleanups) expect(cleanup).toMatchObject({ job: "cleanup-preview", closed: true, pullRequestId: expect.any(Number) });
    expect(w.previews.map((p) => ({ application: Number(p.application_id) - 1, pull_request_id: p.pull_request_id }))).toEqual(golden.previews.map((p) => ({ application: p.application, pull_request_id: p.pull_request_id })));
    const asked = (list: Array<{ method: string; url: string }>) => list.filter((r) => !r.url.endsWith("/access_tokens")).map((r) => `${r.method} ${r.url}`);
    expect(asked(w.requests)).toEqual(asked(golden.requests));
  });
});

describe("the receiver's edges", () => {
  const manual = sourceCases.webhooks.find((c) => c.id === "manual.push.deploy")!;

  it("matches repositories as Coolify does", () => {
    expect(manualWebhookRepositoryMatches("https://github.com/Acme/App.git", "acme/app")).toBe(true);
    expect(manualWebhookRepositoryMatches("https://github.com/acme/app2", "acme/app")).toBe(false);
  });

  it("refuses a body over 25 MB before reading it", async () => {
    const request = new Request("https://deploy-core.internal/v1/internal/webhooks/source/github/events/manual", { method: "POST", headers: { "content-length": String(26 * 1024 * 1024) }, body: "x" });
    const response = await handleGitWebhook(request, { ENVIRONMENT: "test" }, "r1", "github", true, world(manual).deps);
    expect(response.status).toBe(413);
  });

  it("routes the GitLab, Gitea and Bitbucket receivers (DP-153), and answers 404 where Coolify has no route", async () => {
    for (const provider of ["gitlab", "gitea", "bitbucket"]) {
      const response = await handleGitWebhook(new Request("https://x/", { method: "POST", body: "{}" }), { ENVIRONMENT: "test" }, "r1", provider, true, world(manual).deps);
      expect(response.status).not.toBe(501);
    }
    const bitbucketApp = await handleGitWebhook(new Request("https://x/", { method: "POST", body: "{}" }), { ENVIRONMENT: "test" }, "r1", "bitbucket", false, world(manual).deps);
    expect(bitbucketApp.status).toBe(404);
  });

  it("never throws on a body that is not JSON, and answers as Coolify does", async () => {
    const w = world(manual);
    for (const raw of ["", "{", "[]", "null", "\u0000\u0001", "x".repeat(10_000)]) {
      const handled = await githubManualWebhook(w.deps, { headers: new Headers({ ...manual.headers, "X-GitHub-Event": "push" }), raw });
      expect(handled.answer.body).toBe("Nothing to do. No branch found in the request.");
    }
  });

  it("checks the signature over the raw bytes: one changed byte is refused", async () => {
    const c = sourceCases.webhooks.find((x) => x.id === "manual.push.server-not-functional")!;
    const w = world(c);
    const ok = await githubManualWebhook(w.deps, { headers: new Headers(c.headers), raw: c.body });
    expect(JSON.stringify(ok.answer.body)).toContain("Server is not functional.");
    const tampered = await githubManualWebhook(w.deps, { headers: new Headers(c.headers), raw: c.body.replace('"Change"', '"Chang3"') });
    expect(tampered.answer.body).toEqual([{ status: "failed", message: "No matching application or invalid signature." }]);
  });

  it("refuses an App delivery signed with another secret, and one without a signature", async () => {
    const c = sourceCases.webhooks.find((x) => x.id === "app.push.deploy")!;
    for (const signature of ["sha256=" + "f".repeat(64), "", "sha1=abc"]) {
      const handled = await githubAppWebhook(world(c).deps, { headers: new Headers({ ...c.headers, "X-Hub-Signature-256": signature }), raw: c.body });
      expect(handled.answer.body).toBe("Invalid signature.");
    }
  });
});

// ── DP-247: the Freeploy GitHub App's deliveries, relayed by api-edge after integrations-worker verified and routed them ──

describe("a relayed delivery of the Freeploy GitHub App acts as a team's own App's delivery", () => {
  const CONN = "33333333-3333-4333-8333-333333333333";
  const eventOf = (c: WebhookCase): string => (Object.entries(c.headers).find(([k]) => k.toLowerCase() === "x-github-event")?.[1] ?? "").toLowerCase();
  // The App deliveries Coolify verified (a signature check, an App found): what reaches deploy-core through the relay.
  const relayed = sourceCases.webhooks.filter((c) => !c.path.endsWith("/manual") && ["push", "pull_request", "workflow_job"].includes(eventOf(c)) && !["Invalid signature.", "Nothing to do. No GitHub App found."].includes(sourceGoldens.webhooks[c.id]!.body));

  /** The world of a case whose App is the org's connection to the platform App: no key, its token minted by integrations-worker. */
  function platformWorld(c: WebhookCase, bound: boolean) {
    const w = world(c, bound);
    const minted: string[] = [];
    w.deps.http.platformToken = async (ref) => {
      minted.push(ref.connectionId);
      return "ghs_platform";
    };
    const inOrg = w.deps.inOrg;
    w.deps.inOrg = (orgId, fn) => inOrg(orgId, (ctx) => fn({ ...ctx, credentials: async (app) => ({ ...(await ctx.credentials(app)), privateKey: null, platform: { orgId: ORG, connectionId: CONN } }) }));
    return { w, minted };
  }

  it("has the cases", () => expect(relayed.length).toBeGreaterThanOrEqual(15));

  it.each(relayed.flatMap((c) => [[`${c.id}`, c, false], [`${c.id} (with the executor)`, c, true]] as const))("%s", async (_id, c, bound) => {
    const team = world(c, bound);
    const teamHandled = await githubAppWebhook(team.deps, { headers: new Headers(c.headers), raw: c.body });
    for (const job of teamHandled.after) await job();

    const { w, minted } = platformWorld(c, bound);
    // No signature: it was checked once, at the ingress, with the platform App's webhook secret.
    const headers = new Headers(c.headers);
    headers.delete("X-Hub-Signature-256");
    const handled = await platformGithubAppWebhook(w.deps, { headers, raw: c.body }, { orgId: ORG, githubAppId: 1 });
    for (const job of handled.after) await job();

    expect(handled.answer).toEqual(teamHandled.answer);
    expect(w.previews.map((p) => [p.application_id, p.pull_request_id, p.is_same_repository])).toEqual(team.previews.map((p) => [p.application_id, p.pull_request_id, p.is_same_repository]));
    expect(w.skipped.map((d) => d.commitMessage)).toEqual(team.skipped.map((d) => d.commitMessage));
    expect(w.queued).toEqual(team.queued);
    expect(w.started).toEqual(team.started);
    expect(w.cleanups).toEqual(team.cleanups);
    // The same GitHub calls (comments, compares, files) — each with the minted token, and no App JWT, no /access_tokens.
    const calls = (list: World["requests"]) => list.filter((r) => !r.url.endsWith("/access_tokens")).map((r) => `${r.method} ${r.url}`);
    expect(calls(w.requests)).toEqual(calls(team.requests));
    expect(w.requests.some((r) => r.url.endsWith("/access_tokens"))).toBe(false);
    expect(minted.every((m) => m === CONN)).toBe(true);
    expect(minted.length > 0).toBe(team.requests.some((r) => r.url.endsWith("/access_tokens")));
  });

  it("the internal endpoint answers only a routed delivery, for the org's source of that connection", async () => {
    const c = sourceCases.webhooks.find((x) => x.id === "app.push.deploy")!;
    const { w } = platformWorld(c, true);
    const asked: Array<[string, string, number]> = [];
    const deps = { webhook: w.deps, source: async (orgId: string, connectionId: string, installationId: number) => (asked.push([orgId, connectionId, installationId]), connectionId === CONN ? 1 : null) };
    const post = (route: Record<string, string>) =>
      handlePlatformGithubWebhook(new Request("https://deploy-core.internal/v1/internal/webhooks/platform/github", { method: "POST", headers: { ...c.headers, ...route }, body: c.body }), { ENVIRONMENT: "test" }, "r1", deps);
    const route = { "x-freeploy-relay-org": ORG, "x-freeploy-relay-connection": CONN, "x-freeploy-relay-installation": "9912345" };
    const ok = await post(route);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual([{ status: "queued", message: "Deployment queued.", application_uuid: expect.any(String), application_name: expect.any(String), deployment_uuid: expect.any(String) }]);
    expect(asked).toEqual([[ORG, CONN, 9912345]]);
    expect(w.started).toHaveLength(1);
    // Another connection of no source, and a delivery without a route, do nothing.
    expect(await (await post({ ...route, "x-freeploy-relay-connection": "44444444-4444-4444-8444-444444444444" })).text()).toBe(PLATFORM_WEBHOOK_MESSAGES.noSource);
    expect(await (await post({})).text()).toBe(PLATFORM_WEBHOOK_MESSAGES.notRouted);
    expect(await (await post({ ...route, "x-freeploy-relay-org": "not-a-uuid" })).text()).toBe(PLATFORM_WEBHOOK_MESSAGES.notRouted);
    expect(w.started).toHaveLength(1);
    const get = await handlePlatformGithubWebhook(new Request("https://deploy-core.internal/v1/internal/webhooks/platform/github"), { ENVIRONMENT: "test" }, "r1", deps);
    expect(get.status).toBe(405);
  });

  /** DP-271: the org's claims of deliveries, kept as the transaction keeps them — a claim of a rolled-back attempt is gone. */
  function claiming(w: World) {
    const claims = new Map<string, number | null>();
    const inOrg = w.deps.inOrg;
    w.deps.inOrg = async (orgId, fn) => {
      // Whatever throws inside the transaction rolls it back, the claim with it.
      const mine: string[] = [];
      try {
        return await inOrg(orgId, (ctx) =>
          fn({
            ...ctx,
            claimDelivery: async (id) => (claims.has(id) ? false : (claims.set(id, null), mine.push(id), true)),
            recordDeliveryAnswer: async (id, status) => void claims.set(id, status),
          }),
        );
      } catch (e) {
        for (const id of mine) claims.delete(id);
        throw e;
      }
    };
    return claims;
  }

  it("DP-271: a relay retried after its delivery was acted on does nothing (claimed by X-GitHub-Delivery in its transaction)", async () => {
    const c = sourceCases.webhooks.find((x) => x.id === "app.push.deploy")!;
    const { w } = platformWorld(c, true);
    const claims = claiming(w);
    const deps = { webhook: w.deps, source: async () => 1 };
    const route = { "x-freeploy-relay-org": ORG, "x-freeploy-relay-connection": CONN, "x-freeploy-relay-installation": "9912345" };
    const post = (delivery: string) => {
      const headers = new Headers(c.headers);
      headers.delete("X-Hub-Signature-256");
      headers.set("x-github-delivery", delivery);
      for (const [k, v] of Object.entries(route)) headers.set(k, v);
      return handlePlatformGithubWebhook(new Request("https://deploy-core.internal/v1/internal/webhooks/platform/github", { method: "POST", headers, body: c.body }), { ENVIRONMENT: "test" }, "r1", deps);
    };
    const first = await post("gh-delivery-1");
    expect(first.status).toBe(200);
    expect(w.started).toHaveLength(1);
    expect(claims.get("gh-delivery-1")).toBe(200);
    const retried = await post("gh-delivery-1");
    expect(retried.status).toBe(200);
    expect(await retried.text()).toBe(PLATFORM_WEBHOOK_MESSAGES.duplicate);
    expect(w.started).toHaveLength(1);
    expect(w.queued).toHaveLength(1);
    // Another delivery of the same push is GitHub's own redelivery or a new push: it is acted on.
    await post("gh-delivery-2");
    expect(w.started).toHaveLength(2);
  });

  it("DP-271: an attempt that throws leaves no claim, so its retry runs", async () => {
    const c = sourceCases.webhooks.find((x) => x.id === "app.push.deploy")!;
    const { w } = platformWorld(c, true);
    let fail = true;
    const inner = w.deps.inOrg;
    // The failure inside the transaction (after the handler's work, before commit).
    w.deps.inOrg = (orgId, fn) =>
      inner(orgId, async (ctx) => {
        const handled = await fn(ctx);
        if (fail) {
          fail = false;
          throw new Error("database went away");
        }
        return handled;
      });
    const claims = claiming(w);
    const headers = new Headers(c.headers);
    headers.delete("X-Hub-Signature-256");
    headers.set("x-github-delivery", "gh-delivery-9");
    for (const [k, v] of Object.entries({ "x-freeploy-relay-org": ORG, "x-freeploy-relay-connection": CONN, "x-freeploy-relay-installation": "9912345" })) headers.set(k, v);
    const post = () => handlePlatformGithubWebhook(new Request("https://deploy-core.internal/v1/internal/webhooks/platform/github", { method: "POST", headers, body: c.body }), { ENVIRONMENT: "test" }, "r1", { webhook: w.deps, source: async () => 1 });
    expect((await post()).status).toBe(500);
    expect(claims.has("gh-delivery-9")).toBe(false);
    const ok = await post();
    expect(ok.status).toBe(200);
    expect(claims.get("gh-delivery-9")).toBe(200);
  });

  it("DP-271: an answer of 500 or more rolls the delivery's transaction back, claim included", async () => {
    const claims = new Set<string>();
    const base = {
      inOrg: async <T,>(_orgId: string, fn: (ctx: WebhookOrgContext) => Promise<T>): Promise<T> => {
        const mine: string[] = [];
        const ctx = { claimDelivery: async (id: string) => (claims.has(id) ? false : (claims.add(id), mine.push(id), true)), recordDeliveryAnswer: async () => undefined } as unknown as WebhookOrgContext;
        try {
          return await fn(ctx);
        } catch (e) {
          for (const id of mine) claims.delete(id);
          throw e;
        }
      },
    } as unknown as WebhookDeps;
    const once = oncePerDelivery(base, "gh-delivery-5", "push");
    await expect(once.inOrg(ORG, async () => ({ answer: { status: 500, body: "x" }, after: [] }))).rejects.toThrow("failed answer");
    expect(claims.has("gh-delivery-5")).toBe(false);
    await expect(once.inOrg(ORG, async () => ({ answer: { status: 200, body: "ok" }, after: [] }))).resolves.toMatchObject({ answer: { status: 200 } });
    expect(claims.has("gh-delivery-5")).toBe(true);
    // No delivery id (an older relay): no claim at all.
    expect(oncePerDelivery(base, null, "push")).toBe(base);
  });
});
