// DP-223: the runner's commands (GithubRunnerContainer), the webhook's workflow_job demand (Github::handleWorkflowJob)
// and ProvisionGithubRunnerJob / CleanupGithubRunnerJob (DP-224: ReconcileGithubRunnersJob, DeregisterGithubRunnerJob) as Workflow steps on the API fixture's database (PGlite with the
// deploy schema), over a fake SSH executor and a fake runner API. Expected values are read off Coolify 91b7e3e's PHP;
// the JIT configuration must never be in a step's answer.
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { deleteServer, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { RunnerContainer, runnerCleanupCommands, pullRequestHookScript, RUNNER_LIST_COMMAND } from "@deploy-core-worker/servers/github-runner-container";
import { deregisterRunner, parseRunnerContainers, reconcileQueuedRunners, reconcileRunnerServer, removeRunnersOfDeletedServers, runGithubRunnersReconcileCron, runnerFailure, runReconcileJob } from "@deploy-core-worker/servers/github-runner-reconcile";
import { cleanupRunner, runGithubRunnerJob, type DeregisterParams, type GithubRunnerJobDeps, type GithubRunnerJobParams } from "@deploy-core-worker/servers/github-runner-jobs";
import { sqlWorkflowJobStore } from "@deploy-core-worker/servers/github-runner-webhook-sql";
import { handleWorkflowJob, type WorkflowJobDeps } from "@deploy-core-worker/sources/github-workflow-job";
import type { GithubRunnerApi } from "@deploy-core-worker/servers/github-runners";
import type { RunnerExecutionRow } from "@deploy-core-worker/servers/github-runners-page";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const UUID = "exe0000000000000000000001";
const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("GithubRunnerContainer", () => {
  const none = { docker_mode: "none" as const, runner_image: null, cpu_limit: null, memory_limit: null, allow_pull_requests: false };
  it("prepares a runner without Docker", () => {
    expect(new RunnerContainer(UUID, none, "root").prepareCommands()).toEqual([
      `docker network create --label coolify.githubRunner=true --label coolify.githubRunnerExecution=${UUID} coolify-runner-${UUID}`,
      "docker pull 'ghcr.io/actions/actions-runner:latest' || docker image inspect 'ghcr.io/actions/actions-runner:latest' > /dev/null",
    ]);
  });
  it("prepares the Docker sidecar with the limits", () => {
    const c = new RunnerContainer(UUID, { ...none, docker_mode: "sysbox", runner_image: "ghcr.io/actions/actions-runner:2.337.0", cpu_limit: "2", memory_limit: "4g" }, "deploy");
    const name = `coolify-runner-${UUID}`;
    const labels = `--label coolify.githubRunner=true --label coolify.githubRunnerExecution=${UUID}`;
    expect(c.prepareCommands()).toEqual([
      `docker network create ${labels} ${name}`,
      `DOCKER_CONTEXT=default DOCKER_CONFIG="$(find "$HOME/.docker/config.json" -maxdepth 0 -exec dirname {} \\; 2>/dev/null)" docker pull 'ghcr.io/actions/actions-runner:2.337.0' || docker image inspect 'ghcr.io/actions/actions-runner:2.337.0' > /dev/null`,
      `docker volume create ${labels} ${name}-sock`,
      `docker volume create ${labels} ${name}-work`,
      `docker volume create ${labels} ${name}-externals`,
      "docker image inspect 'docker:29.8-dind' > /dev/null 2>&1 || docker pull 'docker:29.8-dind'",
      `docker run -d --runtime=sysbox-runc --name ${name}-dind --network ${name} ${labels} --pids-limit 4096 --cpus '2' --memory '4g' --memory-swap '4g' -v ${name}-sock:/var/run -v ${name}-work:/home/runner/_work -v ${name}-externals:/home/runner/externals 'docker:29.8-dind' dockerd --host=unix:///var/run/docker.sock --group=123`,
    ]);
    expect(c.dockerReadyCommand()).toBe(`docker exec ${name}-dind docker version --format '{{.Server.Version}}'`);
    expect(new RunnerContainer(UUID, { ...none, docker_mode: "dind" }, "root").prepareCommands()[6]).toContain("docker run -d --privileged --name");
  });
  it("starts the runner with its JIT configuration in a root-only env file", () => {
    const name = `coolify-runner-${UUID}`;
    const env = `/data/coolify/github-runners/${UUID}.env`;
    const hook = `/data/coolify/github-runners/${UUID}-job-started.sh`;
    const labels = `--label coolify.githubRunner=true --label coolify.githubRunnerExecution=${UUID}`;
    expect(new RunnerContainer(UUID, none, "root").startCommands("SECRET")).toEqual([
      "mkdir -p /data/coolify/github-runners",
      `sh -c 'umask 077 && rm -f ${env} && echo ${b64("ACTIONS_RUNNER_INPUT_JITCONFIG=SECRET\n")} | base64 -d > ${env}'`,
      `echo ${b64(pullRequestHookScript())} | base64 -d | tee ${hook} > /dev/null`,
      `chmod 644 ${hook}`,
      `docker run -d --name ${name} --network ${name} ${labels} --pids-limit 4096 --env-file ${env} -v ${hook}:/home/runner/coolify-job-started.sh:ro -e ACTIONS_RUNNER_HOOK_JOB_STARTED=/home/runner/coolify-job-started.sh 'ghcr.io/actions/actions-runner:latest' /home/runner/run.sh`,
      `rm -f ${env}`,
    ]);
    const dind = new RunnerContainer(UUID, { ...none, docker_mode: "dind", allow_pull_requests: true }, "root").startCommands("SECRET");
    expect(dind[2]).toBe(`docker exec ${name}-dind chown 1001:123 /home/runner/_work`);
    expect(dind[3]).toBe(
      `docker run -d --name ${name} --network ${name} ${labels} --pids-limit 4096 --env-file ${env} -e DOCKER_HOST=unix:///var/run/docker.sock -e RUNNER_WAIT_FOR_DOCKER_IN_SECONDS=120 -v ${name}-sock:/var/run -v ${name}-work:/home/runner/_work -v ${name}-externals:/home/runner/externals 'ghcr.io/actions/actions-runner:latest' /home/runner/run.sh`,
    );
    expect(dind.join("\n")).not.toContain("SECRET");
  });
  it("cleans up, lists and refuses pull request jobs as Coolify's do", () => {
    expect(runnerCleanupCommands(UUID)).toEqual([
      `docker rm -f -v coolify-runner-${UUID} coolify-runner-${UUID}-dind > /dev/null 2>&1 || true`,
      `docker volume rm coolify-runner-${UUID}-sock coolify-runner-${UUID}-work coolify-runner-${UUID}-externals > /dev/null 2>&1 || true`,
      `docker network rm coolify-runner-${UUID} > /dev/null 2>&1 || true`,
      `rm -f /data/coolify/github-runners/${UUID}.env /data/coolify/github-runners/${UUID}-job-started.sh`,
    ]);
    expect(RUNNER_LIST_COMMAND).toBe(`docker ps -a --filter label=coolify.githubRunner=true --format '{{.Label "coolify.githubRunnerExecution"}} {{.Names}} {{.State}}'`);
    expect(pullRequestHookScript()).toBe(
      '#!/bin/bash\ncase "${GITHUB_EVENT_NAME:-}" in\n  pull_request|pull_request_target|pull_request_review|pull_request_review_comment|"")\n    echo "::error::This Freeploy runner does not run pull request jobs. Allow pull request jobs in the GitHub runner settings of the server to run them."\n    exit 1\n    ;;\nesac\nexit 0\n',
    );
  });
});

// ── The database ───────────────────────────────────────────────────────────────────────────────────────────

const ORG = ORG_UUID[1]!;
let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const q = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** An organization App, a Builds only server 1 with an enabled configuration, and executions. */
async function runnerWorld(db: TransactionalSqlExecutor, config: Record<string, unknown> = {}) {
  await q(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false, server_role = 'build' WHERE server_id = 1");
  const app = (await q(db, `INSERT INTO deploy.github_apps (uuid, name, organization, api_url, html_url, app_id, installation_id, org_id, organization_self_hosted_runners, actions, webhook_events, runner_group_id)
    VALUES ('app0000000000000000000001', 'runners', 'acme', 'https://api.github.com', 'https://github.com', 3331, 4441, $1, 'write', 'read', '["workflow_job"]', 55) RETURNING id`, [ORG]))[0]!.id as string;
  const cfg = { labels: '["coolify"]', max_runners: 2, docker_mode: "none", allow_pull_requests: false, ...config };
  const configId = (await q(db, `INSERT INTO deploy.github_runner_configs (uuid, org_id, server_id, github_app_id, labels, max_runners, docker_mode, allow_pull_requests, created_at, updated_at) VALUES ('cfg1', $1, 1, $2, $3::json, $4, $5, $6, now(), now()) RETURNING id`, [ORG, app, cfg.labels, cfg.max_runners, cfg.docker_mode, cfg.allow_pull_requests]))[0]!.id as string;
  return { app, configId };
}

async function execution(db: TransactionalSqlExecutor, app: string, over: Record<string, unknown> = {}): Promise<string> {
  const e = { uuid: UUID, status: "queued", trigger_workflow_job_id: 9001, labels: '["self-hosted","coolify"]', server_id: null, github_runner_config_id: null, runner_name: null, provision_attempts: 0, ...over };
  return (await q(db, `INSERT INTO deploy.github_runner_executions (uuid, org_id, github_app_id, status, trigger_workflow_job_id, labels, server_id, github_runner_config_id, runner_name, provision_attempts, queued_at, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6::json, $7, $8, $9, $10, now(), now(), now()) RETURNING id`, [e.uuid, ORG, app, e.status, e.trigger_workflow_job_id, e.labels, e.server_id, e.github_runner_config_id, e.runner_name, e.provision_attempts]))[0]!.id as string;
}

interface Fake {
  batches: string[][];
  api: string[];
  created: Array<{ id: string; params: GithubRunnerJobParams | DeregisterParams }>;
  answers: Array<[string, { out?: string; err?: string; exit?: number }]>;
}

function depsOf(db: TransactionalSqlExecutor, fake: Fake, api: Partial<Record<"ensure" | "jit" | "delete", () => Promise<unknown>>> = {}): GithubRunnerJobDeps {
  const fetcher: ExecutorFetch = async (_path, init) => {
    const commands = (JSON.parse(init.body) as { commands: string[] }).commands;
    fake.batches.push(commands);
    const joined = commands.join("\n");
    const answer = fake.answers.find(([k]) => joined.includes(k))?.[1] ?? {};
    const events: unknown[] = [];
    for (const line of (answer.out ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "out", line });
    for (const line of (answer.err ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "err", line });
    events.push({ t: "exit", code: answer.exit ?? 0 });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  const fakeApi = {
    ensureRunnerGroup: async () => (fake.api.push("ensure"), (await api.ensure?.()) ?? { id: 56, is_default: false }),
    generateJitConfig: async (name: string, labels: string[], group: number) => (fake.api.push(`jit ${name} ${labels.join(",")} ${group}`), (await api.jit?.()) ?? { runner_id: 777, encoded_jit_config: "SECRET-JIT" }),
    deleteRunner: async (id: number) => (fake.api.push(`delete ${id}`), await api.delete?.()),
  } as unknown as GithubRunnerApi;
  return {
    db: () => Object.assign(Object.create(db) as TransactionalSqlExecutor, { dispose: async () => undefined }),
    executorFetch: () => fetcher,
    secret: TEST_KEK,
    http: { fetch: async () => new Response("", { status: 599 }) },
    workflow: { create: async (o) => void fake.created.push(o) },
    sleep: async () => undefined,
    api: async () => fakeApi,
  };
}

const steps = (names: string[], answers: unknown[]) => ({
  do: async <T>(name: string, fn: () => Promise<T>) => {
    names.push(name);
    const out = await fn();
    answers.push(out);
    return out;
  },
  sleep: async (name: string, seconds: number) => void names.push(`${name} ${seconds}s`),
});

const fresh = (): Fake => ({ batches: [], api: [], created: [], answers: [] });

describe("ProvisionGithubRunnerJob", () => {
  it("reserves the server, prepares, registers and starts the runner, and never answers the JIT configuration", async () => {
    await fixture.inCase(async (db) => {
      const { app, configId } = await runnerWorld(db);
      const id = await execution(db, app);
      const fake = fresh();
      const names: string[] = [];
      const answers: unknown[] = [];
      const rounds = await runGithubRunnerJob(steps(names, answers), depsOf(db, fake), { kind: "github-runner", orgId: ORG, job: "provision", executionId: id });
      expect(rounds).toEqual(["idle"]);
      expect(names).toEqual(["reserve 1", "prepare 1", "start 1"]);
      expect(JSON.stringify(answers)).not.toContain("SECRET-JIT");
      expect(fake.api).toEqual([`jit coolify-runner-${UUID} self-hosted,linux,coolify 55`]);
      expect(fake.batches[0]).toEqual(new RunnerContainer(UUID, { docker_mode: "none", runner_image: null, cpu_limit: null, memory_limit: null, allow_pull_requests: false }, "root").prepareCommands());
      expect(fake.batches[1]).toEqual(new RunnerContainer(UUID, { docker_mode: "none", runner_image: null, cpu_limit: null, memory_limit: null, allow_pull_requests: false }, "root").startCommands("SECRET-JIT"));
      const [row] = await q(db, "SELECT status, server_id, github_runner_config_id, runner_name, runner_id, provision_attempts, ready_at IS NOT NULL AS ready FROM deploy.github_runner_executions WHERE id = $1", [id]);
      expect(row).toMatchObject({ status: "idle", runner_name: `coolify-runner-${UUID}`, provision_attempts: 1, ready: true });
      expect(String(row!.server_id)).toBe("1");
      expect(String(row!.github_runner_config_id)).toBe(String(configId));
      expect(String(row!.runner_id)).toBe("777");
    });
  });

  it("keeps the job queued when no server has free capacity", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db, { max_runners: 1 });
      await execution(db, app, { uuid: "exe0000000000000000000009", status: "running", server_id: 1, trigger_workflow_job_id: 1 });
      await q(db, "UPDATE deploy.github_runner_executions SET github_runner_config_id = (SELECT id FROM deploy.github_runner_configs WHERE uuid = 'cfg1')");
      const id = await execution(db, app);
      const rounds = await runGithubRunnerJob(steps([], []), depsOf(db, fresh()), { kind: "github-runner", orgId: ORG, job: "provision", executionId: id });
      expect(rounds).toEqual(["not reserved"]);
      expect((await q(db, "SELECT status FROM deploy.github_runner_executions WHERE id = $1", [id]))[0]).toEqual({ status: "queued" });
    });
  });

  it("does not take a pull request job for a configuration that refuses them, nor a job with other labels", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      const pr = await execution(db, app);
      await q(db, "UPDATE deploy.github_runner_executions SET is_pull_request = true WHERE id = $1", [pr]);
      expect(await runGithubRunnerJob(steps([], []), depsOf(db, fresh()), { kind: "github-runner", orgId: ORG, job: "provision", executionId: pr })).toEqual(["not reserved"]);
      const gpu = await execution(db, app, { uuid: "exe0000000000000000000002", trigger_workflow_job_id: 9002, labels: '["self-hosted","gpu"]' });
      expect(await runGithubRunnerJob(steps([], []), depsOf(db, fresh()), { kind: "github-runner", orgId: ORG, job: "provision", executionId: gpu })).toEqual(["not reserved"]);
    });
  });

  it("cleans a failed attempt up and queues it again after 30 seconds, then fails after the third", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      const id = await execution(db, app);
      const fake = fresh();
      fake.answers.push(["docker network create", { err: "Error response from daemon: network exists", exit: 1 }]);
      const names: string[] = [];
      const rounds = await runGithubRunnerJob(steps(names, []), depsOf(db, fake), { kind: "github-runner", orgId: ORG, job: "provision", executionId: id });
      expect(rounds).toEqual(["queued again", "queued again", "failed"]);
      expect(names).toEqual(["reserve 1", "prepare 1", "failure 1", "retry 1 30s", "reserve 2", "prepare 2", "failure 2", "retry 2 60s", "reserve 3", "prepare 3", "failure 3"]);
      const [row] = await q(db, "SELECT status, error_message, provision_attempts, completed_at IS NOT NULL AS done FROM deploy.github_runner_executions WHERE id = $1", [id]);
      expect(row).toMatchObject({ status: "failed", provision_attempts: 3, done: true });
      expect(row!.error_message).toMatch(/^Could not start a runner after 3 attempts: /);
      // Each failure removed the runner's resources (CleanupGithubRunnerJob).
      expect(fake.batches.filter((b) => b.join("\n") === runnerCleanupCommands(UUID).join("\n"))).toHaveLength(3);
    });
  });

  it("stops and cleans up a runner whose execution was cancelled while it started", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      const id = await execution(db, app);
      const fake = fresh();
      const deps = depsOf(db, fake, {
        jit: async () => {
          await q(db, "UPDATE deploy.github_runner_executions SET status = 'cancelled' WHERE id = $1", [id]);
          return { runner_id: 778, encoded_jit_config: "SECRET-JIT" };
        },
      });
      expect(await runGithubRunnerJob(steps([], []), deps, { kind: "github-runner", orgId: ORG, job: "provision", executionId: id })).toEqual(["stopped"]);
      expect(fake.api).toEqual([`jit coolify-runner-${UUID} self-hosted,linux,coolify 55`, "delete 778"]);
      expect(fake.batches.map((b) => b.join("\n"))).toEqual([expect.stringContaining("docker network create"), runnerCleanupCommands(UUID).join("\n")]);
    });
  });
});

describe("CleanupGithubRunnerJob", () => {
  it("removes the runner's resources and the runner, then provisions the App's queued jobs", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      const id = await execution(db, app, { status: "completed", server_id: 1 });
      await q(db, "UPDATE deploy.github_runner_executions SET runner_id = 901 WHERE id = $1", [id]);
      const queued = await execution(db, app, { uuid: "exe0000000000000000000002", trigger_workflow_job_id: 9002 });
      const fake = fresh();
      expect(await cleanupRunner(depsOf(db, fake, { delete: async () => Promise.reject(new Error("Could not remove the runner from GitHub: Bad credentials")) }), ORG, id)).toEqual({ cleaned: true });
      expect(fake.batches).toEqual([runnerCleanupCommands(UUID)]);
      expect(fake.api).toEqual(["delete 901"]);
      expect(fake.created.map((c) => c.params)).toEqual([{ kind: "github-runner", orgId: ORG, job: "provision", executionId: String(queued) }]);
    });
  });
  it("never touches a transferred server's runners", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      const id = await execution(db, app, { status: "completed", server_id: 1 });
      await q(db, `UPDATE deploy.servers SET server_metadata = '{"transfer":{"status":"transferred"}}' WHERE id = 1`);
      const fake = fresh();
      expect(await cleanupRunner(depsOf(db, fake), ORG, id)).toEqual({ cleaned: false });
      expect(fake.batches).toEqual([]);
    });
  });
});

// ── The webhook ─────────────────────────────────────────────────────────────────────────────────────────────

const APP = { id: "1", installation_id: 4441 };
const payload = (action: string, job: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
  action,
  installation: { id: 4441 },
  repository: { full_name: "acme/app" },
  workflow_job: { id: 9001, run_id: 55, html_url: "https://github.com/acme/app/actions/runs/55/job/9001", workflow_name: "CI", name: "test", labels: ["self-hosted", "coolify"], ...job },
  ...over,
});

describe("Github::handleWorkflowJob()", () => {
  async function demand(db: TransactionalSqlExecutor, body: unknown, events: Record<string, string | Error> = {}) {
    const dispatched: string[] = [];
    const answer = await withOrg(db, ORG, async (tx) => {
      const deps: WorkflowJobDeps = {
        store: sqlWorkflowJobStore(tx, ORG),
        workflowRunEvent: async (repo, runId) => {
          const e = events[`${repo}#${runId}`] ?? "push";
          if (e instanceof Error) throw e;
          return e;
        },
        dispatch: async (job, e: RunnerExecutionRow) => void dispatched.push(`${job} ${e.uuid.length === 24 ? "new" : e.uuid} ${e.status}`),
      };
      const appId = (await tx.execute<{ id: string }>("SELECT id FROM deploy.github_apps WHERE uuid = 'app0000000000000000000001'")).rows[0]!.id;
      return handleWorkflowJob(deps, { ...APP, id: appId }, body);
    });
    for (const job of answer.after) await job();
    return { answer: answer.answer, dispatched };
  }

  it("queues a matching job once and provisions it", async () => {
    await fixture.inCase(async (db) => {
      await runnerWorld(db);
      expect(await demand(db, payload("queued"))).toEqual({ answer: "Runner queued.", dispatched: ["provision new queued"] });
      expect(await demand(db, payload("queued"))).toEqual({ answer: "Runner queued.", dispatched: [] });
      const rows = await q(db, "SELECT status, trigger_workflow_job_id::text, workflow_job_id::text, workflow_job_html_url, workflow_name, job_name, repository_full_name, labels, is_pull_request, queued_at IS NOT NULL AS queued FROM deploy.github_runner_executions");
      expect(rows).toEqual([
        { status: "queued", trigger_workflow_job_id: "9001", workflow_job_id: "9001", workflow_job_html_url: "https://github.com/acme/app/actions/runs/55/job/9001", workflow_name: "CI", job_name: "test", repository_full_name: "acme/app", labels: ["self-hosted", "coolify"], is_pull_request: false, queued: true },
      ]);
    });
  });

  it("answers Coolify's texts for jobs it does not take", async () => {
    await fixture.inCase(async (db) => {
      await runnerWorld(db);
      expect((await demand(db, payload("queued", { id: 0 }))).answer).toBe("Nothing to do. No workflow job found.");
      expect((await demand(db, payload("queued", {}, { installation: { id: 1 } }))).answer).toBe("Nothing to do. The job belongs to another installation of the GitHub App.");
      expect((await demand(db, payload("queued", { labels: ["self-hosted"] }))).answer).toBe("Nothing to do. No runner configuration matches the job labels.");
      expect((await demand(db, payload("queued", {}), { "acme/app#55": "pull_request" })).answer).toBe("Nothing to do. The runner configuration does not allow pull request jobs.");
      // When the run cannot be read, the job counts as no pull request job (the hook still refuses it).
      expect((await demand(db, payload("queued", {}), { "acme/app#55": new Error("timeout") })).answer).toBe("Runner queued.");
      expect((await demand(db, payload("waiting"))).answer).toBe("Nothing to do.");
    });
  });

  it("marks the runner running and completes it with its cleanup", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      await execution(db, app, { status: "idle", server_id: 1, runner_name: `coolify-runner-${UUID}` });
      expect(await demand(db, payload("in_progress", { runner_name: `coolify-runner-${UUID}` }))).toEqual({ answer: "Runner marked running.", dispatched: [] });
      expect((await q(db, "SELECT status, started_at IS NOT NULL AS started FROM deploy.github_runner_executions"))[0]).toEqual({ status: "running", started: true });
      expect(await demand(db, payload("completed", { runner_name: `coolify-runner-${UUID}`, conclusion: "success" }))).toEqual({ answer: "Runner cleanup queued.", dispatched: [`cleanup ${UUID} running`] });
      expect((await q(db, "SELECT status, conclusion, completed_at IS NOT NULL AS done FROM deploy.github_runner_executions"))[0]).toEqual({ status: "completed", conclusion: "success", done: true });
    });
  });

  it("gives the original job a new runner when another job took this one", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      await execution(db, app, { status: "idle", server_id: 1, runner_name: `coolify-runner-${UUID}`, provision_attempts: 1 });
      // GitHub gave the runner job 9100, which has no execution of its own.
      expect(await demand(db, payload("in_progress", { id: 9100, runner_name: `coolify-runner-${UUID}` }))).toEqual({ answer: "Runner marked running.", dispatched: ["provision new queued"] });
      const rows = await q(db, "SELECT uuid = $1 AS same, status, trigger_workflow_job_id::text, workflow_job_id::text, provision_attempts FROM deploy.github_runner_executions ORDER BY id", [UUID]);
      expect(rows).toEqual([
        { same: true, status: "running", trigger_workflow_job_id: "9100", workflow_job_id: "9100", provision_attempts: 1 },
        { same: false, status: "queued", trigger_workflow_job_id: "9001", workflow_job_id: "9001", provision_attempts: 1 },
      ]);
    });
  });

  it("cancels the queued runner of a job that ended without one", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      await execution(db, app);
      expect(await demand(db, payload("completed", { runner_name: "github-hosted-1" }))).toEqual({ answer: "Queued runner cancelled.", dispatched: [] });
      expect((await q(db, "SELECT status, error_message FROM deploy.github_runner_executions"))[0]).toEqual({ status: "cancelled", error_message: "The job ended before a runner started." });
    });
  });
});

// ── DP-224: ReconcileGithubRunnersJob and DeregisterGithubRunnerJob ─────────────────────────────────────────

const NOW = new Date("2026-11-20T10:11:12Z");
const container = (uuid: string, state: string) => `${uuid} coolify-runner-${uuid} ${state}`;

describe("ReconcileGithubRunnersJob's checks", () => {
  it("parses the runner containers", () => {
    const parsed = parseRunnerContainers(`\n${container("abc1", "running")}\n abc1 coolify-runner-abc1-dind exited \nBAD x y\n${container("def2", "paused")}\r\nonly two\n`);
    expect([...parsed].map(([k, v]) => [k, Object.fromEntries(v)])).toEqual([
      ["abc1", { "coolify-runner-abc1": "running", "coolify-runner-abc1-dind": "exited" }],
      ["def2", { "coolify-runner-def2": "paused" }],
    ]);
  });
  it("fails, cancels or times out a runner as failureFor() does", () => {
    const base = { uuid: "u1", status: "idle", updated_at: "2026-11-20 10:10:00", ready_at: null, started_at: null } as unknown as RunnerExecutionRow;
    const config = { idle_timeout: 10, job_timeout: 360 };
    const running = new Map([["coolify-runner-u1", "running"]]);
    expect(runnerFailure({ ...base, status: "provisioning", updated_at: "2026-11-20 09:51:11" }, config, undefined, NOW)).toEqual(["failed", "Provisioning did not finish in 20 minutes."]);
    expect(runnerFailure({ ...base, status: "provisioning", updated_at: "2026-11-20 09:51:13" }, config, undefined, NOW)).toBeNull();
    expect(runnerFailure(base, config, new Map([["coolify-runner-u1", "exited"]]), NOW)).toEqual(["failed", "The runner container stopped before GitHub reported a job result."]);
    expect(runnerFailure(base, config, undefined, NOW)).toEqual(["failed", "The runner container stopped before GitHub reported a job result."]);
    expect(runnerFailure(base, config, running, NOW)).toBeNull();
    expect(runnerFailure({ ...base, ready_at: "2026-11-20 10:01:11" }, config, running, NOW)).toEqual(["cancelled", "No job was assigned to the runner within 10 minutes."]);
    expect(runnerFailure({ ...base, ready_at: "2026-11-20 10:01:11" }, null, running, NOW)).toBeNull();
    expect(runnerFailure({ ...base, status: "running", started_at: "2026-11-20 04:11:11" }, config, new Map([["coolify-runner-u1", "restarting"]]), NOW)).toEqual(["timed_out", "The job ran longer than 360 minutes."]);
  });
});

describe("ReconcileGithubRunnersJob", () => {
  it("cleans up stopped and timed out runners and orphaned containers of a server", async () => {
    await fixture.inCase(async (db) => {
      const { app, configId } = await runnerWorld(db);
      const fine = await execution(db, app, { uuid: "exe0000000000000000000001", status: "idle", server_id: 1, github_runner_config_id: configId });
      const stopped = await execution(db, app, { uuid: "exe0000000000000000000002", status: "running", server_id: 1, github_runner_config_id: configId, trigger_workflow_job_id: 9002 });
      const idle = await execution(db, app, { uuid: "exe0000000000000000000003", status: "idle", server_id: 1, github_runner_config_id: configId, trigger_workflow_job_id: 9003 });
      await q(db, "UPDATE deploy.github_runner_executions SET ready_at = '2026-11-20 10:05:00', updated_at = '2026-11-20 10:05:00' WHERE id = $1", [fine]);
      await q(db, "UPDATE deploy.github_runner_executions SET ready_at = '2026-11-20 09:00:00' WHERE id = $1", [idle]);
      const fake = fresh();
      fake.answers.push([RUNNER_LIST_COMMAND, { out: [container("exe0000000000000000000001", "running"), container("exe0000000000000000000002", "exited"), container("exe0000000000000000000003", "running"), container("orphan0000000000000000001", "exited")].join("\n") }]);
      const deps = { ...depsOf(db, fake), now: () => NOW };
      expect(await reconcileRunnerServer(deps, ORG, "1")).toEqual({ finished: 2, orphans: 1 });
      const rows = await q(db, "SELECT id::text, status, error_message FROM deploy.github_runner_executions ORDER BY id");
      expect(rows).toEqual([
        { id: String(fine), status: "idle", error_message: null },
        { id: String(stopped), status: "failed", error_message: "The runner container stopped before GitHub reported a job result." },
        { id: String(idle), status: "cancelled", error_message: "No job was assigned to the runner within 10 minutes." },
      ]);
      expect(fake.created.map((c) => c.params)).toEqual([
        { kind: "github-runner", orgId: ORG, job: "cleanup", executionId: String(stopped) },
        { kind: "github-runner", orgId: ORG, job: "cleanup", executionId: String(idle) },
      ]);
      expect(fake.batches).toEqual([[RUNNER_LIST_COMMAND], runnerCleanupCommands("orphan0000000000000000001")]);
    });
  });

  it("removes the runners of deleted servers and deregisters them", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      const gone = await execution(db, app, { status: "running", server_id: 999 });
      await q(db, "UPDATE deploy.github_runner_executions SET runner_id = 4242 WHERE id = $1", [gone]);
      await execution(db, app, { uuid: "exe0000000000000000000002", status: "provisioning", server_id: null, trigger_workflow_job_id: 9002 });
      await execution(db, app, { uuid: "exe0000000000000000000003", status: "completed", server_id: 999, trigger_workflow_job_id: 9003 });
      const fake = fresh();
      expect(await removeRunnersOfDeletedServers(depsOf(db, fake))).toBe(2);
      expect((await q(db, "SELECT uuid FROM deploy.github_runner_executions")).map((r) => r.uuid)).toEqual(["exe0000000000000000000003"]);
      expect(fake.created.map((c) => c.params)).toEqual([{ kind: "github-runner-deregister", orgId: ORG, githubAppId: String(app), runnerId: "4242" }]);
    });
  });

  it("times out queued jobs that waited longer than the App's longest wait, and provisions the others", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      await q(db, "UPDATE deploy.github_runner_configs SET capacity_wait_timeout = 30");
      const old = await execution(db, app);
      const recent = await execution(db, app, { uuid: "exe0000000000000000000002", trigger_workflow_job_id: 9002 });
      await q(db, "UPDATE deploy.github_runner_executions SET queued_at = '2026-11-20 09:40:00' WHERE id = $1", [old]);
      await q(db, "UPDATE deploy.github_runner_executions SET queued_at = '2026-11-20 10:00:00' WHERE id = $1", [recent]);
      const fake = fresh();
      expect(await reconcileQueuedRunners({ ...depsOf(db, fake), now: () => NOW })).toEqual({ timedOut: 1, apps: 1 });
      expect(await q(db, "SELECT status, error_message FROM deploy.github_runner_executions ORDER BY id")).toEqual([
        { status: "timed_out", error_message: "No runner server had free capacity within 30 minutes." },
        { status: "queued", error_message: null },
      ]);
      expect(fake.created.map((c) => c.params)).toEqual([{ kind: "github-runner", orgId: ORG, job: "provision", executionId: String(recent) }]);
    });
  });

  it("reconciles twice a minute apart, on the servers that have runners", async () => {
    await fixture.inCase(async (db) => {
      await runnerWorld(db);
      const names: string[] = [];
      await runReconcileJob(steps(names, []), { ...depsOf(db, fresh()), now: () => NOW });
      expect(names).toEqual(["servers 1", "server 1 1", "deleted servers 1", "queued 1", "minute 2 60s", "servers 2", "server 1 2", "deleted servers 2", "queued 2"]);
      expect(await runGithubRunnersReconcileCron({}, NOW)).toBeNull();
    });
  });
});

describe("DeregisterGithubRunnerJob", () => {
  it("removes the runner at GitHub, and only logs a failure", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      const fake = fresh();
      expect(await deregisterRunner(depsOf(db, fake), { kind: "github-runner-deregister", orgId: ORG, githubAppId: String(app), runnerId: "77" })).toEqual({ removed: true });
      expect(fake.api).toEqual(["delete 77"]);
      expect(await deregisterRunner(depsOf(db, fresh(), { delete: async () => Promise.reject(new Error("Could not remove the runner from GitHub: Bad credentials")) }), { kind: "github-runner-deregister", orgId: ORG, githubAppId: String(app), runnerId: "78" })).toEqual({ removed: false });
    });
  });
  it("is dispatched for a runner whose execution was deleted while it started", async () => {
    await fixture.inCase(async (db) => {
      const { app } = await runnerWorld(db);
      const id = await execution(db, app);
      const fake = fresh();
      const deps = depsOf(db, fake, {
        jit: async () => {
          await q(db, "DELETE FROM deploy.github_runner_executions WHERE id = $1", [id]);
          return { runner_id: 779, encoded_jit_config: "SECRET-JIT" };
        },
      });
      expect(await runGithubRunnerJob(steps([], []), deps, { kind: "github-runner", orgId: ORG, job: "provision", executionId: id })).toEqual(["stopped"]);
      expect(fake.created.map((c) => c.params)).toEqual([{ kind: "github-runner-deregister", orgId: ORG, githubAppId: String(app), runnerId: "779" }]);
    });
  });
  it("leaves a deleted server's runner rows to the reconcile, and a transferred server's to the other instance", async () => {
    await fixture.inCase(async (db) => {
      const { app, configId } = await runnerWorld(db);
      await execution(db, app, { status: "running", server_id: 1, github_runner_config_id: configId });
      await withOrg(db, ORG, (tx) => deleteServer(tx, 1));
      expect(await q(db, "SELECT count(*)::int AS n FROM deploy.github_runner_configs")).toEqual([{ n: 0 }]);
      expect(await q(db, "SELECT count(*)::int AS n FROM deploy.github_runner_executions")).toEqual([{ n: 1 }]);
    });
    await fixture.inCase(async (db) => {
      const { app, configId } = await runnerWorld(db);
      await execution(db, app, { status: "running", server_id: 1, github_runner_config_id: configId });
      await q(db, `UPDATE deploy.servers SET server_metadata = '{"transfer":{"status":"transferred"}}' WHERE id = 1`);
      await withOrg(db, ORG, (tx) => deleteServer(tx, 1));
      expect(await q(db, "SELECT count(*)::int AS n FROM deploy.github_runner_executions")).toEqual([{ n: 0 }]);
    });
  });
});
