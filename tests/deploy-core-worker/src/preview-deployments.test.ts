// DP-143: deploying, redeploying, stopping and deleting a preview by hand — the console's Previews page and /api/v1 —
// where SSH_SESSION and DEPLOYMENT_WORKFLOW are bound: the deployment queued as Coolify queues one (the pull request, its
// git type, a Docker image preview's tag) and handed to its Workflow after the transaction; Stop's commands run on a fake
// SSH executor; Delete's cleanup (CleanupPreviewDeployment / DeleteResourceJob for the preview) queued as an instance of
// the deployment Workflow and its steps run over the fake server. The engine's preview runs are held to Coolify's PHP in
// deployments-engine.test.ts (the `preview.` cases of fixtures/deployments).
import "@deploy-core-worker/router";
import { handleApplicationPreviews, sqlPreviewDeploymentDeps, type PreviewDeploymentDeps, type PreviewPagesRunner } from "@deploy-core-worker/handlers/application-previews";
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import { cleanupPreviewOnServer, runPreviewJob, stopPreview, type PreviewJobParams } from "@deploy-core-worker/deployments/preview-jobs";
import { previewStatusFrom } from "@deploy-core-worker/deployments/containers-status";
import type { DeploymentSteps, DeploymentWorkflowParams } from "@deploy-core-worker/deployments/job";
import { gitImportCommand } from "@deploy-core-worker/deployments/build";
import { previewImageTag } from "@deploy-core-worker/deployments/engine";
import { previewCustomLabels } from "@deploy-core-worker/deployments/compose";
import { sendPullRequestComment } from "@deploy-core-worker/sources/pr-comments";
import { pullRequestCommentBody } from "@deploy-core-worker/sources/pr-updates";
import { InstallationTokens, type SourceHttp } from "@deploy-core-worker/sources/github";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { apiRows, findDeploymentApplicationById, withOrg, type DeployDeploymentRow } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";
import { sourceCases } from "./source-goldens";

const ORG = ORG_UUID[1]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const IMAGE = "a1parityimageapp00000001";
const GIT = "a2paritygitapp0000000002";
const SERVER = "s1parityserveruuid000001";
const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const actor = { subjectId: `usr_${"1".padStart(32, "0")}`, subjectType: "user" };

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const answering = (body: unknown) => ({ fetch: async () => json(body) }) as unknown as Fetcher;
const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** A fake DEPLOYMENT_WORKFLOW: the instances it is asked to create. */
function envOf(bound: boolean) {
  const created: Array<{ id: string; params: unknown }> = [];
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    DEPLOY_CONSOLE_URL: "http://localhost",
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: answering({ data: { memberships: [] } }),
    POLICY_WORKER: answering({ data: { decision: "allow", allow: true } }),
    ...(bound ? { SSH_SESSION: {} as NonNullable<Env["SSH_SESSION"]>, DEPLOYMENT_WORKFLOW: { create: async (o: (typeof created)[number]) => void created.push(o) } as unknown as NonNullable<Env["DEPLOYMENT_WORKFLOW"]> } : {}),
  } as Env;
  return { env, created };
}

/** The fixture's server, validated, and the queue's sequence after the fixture's rows. */
async function validatedServer(db: TransactionalSqlExecutor) {
  await rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = 1");
  await db.execute("RESET ROLE");
  await db.execute("SELECT setval(pg_get_serial_sequence('deploy.application_deployment_queues', 'id'), GREATEST((SELECT max(id) FROM deploy.application_deployment_queues), 1))");
}

/** The console's page with the real queue and recorded Workflow starts, stops and cleanups. */
function consoleOf(db: TransactionalSqlExecutor, env: Env) {
  const started: DeployDeploymentRow[] = [];
  const stopped: Array<{ applicationId: string | number; previewId: string | number; pullRequestId: number }> = [];
  const cleanups: PreviewJobParams[] = [];
  const deps: PreviewDeploymentDeps = {
    ...sqlPreviewDeploymentDeps,
    start: async (_env, _org, deployment) => (started.push(deployment), null),
    stop: async (_env, _org, applicationId, previewId, pullRequestId) => void stopped.push({ applicationId, previewId, pullRequestId }),
    cleanup: async (_env, _uuid, params) => void cleanups.push(params),
  };
  const runner: PreviewPagesRunner = (_env, orgId, fn) => withOrg(db, orgId, fn);
  const call = async (method: string, app: string, path: string, body?: unknown) => {
    const full = `${app}/previews${path ? `/${path}` : ""}`;
    const res = await handleApplicationPreviews(env, "req_1", actor, ORG, full.split("/"), new Request(`https://x/${full}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), runner, undefined, deps);
    return { status: res.status, body: (await res.json()) as { data?: Record<string, unknown>; error?: { code: string; message: string } } };
  };
  return { call, started, stopped, cleanups };
}

function apiOf(db: TransactionalSqlExecutor, env: Env) {
  const runners: Partial<ApiV1Runners> = {
    sql: (_e, _o, fn) => withOrg(db, ORG, fn),
    rows: (_e, _o, fn) => withOrg(db, ORG, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
    allows: async () => true,
    org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
  };
  return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: actor.subjectId, [API_V1_HEADERS.abilities]: "root", [API_V1_HEADERS.canReadSensitive]: "1" });
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const res = await handleApiV1(req, env, "req_1", actor, ORG, ORG_PUBLIC, path.split("?")[0]!, runners);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
}

const deploymentRows = (db: TransactionalSqlExecutor, app: string) =>
  rows(db, "SELECT q.deployment_uuid, q.pull_request_id, q.git_type, q.docker_registry_image_tag, q.force_rebuild, q.is_api, q.status FROM deploy.application_deployment_queues q JOIN deploy.applications a ON q.application_id = a.id::text WHERE a.uuid = $1 ORDER BY q.id", [app]);

describe("the console's Previews page, with the SSH executor and the deployment Workflow (DP-143)", () => {
  it("deploys a pull request's preview: queued with its pull request and git type, and handed to its Workflow", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env } = envOf(true);
      const page = consoleOf(db, env);
      const r = await page.call("POST", GIT, "17/deploy", {});
      expect(r.status).toBe(201);
      expect(r.body.data).toMatchObject({ status: "queued", message: "Deployment queued." });
      const [row] = (await deploymentRows(db, GIT)).slice(-1);
      expect(row).toMatchObject({ deployment_uuid: r.body.data!.deploymentUuid, pull_request_id: 17, git_type: "github", force_rebuild: false, is_api: false });
      expect(page.started.map((d) => d.deployment_uuid)).toEqual([r.body.data!.deploymentUuid]);
      // Redeploy without cache: force_rebuild.
      await rows(db, "UPDATE deploy.application_deployment_queues SET status = 'finished' WHERE pull_request_id = 17");
      const forced = await page.call("POST", GIT, "17/deploy", { force: true });
      expect(forced.status).toBe(201);
      expect((await deploymentRows(db, GIT)).slice(-1)[0]).toMatchObject({ pull_request_id: 17, force_rebuild: true });
    });
  });

  it("add_and_deploy: a new pull request's preview is created with its URL and its domain, then deployed", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const page = consoleOf(db, envOf(true).env);
      const r = await page.call("POST", GIT, "", { pullRequestId: 42, pullRequestHtmlUrl: "https://github.com/coollabsio/coolify-examples/pull/42", deploy: true });
      expect(r.status).toBe(201);
      expect(r.body.data).toMatchObject({ status: "queued" });
      const [preview] = await rows(db, "SELECT pull_request_html_url, git_type FROM deploy.application_previews WHERE pull_request_id = 42");
      expect(preview).toEqual({ pull_request_html_url: "https://github.com/coollabsio/coolify-examples/pull/42", git_type: null });
      expect((await deploymentRows(db, GIT)).slice(-1)[0]).toMatchObject({ pull_request_id: 42, git_type: null });
      expect(page.started).toHaveLength(1);
    });
  });

  it("a Docker image preview is deployed with its own tag", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const page = consoleOf(db, envOf(true).env);
      const r = await page.call("POST", IMAGE, "3/deploy", { force: true });
      expect(r.status).toBe(201);
      expect((await deploymentRows(db, IMAGE)).slice(-1)[0]).toMatchObject({ pull_request_id: 3, docker_registry_image_tag: "pr-3", force_rebuild: true });
    });
  });

  it("stops a preview on its server, and deletes one: soft-deleted at once, its cleanup queued", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const page = consoleOf(db, envOf(true).env);
      const stop = await page.call("POST", GIT, "17/stop");
      expect(stop.status).toBe(200);
      expect(stop.body.data).toMatchObject({ message: "Preview Deployment stopped." });
      expect(page.stopped).toEqual([{ applicationId: expect.anything(), previewId: expect.anything(), pullRequestId: 17 }]);
      const del = await page.call("DELETE", GIT, "12");
      expect(del.status).toBe(200);
      expect(del.body.data).toMatchObject({ message: "Preview deletion started. It may take a few moments to complete." });
      expect(await rows(db, "SELECT deleted_at IS NOT NULL AS deleted FROM deploy.application_previews WHERE pull_request_id = 12")).toEqual([{ deleted: true }]);
      expect(page.cleanups).toEqual([{ orgId: ORG, job: "cleanup-preview", applicationId: expect.any(String), pullRequestId: 12, previewId: expect.any(String), closed: false }]);
    });
  });

  it("without the bindings, Deploy and Stop keep their 501, and nothing is queued", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const page = consoleOf(db, envOf(false).env);
      const before = (await deploymentRows(db, GIT)).length;
      expect((await page.call("POST", GIT, "17/deploy", {})).status).toBe(501);
      expect((await page.call("POST", GIT, "17/stop")).status).toBe(501);
      expect((await page.call("POST", GIT, "", { pullRequestId: 43, pullRequestHtmlUrl: "https://github.com/coollabsio/coolify-examples/pull/43", deploy: true })).status).toBe(501);
      expect(await deploymentRows(db, GIT)).toHaveLength(before);
      expect(page.started).toEqual([]);
    });
  });
});

describe("/api/v1's previews, with the SSH executor and the deployment Workflow (DP-143)", () => {
  it("store() queues the preview's deployment and starts its Workflow; a delete queues CleanupPreviewDeployment", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      const r = await api("POST", `/applications/${GIT}/previews`, { pull_request_id: 9, pull_request_html_url: "https://github.com/coollabsio/coolify-examples/pull/9", git_type: "github" });
      expect(r.status).toBe(201);
      expect(r.body.message).toBe("Preview deployment queued.");
      expect(typeof r.body.deployment_uuid).toBe("string");
      expect((await deploymentRows(db, GIT)).slice(-1)[0]).toMatchObject({ deployment_uuid: r.body.deployment_uuid, pull_request_id: 9, git_type: "github", is_api: true });
      expect(created.map((c) => c.id)).toEqual([r.body.deployment_uuid]);
      // The same commit again while the first is in progress: skipped.
      const again = await api("POST", `/applications/${GIT}/previews`, { pull_request_id: 9 });
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ message: "Deployment already queued for this commit.", deployment_uuid: null });
      // Only the preview: no deployment.
      const only = await api("POST", `/applications/${GIT}/previews`, { pull_request_id: 10, git_type: "github", instant_deploy: false });
      expect(only.body).toMatchObject({ message: "Preview created.", deployment_uuid: null });
      const del = await api("DELETE", `/applications/${GIT}/previews/9`);
      expect(del.status).toBe(200);
      expect(del.body).toEqual({ message: "Preview deletion request queued." });
      expect(created.slice(-1)[0]!.params).toEqual({ orgId: ORG, job: "cleanup-preview", applicationId: expect.any(String), pullRequestId: 9, previewId: expect.any(String), closed: true });
    });
  });
});

// ── the server side ─────────────────────────────────────────────────────────

interface FakeContainer {
  name: string;
  pullRequestId: number;
}

function fakeServer(uuid: string) {
  const scripts: string[] = [];
  let containers: FakeContainer[] = [
    { name: `${uuid}-20261119T090000`, pullRequestId: 0 },
    { name: `${uuid}-pr-17`, pullRequestId: 17 },
    { name: `${uuid}-pr-12`, pullRequestId: 12 },
  ];
  const helpers = new Set(["dep-running"]);
  const answer = (script: string): string => {
    if (script.startsWith("docker ps -a --filter 'label=coolify.applicationUuid=")) return containers.map((c, i) => JSON.stringify({ ID: `c${i}`, Names: c.name, State: "running", Labels: `coolify.managed=true,coolify.pullRequestId=${c.pullRequestId}` })).join("\n");
    const helper = /^docker ps -a --filter name='([^']+)'/.exec(script);
    if (helper) return helpers.has(helper[1]!) ? helper[1]! : "";
    for (const m of script.matchAll(/docker rm -f ((?:'[^']+' ?)+)/g)) {
      const names = [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!);
      containers = containers.filter((c) => !names.includes(c.name));
      for (const n of names) helpers.delete(n);
    }
    return "";
  };
  const fetcher: ExecutorFetch = async (path, init) => {
    expect(path).toBe("/exec");
    const script = (JSON.parse(init.body) as { commands: string[] }).commands.join("\n");
    scripts.push(script);
    const events: unknown[] = [{ t: "hostkey", key: KEY_A }];
    for (const line of answer(script).split("\n").filter((l) => l !== "")) events.push({ t: "out", line });
    events.push({ t: "exit", code: 0 });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  return { scripts, fetcher, containers: () => containers };
}

function stepsOf() {
  const names: string[] = [];
  const steps: DeploymentSteps = {
    do: async (name, fn) => (names.push(name), fn()),
    sleep: async () => undefined,
  };
  return { steps, names };
}

describe("a preview removed from its server (DP-143)", () => {
  it("CleanupPreviewDeployment: the pull request's deployments cancelled, its containers, folder and volumes removed, then its rows", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const [app] = await rows(db, "SELECT id FROM deploy.applications WHERE uuid = $1", [GIT]);
      const [preview] = await rows(db, "SELECT id FROM deploy.application_previews WHERE pull_request_id = 17");
      await rows(db, "INSERT INTO deploy.local_persistent_volumes (org_id, uuid, name, mount_path, resource_type, resource_id) VALUES ($1, 'vprv0000000000000000001', 'data', '/data', 'App\\Models\\Application', $2)", [ORG, app!.id]);
      await rows(db, "INSERT INTO deploy.application_deployment_queues (org_id, application_id, deployment_uuid, pull_request_id, status, server_id, \"commit\") VALUES ($1, $2, 'dep-running', 17, 'in_progress', 1, 'HEAD')", [ORG, String(app!.id)]);
      const server = fakeServer(GIT);
      const dispatched: DeploymentWorkflowParams[] = [];
      const deps = {
        db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
        executorFetch: (uuid: string) => (expect(uuid).toBe(SERVER), server.fetcher),
        secret: TEST_KEK,
        dispatch: async (p: DeploymentWorkflowParams) => void dispatched.push(p),
      };
      const s = stepsOf();
      const result = await runPreviewJob(s.steps, deps, { orgId: ORG, job: "cleanup-preview", applicationId: String(app!.id), pullRequestId: 17, previewId: String(preview!.id), closed: true });
      expect(result).toEqual({ error: null });
      // DP-201: deactivatePullRequest() first (the fixture's source is no GitHub App that writes deployments: nothing sent).
      expect(s.names).toEqual(["github deployments inactive", "cancel deployments", "cleanup on server", "delete rows"]);      expect(server.scripts).toContain("docker ps -a --filter name='dep-running' --format '{{.Names}}'");
      expect(server.scripts).toContain("docker rm -f 'dep-running'");
      expect(server.scripts).toContain(`docker rm -f '${GIT}-pr-17'`);
      expect(server.scripts).toContain(`rm -rf '/data/coolify/applications/${GIT}-pr-17'\nrm -f '/data/coolify/applications/${GIT}/docker-compose-pr-17.yaml'`);
      expect(server.scripts).toContain("docker volume rm -f 'data-pr-17'");
      // The other preview's and the application's containers stay.
      expect(server.containers().map((c) => c.name)).toEqual([`${GIT}-20261119T090000`, `${GIT}-pr-12`]);
      const [deployment] = await rows(db, "SELECT status, logs::text AS logs FROM deploy.application_deployment_queues WHERE deployment_uuid = 'dep-running'");
      expect(deployment!.status).toBe("cancelled-by-user");
      expect(String(deployment!.logs)).toContain("Deployment cancelled: Pull request closed.");
      expect(String(deployment!.logs)).toContain("Deployment container stopped.");
      expect(await rows(db, "SELECT id FROM deploy.application_previews WHERE pull_request_id = 17")).toEqual([]);
    });
  });

  it("Previews::stop(): only the pull request's containers are stopped and removed, and the preview is exited", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const [app] = await rows(db, "SELECT id FROM deploy.applications WHERE uuid = $1", [GIT]);
      const [preview] = await rows(db, "SELECT id FROM deploy.application_previews WHERE pull_request_id = 12");
      await rows(db, "UPDATE deploy.application_previews SET status = 'running:healthy' WHERE id = $1", [preview!.id]);
      const server = fakeServer(GIT);
      const deps = { db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> }, executorFetch: () => server.fetcher, secret: TEST_KEK };
      const application = (await withOrg(db, ORG, (tx) => findDeploymentApplicationById(tx, app!.id as string)))!;
      await stopPreview(deps, ORG, application, preview!.id as string, 12);
      expect(server.scripts.slice(1)).toEqual([`docker stop --time=30 ${GIT}-pr-12\ndocker rm -f ${GIT}-pr-12`]);
      expect(await rows(db, "SELECT status FROM deploy.application_previews WHERE id = $1", [preview!.id])).toEqual([{ status: "exited" }]);
    });
  });

  it("removes a volume that is already gone, and fails on any other volume error", async () => {
    const asked: string[][] = [];
    const remote = async (commands: string[], throwError = true) => {
      asked.push(commands);
      if (commands[0]!.startsWith("docker volume rm")) {
        if (commands[0]!.includes("gone")) throw new Error("Error response from daemon: get gone-pr-5: no such volume: volume not found");
        if (throwError) throw new Error("Error response from daemon: volume is in use");
      }
      return null;
    };
    const storage = (name: string) => ({ id: 1, name, mount_path: "/x", host_path: null, is_preview_suffix_enabled: true });
    await expect(cleanupPreviewOnServer(remote, { uuid: "app", server_docker_version: null }, { pullRequestId: 5, cancelledDeploymentUuids: [], closed: false, storages: [storage("gone")] })).resolves.toEqual({});
    await expect(cleanupPreviewOnServer(remote, { uuid: "app", server_docker_version: null }, { pullRequestId: 5, cancelledDeploymentUuids: [], closed: false, storages: [storage("busy")] })).rejects.toThrow("volume is in use");
    // A host path and a volume without the suffix are the application's: left alone.
    asked.length = 0;
    await cleanupPreviewOnServer(remote, { uuid: "app", server_docker_version: null }, { pullRequestId: 5, cancelledDeploymentUuids: [], closed: false, storages: [{ ...storage("shared"), is_preview_suffix_enabled: false }, { ...storage("bind"), host_path: "/srv/bind" }] });
    expect(asked.some((c) => c[0]!.startsWith("docker volume rm"))).toBe(false);
  });
});

describe("pieces of a preview deployment (DP-143)", () => {
  it("previewImageTag(): the pull request, then the commit — or the deployment's uuid for HEAD", () => {
    expect(previewImageTag(7, "HEAD", "dep1")).toBe("pr-7-dep1");
    expect(previewImageTag(7, "abc/def", "dep1", true)).toBe("pr-7-abc-def-build");
    expect(previewImageTag(7, "a".repeat(200), "dep1")).toHaveLength(128);
  });

  it("previewCustomLabels(): the custom labels that route nothing", () => {
    const stored = Buffer.from("traefik.enable=true\n com.example.team=web \nCaddy_0=x\ncoolify.extra=y\n\n=z").toString("base64");
    expect(previewCustomLabels(stored)).toEqual(["com.example.team=web"]);
    expect(previewCustomLabels(null)).toEqual([]);
  });

  it("the clone of a pull request: through a source after the clone; with a deploy key or none for a known git type (DP-153: GitLab and Bitbucket too)", () => {
    const base = { deploymentUuid: "dep1", fullRepoUrl: "https://github.com/a/b", branch: "main", commit: "HEAD", isShallowCloneEnabled: true, isSubmodulesEnabled: false, isLfsEnabled: false };
    expect(gitImportCommand({ ...base, pullRequest: { id: 7, gitType: null, via: "source", port: 22 } })).toContain(" && docker exec dep1 bash -c 'export GIT_LFS_SKIP_SMUDGE=1 && cd '\\''/artifacts/dep1'\\'' && git fetch origin '\\''pull/7/head:pr-7-coolify'\\'' && git checkout '\\''pr-7-coolify'\\'''");
    expect(gitImportCommand({ ...base, pullRequest: { id: 7, gitType: null, via: "other", port: 22 } })).toBe(gitImportCommand(base));
    expect(gitImportCommand({ ...base, pullRequest: { id: 7, gitType: "gitlab", via: "other", port: 22 } })).toContain("git fetch origin merge-requests/7/head:pr-7-coolify && git checkout '\\''pr-7-coolify'\\''");
    expect(gitImportCommand({ ...base, pullRequest: { id: 7, gitType: "github", via: "other", port: 2222 } })).toMatch(/^docker exec dep1 bash -c 'echo '\\''Checking out pull\/7\/head:pr-7-coolify'\\''' && docker exec dep1 bash -c '.* -p 2222 -o Port=2222 -o LogLevel=ERROR -i \/root\/\.ssh\/id_rsa" git fetch origin pull\/7\/head:pr-7-coolify && git checkout '\\''pr-7-coolify'\\'''$/);
  });

  it("previewStatusFrom(): the pull request's container, exited without one, nothing when the server answered no container", () => {
    const line = (pr: string, status: string) => JSON.stringify({ State: { Status: status, Health: { Status: "healthy" } }, Labels: { "coolify.applicationUuid": "app", "coolify.pullRequestId": pr } });
    expect(previewStatusFrom(["server_containers=3", line("0", "running"), line("7", "running")].join("\n"), "app", 7)).toBe("running:healthy");
    expect(previewStatusFrom(["server_containers=3", line("0", "running")].join("\n"), "app", 7)).toBe("exited");
    expect(previewStatusFrom("server_containers=0", "app", 7)).toBeNull();
  });
});

// ── DP-144: the pull request comment ────────────────────────────────────────

describe("ApplicationPullRequestUpdateJob, sent through a GitHub App (DP-144)", () => {
  const APP_KEY = String((sourceCases.functions.find((f) => f.id === "jwt.pkcs1")!.args as { privateKey: string }).privateKey);
  const credentials = { name: "freeploy-test", organization: "acme", api_url: "https://api.github.com", html_url: "https://github.com", app_id: 4242, installation_id: 777, is_public: false, privateKey: APP_KEY };
  const application = { name: "web", uuid: "app1", project_uuid: "prj1", environment_uuid: "env1", build_pack: "dockerfile", git_repository: "acme/web" };
  const preview = (comment: string | null) => ({ pull_request_id: 7, fqdn: "https://7.web.example.com", docker_compose_domains: null, pull_request_issue_comment_id: comment });

  function github(answers: Record<string, { status?: number; body: unknown }>) {
    const sent: Array<{ method: string; url: string; body?: unknown; auth?: string }> = [];
    const http: SourceHttp = {
      sleep: async () => undefined,
      fetch: async (url, init) => {
        sent.push({ method: init.method, url, ...(init.body ? { body: JSON.parse(init.body) as unknown } : {}), ...(init.headers.Authorization ? { auth: init.headers.Authorization } : {}) });
        if (url.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "ghs_test" }), { status: 201 });
        const a = answers[`${init.method} ${url}`] ?? { status: 404, body: { message: "Not Found" } };
        return new Response(a.body === null ? null : JSON.stringify(a.body), { status: a.status ?? 200 });
      },
    };
    const saved: string[] = [];
    const deps = { github: { http, tokens: new InstallationTokens(http) }, baseUrl: "https://stage.freeploy.io", now: () => new Date("2026-11-20T10:11:12Z"), saveCommentId: async (id: string) => void saved.push(id) };
    return { sent: () => sent.filter((s) => !s.url.endsWith("/access_tokens")), all: sent, saved, deps };
  }
  const body = (status: "in_progress" | "finished" | "error") =>
    pullRequestCommentBody({ status, applicationName: "web", applicationUuid: "app1", projectUuid: "prj1", environmentUuid: "env1", deploymentUuid: "dep1", buildPack: "dockerfile", previewFqdn: "https://7.web.example.com", previewDockerComposeDomains: null, baseUrl: "https://stage.freeploy.io", now: "2026-11-20 10:11:12" });

  it("creates the comment with Coolify's body and saves its id; then updates it", async () => {
    const g = github({ "POST https://api.github.com/repos/acme/web/issues/7/comments": { status: 201, body: { id: 991 } }, "PATCH https://api.github.com/repos/acme/web/issues/comments/991": { body: { id: 991 } } });
    expect(await sendPullRequestComment(g.deps, application, preview(null), credentials, "in_progress", "dep1")).toBe("created");
    expect(g.saved).toEqual(["991"]);
    expect(await sendPullRequestComment(g.deps, application, preview("991"), credentials, "finished", "dep1")).toBe("updated");
    expect(g.sent()).toEqual([
      { method: "POST", url: "https://api.github.com/repos/acme/web/issues/7/comments", body: { body: body("in_progress") }, auth: "Bearer ghs_test" },
      { method: "PATCH", url: "https://api.github.com/repos/acme/web/issues/comments/991", body: { body: body("finished") }, auth: "Bearer ghs_test" },
    ]);
    expect(body("finished")).toContain("is ready. 🟢\n\n[Open Preview](https://7.web.example.com) | [Open Build Logs](https://stage.freeploy.io/project/prj1/environment/env1/application/app1/deployment/dep1)");
  });

  it("creates the comment again when GitHub no longer has it; deletes it when the pull request is closed", async () => {
    const g = github({ "POST https://api.github.com/repos/acme/web/issues/7/comments": { status: 201, body: { id: 992 } }, "DELETE https://api.github.com/repos/acme/web/issues/comments/992": { status: 204, body: null } });
    expect(await sendPullRequestComment(g.deps, application, preview("991"), credentials, "error", "dep1")).toBe("created");
    expect(g.saved).toEqual(["992"]);
    expect(await sendPullRequestComment(g.deps, application, preview("992"), credentials, "closed", null)).toBe("deleted");
    expect(g.sent().map((s) => `${s.method} ${s.url}`)).toEqual([
      "PATCH https://api.github.com/repos/acme/web/issues/comments/991",
      "POST https://api.github.com/repos/acme/web/issues/7/comments",
      "DELETE https://api.github.com/repos/acme/web/issues/comments/992",
    ]);
  });

  it("sends nothing for a public repository or without a GitHub App, nor a delete without a comment; a failure is the job's own", async () => {
    const g = github({});
    expect(await sendPullRequestComment(g.deps, application, preview(null), null, "finished", "dep1")).toBe("none");
    expect(await sendPullRequestComment(g.deps, application, preview(null), { ...credentials, is_public: true }, "finished", "dep1")).toBe("none");
    expect(await sendPullRequestComment(g.deps, application, preview(null), credentials, "closed", null)).toBe("none");
    expect(g.all).toEqual([]);
    // GitHub refuses the comment: nothing saved, nothing thrown.
    expect(await sendPullRequestComment(g.deps, application, preview(null), credentials, "finished", "dep1")).toBe("failed");
    expect(g.saved).toEqual([]);
  });
});
