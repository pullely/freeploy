// The deployments — a Docker image (DP-56), and the builds on the server: a Dockerfile in a public repository,
// a pasted Dockerfile, Nixpacks and a static site (DP-61) — replayed against Coolify's own PHP. fixtures/deployments/goldens.json
// holds, for every case of cases.json, what coollabsio/coolify@91b7e3e's real ApplicationDeploymentJob did on a
// faked server: each SSH process it started (script and stdin), the deployment log it wrote, the statuses it
// left, how long it slept, what it notified and queued, and what it threw. Here the engine runs every one of
// those cases against an executor that plays the same server: it must start the same processes in the same
// order, and leave the same log and the same statuses. Nothing is deployed anywhere: until the SSH executor is
// deployed (WAITING.md W3) this replay and the PHP goldens are the only proof the engine has.
import { goldenRun, runCases, type GoldenLog, type GoldenRun, type Response, type RunCase } from "./deployment-goldens";
import { compactLogs, contextOf, depsOf, newWorld, replayExecutor, withoutFingerprint, type World } from "./deployment-fixtures";
import { DEPLOYMENT_STEPS, initialState, runDeployment, runStep, thrownText, type DeploymentEffect, type DeploymentExecutor, type EngineState } from "@deploy-core-worker/deployments/engine";
import { buildSecretsHashKey, hmacSha256Hex } from "@deploy-core-worker/deployments/build";

/**
 * "Coolify" reads "Freeploy" in what Freeploy says; the commands and the names on the server stay Coolify's. A
 * GitHub API message (DP-72) has line breaks where Coolify's has <br>.
 */
const brand = (text: string): string => text.replace(/Coolify/g, "Freeploy").replace(/<br>/g, "\n");

/**
 * The log Coolify wrote, as Freeploy must write it: its own name in the messages, and without the two hidden
 * lines that name a PHP source file and line ("Location: …" and "at …") — the engine has no such place to name.
 */
function expectedLogs(logs: GoldenLog[]): GoldenLog[] {
  return logs.filter((entry) => !(entry.hidden && (/^Location: .+:\d+$/.test(entry.output) || /^at .+:\d+$/.test(entry.output)))).map((entry) => ({ ...entry, output: brand(entry.output) }));
}

/** The jobs a deployment queued, as Laravel's Queue::pushedJobs() lists them: by class, in the order each class was first queued. */
const jobs = (effects: DeploymentEffect[]): string[] => {
  const names = effects.filter((e): e is Extract<DeploymentEffect, { type: "job" }> => e.type === "job").map((e) => e.job);
  return [...new Set(names)].flatMap((name) => names.filter((n) => n === name));
};
/** DP-143: the statuses of the pull request updates (ApplicationPullRequestUpdateJob) a preview deployment queued. */
const pullRequestUpdates = (effects: DeploymentEffect[]): string[] =>
  effects.flatMap((e) => (e.type === "job" && e.job === "ApplicationPullRequestUpdateJob" ? [e.status] : []));
const notifications = (effects: DeploymentEffect[]): string[] => effects.filter((e): e is Extract<DeploymentEffect, { type: "notify" }> => e.type === "notify").map((e) => e.notification);

async function replay(run: RunCase, golden: GoldenRun): Promise<{ world: World; state: EngineState }> {
  const world = newWorld(run);
  const ctx = contextOf(run);
  const deps = depsOf(world, replayExecutor(world, golden.processes, run.cancelOn), run);
  const state = await runDeployment(deps, ctx);
  return { world, state };
}

/**
 * The runs whose deployment Coolify started: the others never reach the job (the queue's own tests have them). DP-207: a
 * multi-server run is several deployments, replayed in deployments-multi-server.test.ts.
 */
const started = runCases.filter((run) => {
  // DP-219: a run with image scanning is replayed with the scans' store, in deployments-scan-gate.test.ts.
  if (run.id.startsWith("multi.") || run.id.startsWith("scangate.")) return false;
  const golden = goldenRun(run.id);
  return golden.deployment !== null && golden.deployment.status !== "queued";
});

/** The build packs of DP-61, by the prefix of their cases: a pasted Dockerfile is a "simple" one. */
const BUILD_PACKS = ["simple", "dockerfile", "nixpacks", "static"] as const;
const packOf = (run: RunCase): string => run.id.split(".")[0]!;

describe("the deployments, replayed against Coolify's ApplicationDeploymentJob", () => {
  it("has a golden run for every case, and enough of them", () => {
    expect(started.length).toBeGreaterThanOrEqual(120);
    for (const run of runCases) expect(goldenRun(run.id)).toBeDefined();
  });

  it.each(BUILD_PACKS)("has at least 25 golden runs of the %s build pack, with builds that end well and builds that fail", (pack) => {
    const runs = started.filter((run) => packOf(run) === pack);
    expect(runs.length).toBeGreaterThanOrEqual(25);
    const statuses = runs.map((run) => goldenRun(run.id).deployment!.status);
    expect(statuses.filter((status) => status === "finished").length).toBeGreaterThanOrEqual(15);
    expect(statuses.filter((status) => status === "failed").length).toBeGreaterThanOrEqual(5);
    // … and they are not one build twenty-five times: the build scripts differ.
    const scripts = runs.map((run) => goldenRun(run.id).processes.find((p) => p.script.includes("tee /artifacts/build.sh"))?.script).filter((script) => script !== undefined);
    expect(new Set(scripts).size).toBeGreaterThanOrEqual(pack === "static" ? 5 : 15);
  });

  it.each(started.map((run) => [run.id, run.about, run] as const))("%s — %s", async (_id, _about, run) => {
    const golden = goldenRun(run.id);
    const { world, state } = await replay(run, golden);

    // Every process Coolify started, and no other: the executor refuses a different one on the way.
    expect(world.mismatch).toBeNull();
    expect(world.processes.map((p) => p.script)).toEqual(golden.processes.map((p) => p.script));
    // A Docker Compose file's build fingerprint is Freeploy's own (DP-136): its value is left out.
    expect(world.processes.map((p) => withoutFingerprint(p.input ?? null))).toEqual(golden.processes.map((p) => withoutFingerprint(p.input ?? null)));
    // The log, entry by entry.
    expect(compactLogs(world.deployment.logs)).toEqual(expectedLogs(golden.deployment!.logs ?? []));
    // The deployment row.
    expect(world.deployment.status).toBe(golden.deployment!.status);
    expect(world.deployment.finishedAt).toBe(golden.deployment!.finished_at !== null);
    expect(world.deployment.deployStartedAt).toBe(golden.deployment!.deploy_started_at !== null);
    // The application row.
    expect(world.application).toEqual(golden.application);
    // What a build leaves: the commit and its message on the deployment; on the application the health check a
    // Dockerfile declares, the SSH host keys git accepted and the variables Nixpacks needs.
    expect(world.build.commit).toBe(golden.deployment!.commit);
    expect(world.build.commitMessage).toBe(golden.deployment!.commit_message);
    expect(world.build.healthcheck).toEqual({
      health_check_enabled: golden.build.health_check_enabled,
      health_check_interval: golden.build.health_check_interval,
      health_check_timeout: golden.build.health_check_timeout,
      health_check_retries: golden.build.health_check_retries,
      health_check_start_period: golden.build.health_check_start_period,
      custom_healthcheck_found: golden.build.custom_healthcheck_found,
    });
    expect(world.build.gitSshKnownHosts).toBe(golden.build.git_ssh_known_hosts);
    if (world.compose) {
      // DP-136: the variables the Compose parser created, production and preview, in the order Coolify created them.
      const made = world.compose.rows().environmentVariables.slice(run.variables.length * 2);
      expect(made.map((variable) => ({ key: variable.key, value: variable.value, is_preview: variable.is_preview }))).toEqual(golden.build.createdVariables);
    } else {
      // Each variable the job created; its preview copy is the model's created hook, which the SQL store repeats.
      expect(world.build.createdVariables).toEqual(golden.build.createdVariables.filter((variable) => !variable.is_preview));
      expect(golden.build.createdVariables.filter((variable) => variable.is_preview)).toEqual(world.build.createdVariables.map((variable) => ({ ...variable, is_preview: true })));
    }
    // Sleeps, notifications, the jobs it hands on, and how the job ends.
    expect(world.sleeps).toEqual(golden.sleeps);
    expect(notifications(world.effects)).toEqual(golden.notifications);
    expect(jobs(world.effects)).toEqual(golden.jobs);
    expect(thrownText(state)).toBe(golden.thrown === null ? null : brand(golden.thrown));
    expect(state.next).toBe("done");
    // DP-143: a preview's domains as the job left them, and the pull request updates it queued.
    if (golden.preview !== undefined) {
      expect(world.preview!.fqdn).toBe(golden.preview.after.fqdn);
      expect(world.preview!.domain_port_overrides).toEqual(golden.preview.after.domain_port_overrides === null ? null : JSON.parse(golden.preview.after.domain_port_overrides));
      expect(pullRequestUpdates(world.effects)).toEqual(golden.preview.pullRequestUpdates);
      // DP-149: a Compose application's preview, its per-service domains (generate_preview_fqdn_compose()).
      if ("docker_compose_domains" in golden.preview.after) expect(world.preview!.docker_compose_domains).toBe(golden.preview.after.docker_compose_domains);
    }
    // DP-72, a private Git source: what was asked of GitHub (Freeploy asks for one installation token where the
    // job asks twice) and the repository id stored.
    if (golden.github !== undefined) {
      const asked = (list: Array<{ method: string; url: string }>) => list.filter((r) => !r.url.endsWith("/access_tokens")).map((r) => `${r.method} ${r.url}`);
      expect(asked(world.github)).toEqual(asked(golden.github));
      expect(world.github.some((r) => r.url.endsWith("/access_tokens"))).toBe(golden.github.some((r) => r.url.endsWith("/access_tokens")));
      if (run.oauthApp === undefined) expect(world.repositoryProjectId).toBe(golden.repository_project_id ?? null);
    }
    // DP-176: the access token a GitLab or Gitea App has after the job (a refresh stored a new one).
    if (golden.oauthAccessToken !== undefined) expect(world.oauthTokens?.access_token ?? run.oauthApp?.access_token ?? null).toBe(golden.oauthAccessToken);
  });

  it.each(["ghapp", "deploykey"])("has at least 15 golden runs of a private repository through %s, with builds that end well and builds that fail", (prefix) => {
    const runs = started.filter((run) => packOf(run) === prefix);
    expect(runs.length).toBeGreaterThanOrEqual(15);
    const statuses = runs.map((run) => goldenRun(run.id).deployment!.status);
    expect(statuses.filter((status) => status === "finished").length).toBeGreaterThanOrEqual(10);
    expect(statuses.filter((status) => status === "failed").length).toBeGreaterThanOrEqual(2);
    // Each clones with its own credentials: the token in the URL, or the deploy key's identity file.
    const clone = (run: RunCase) => goldenRun(run.id).processes.find((p) => p.script.includes(" clone "))?.script ?? "";
    for (const run of runs.filter((r) => goldenRun(r.id).deployment!.status === "finished")) {
      expect(clone(run)).toContain(prefix === "ghapp" ? "x-access-token:" : "-i /root/.ssh/id_rsa_coolify_");
    }
  });
});

describe("the preview deployments (DP-143)", () => {
  const previews = started.filter((run) => packOf(run) === "preview");

  it("has golden runs of every build pack's preview, from every kind of source, that end well and that fail", () => {
    expect(previews.length).toBeGreaterThanOrEqual(40);
    const statuses = previews.map((run) => goldenRun(run.id).deployment!.status);
    expect(statuses.filter((s) => s === "finished").length).toBeGreaterThanOrEqual(30);
    expect(statuses.filter((s) => s === "failed").length).toBeGreaterThanOrEqual(5);
    for (const kind of ["dockerfile", "nixpacks", "static", "dockerimage", "ghapp", "deploykey"]) expect(previews.some((run) => run.id.startsWith(`preview.${kind}.`))).toBe(true);
  });

  it("each runs its pull request's container, under its preview's domain, from its own folder", () => {
    for (const run of previews.filter((r) => goldenRun(r.id).deployment!.status === "finished")) {
      const golden = goldenRun(run.id);
      const compose = golden.processes.find((p) => /docker-compose-pr-7\.yaml > \/dev\/null$/.test(p.script));
      // DP-149: a Compose preview's services are "<service>-<uuid>-pr-7".
      expect(compose?.input).toMatch(/container_name: (app0000000000000000000001|web|(web|web-pr-7)-app0000000000000000000001)-pr-7\n/);
      expect(compose?.input).toContain("coolify.pullRequestId=7");
      const fqdn = golden.preview!.after.fqdn;
      if (fqdn !== null) expect(compose?.input).toContain(`Host(\`${new URL(fqdn).host}\`)`);
    }
    // A GitHub source's pull request is fetched after the clone.
    const clone = goldenRun("preview.dockerfile.first").processes.find((p) => p.script.includes(" clone "))!.script;
    expect(clone).toContain("git fetch origin '\\''pull/7/head:pr-7-coolify'\\''");
  });
});

describe("a build on a build server (DP-156)", () => {
  const runs = started.filter((run) => packOf(run) === "buildserver");

  it("has golden runs on a build server, of every build pack, that end well and that fail", () => {
    expect(runs.length).toBeGreaterThanOrEqual(15);
    const statuses = runs.map((run) => goldenRun(run.id).deployment!.status);
    expect(statuses.filter((s) => s === "finished").length).toBeGreaterThanOrEqual(8);
    expect(statuses.filter((s) => s === "failed").length).toBeGreaterThanOrEqual(5);
    for (const id of ["buildserver.dockerfile", "buildserver.nixpacks", "buildserver.static", "buildserver.simple", "buildserver.preview"]) expect(runs.some((run) => run.id === id)).toBe(true);
  });

  it.each(runs.map((run) => [run.id, run] as const))("%s: the job picks the build server Coolify's job picked", async (_id, run) => {
    const golden = goldenRun(run.id);
    const world = newWorld(run);
    await runDeployment(depsOf(world, replayExecutor(world, golden.processes, run.cancelOn), run), contextOf(run));
    expect(world.mismatch).toBeNull();
    const picked = golden.deployment!.logs?.some((entry) => entry.output.startsWith("Found a suitable build server")) ?? false;
    expect(world.buildServerId).toBe(picked ? golden.deployment!.build_server_id : null);
  });

  it("builds and pushes on the build server, then pulls and starts on the deployment server", () => {
    const processes = goldenRun("buildserver.dockerfile").processes;
    const on = (text: string): string | undefined => processes.find((p) => p.script.includes(text))?.server;
    expect(on("bash /artifacts/build.sh")).toBe("builder");
    expect(on("docker push")).toBe("builder");
    expect(on("up --pull always --build -d")).toBeUndefined();
    // The helper of a build server is in no Docker network of the deployment.
    expect(processes.find((p) => p.script.startsWith("docker run -d --name"))?.server).toBe("builder");
  });
});

describe("DP-319: a build on a build server for a Docker Swarm server", () => {
  /** The case's responses (each with the server it answers, as emit.php's) to whatever runs: the commands and where. */
  function scripted(world: World, responses: Array<Response & { server?: string }>, ran: Array<{ script: string; server: string | null }>, server: string | null): DeploymentExecutor {
    const matched = new Map<number, number>();
    return {
      async run(process, onOutput) {
        world.processes.push(process);
        ran.push({ script: process.script, server });
        let answer: Omit<Response, "match" | "sequence"> = {};
        for (const [index, rule] of responses.entries()) {
          if (!process.script.includes(rule.match) || (rule.server !== undefined && rule.server !== server)) continue;
          const count = (matched.get(index) ?? 0) + 1;
          matched.set(index, count);
          answer = rule.sequence ? (rule.sequence[count - 1] ?? rule.sequence[rule.sequence.length - 1]!) : rule;
          break;
        }
        if (answer.output) await onOutput?.("out", answer.output);
        if (answer.errorOutput) await onOutput?.("err", answer.errorOutput);
        return { exitCode: answer.exitCode ?? 0, stdout: answer.output ?? "", stderr: answer.errorOutput ?? "" };
      },
    };
  }

  /** buildserver.<suffix>, on a Swarm manager whose destination is the overlay network (as swarm-cases.py makes a run). */
  function swarmRun(suffix: string): RunCase {
    const run = JSON.parse(JSON.stringify(runCases.find((r) => r.id === `buildserver.${suffix}`)!)) as RunCase;
    run.serverSettings = { ...run.serverSettings, is_swarm_manager: true };
    run.destination = { name: "coolify-overlay", network: "coolify-overlay" };
    return run;
  }

  it.each(["dockerfile", "deployment-only"])("buildserver.%s: builds and pushes on the build server, then the Swarm server deploys the stack", async (suffix) => {
    const run = swarmRun(suffix);
    const world = newWorld(run);
    const ran: Array<{ script: string; server: string | null }> = [];
    const deps = depsOf(world, scripted(world, run.responses, ran, null), run);
    deps.buildExecutor = async (server) => scripted(world, run.responses, ran, server.name);
    const state = await runDeployment(deps, contextOf(run));
    expect(thrownText(state)).toBeNull();
    expect(world.deployment.status).toBe("finished");
    const on = (text: string) => ran.filter((p) => p.script.includes(text)).map((p) => p.server);
    expect(on("bash /artifacts/build.sh")).toEqual(["builder"]);
    expect(on("docker push")).toEqual(["builder"]);
    // The stack file of the Swarm server (generate_compose_file()'s deploy block) goes to it, and it deploys the stack.
    const uuid = run.application.uuid as string;
    const written = world.processes.find((p) => p.script.startsWith(`tee /data/coolify/applications/${uuid}/docker-compose.yaml`));
    expect(written?.input).toContain("deploy:");
    expect(ran.filter((p) => p.script.startsWith(`tee /data/coolify/applications/${uuid}/docker-compose.yaml`)).map((p) => p.server)).toEqual([null]);
    const stack = ran.filter((p) => p.script.includes("docker stack deploy"));
    expect(stack).toEqual([{ script: `docker stack deploy --detach=true --with-registry-auth -c /data/coolify/applications/${uuid}/docker-compose.yaml ${uuid}`, server: null }]);
    // No container started with Docker Compose, no health check: Swarm updates the service.
    expect(ran.some((p) => / up (--pull always )?--build -d/.test(p.script))).toBe(false);
    const logs = compactLogs(world.deployment.logs).map((e) => e.output);
    expect(logs).toContain("Rolling update started.");
    expect(logs).toContain("Rolling update completed.");
    expect(logs).not.toContain("Waiting for healthcheck to pass on the new container.");
  });
});

describe("a build, one step at a time", () => {
  // DP-72: the private repositories (ghapp, deploykey) too. DP-154: the file storages. DP-155: a non-root SSH user.
  // DP-157: a pasted Dockerfile's previews. DP-156: a build server. DP-182: a Docker Swarm server.
  const builds = started.filter((run) => [...BUILD_PACKS, "ghapp", "deploykey", "dockercompose", "preview", "files", "nonroot", "preview-simple", "buildserver", "swarm"].includes(packOf(run)));

  // What a Workflow keeps between two steps is the state as JSON, and it reads the rows again for every step.
  // Each golden build must come out the same that way: the same processes, log, sleeps and end.
  it.each(builds.map((run) => [run.id, run] as const))("%s", async (_id, run) => {
    const golden = goldenRun(run.id);
    const world = newWorld(run);
    const deps = depsOf(world, replayExecutor(world, golden.processes, run.cancelOn), run);
    let state = initialState(contextOf(run), deps.now());
    const visited: string[] = [];
    while (state.next !== "done") {
      visited.push(state.next);
      expect(visited.length).toBeLessThan(200);
      state = await runStep(deps, contextOf(run), JSON.parse(JSON.stringify(state)) as EngineState);
      if (state.wait) world.sleeps.push(...(state.wait.ticks ? Array<number>(state.wait.seconds).fill(1) : [state.wait.seconds]));
    }
    expect(world.mismatch).toBeNull();
    expect(world.processes.map((p) => ({ ...p, ...(p.input === undefined ? {} : { input: withoutFingerprint(p.input) }) }))).toEqual(golden.processes.map((p) => ({ script: p.script, ...(p.input === undefined ? {} : { input: withoutFingerprint(p.input) }) })));
    expect(compactLogs(world.deployment.logs)).toEqual(expectedLogs(golden.deployment!.logs ?? []));
    expect(world.sleeps).toEqual(golden.sleeps);
    expect(world.deployment.status).toBe(golden.deployment!.status);
    expect(thrownText(state)).toBe(golden.thrown === null ? null : brand(golden.thrown));
    for (const step of visited) expect(DEPLOYMENT_STEPS).toContain(step);
  });

  it("goes through the steps of its build pack: source, compose file, build, .env file, rolling update", async () => {
    const steps = async (id: string): Promise<string[]> => {
      const run = runCases.find((r) => r.id === id)!;
      const world = newWorld(run);
      const deps = depsOf(world, replayExecutor(world, goldenRun(id).processes));
      let state = initialState(contextOf(run), deps.now());
      const visited: string[] = [];
      while (state.next !== "done") {
        visited.push(state.next);
        state = await runStep(deps, contextOf(run), JSON.parse(JSON.stringify(state)) as EngineState);
      }
      return visited;
    };
    expect(await steps("dockerfile.first")).toEqual(["start", "detect", "prepare", "source", "configure", "build", "env", "deploy", "health", "drain", "remove_old", "post", "finish"]);
    // The image of the commit is there and nothing of its build changed: no build.
    expect(await steps("nixpacks.image-exists.same")).toEqual(["start", "detect", "prepare", "source", "configure", "env", "deploy", "health", "drain", "remove_old", "post", "finish"]);
    // A restart whose image is gone deploys in full, from the build pack's start.
    expect(await steps("static.restart.no-image")).toEqual(["start", "detect", "restart", "prepare", "source", "configure", "build", "env", "deploy", "health", "drain", "remove_old", "post", "finish"]);
    // A dropped connection during the clone: the source step waits, and goes on where it was.
    expect(await steps("dockerfile.clone-retry")).toEqual(["start", "detect", "prepare", "source", "source", "configure", "build", "env", "deploy", "health", "drain", "remove_old", "post", "finish"]);
    // A restart of a pasted Dockerfile looks for its image after the compose file, and writes that file again.
    expect(await steps("simple.restart")).toEqual(["start", "detect", "prepare", "source", "configure", "build", "configure", "env", "deploy", "health", "drain", "remove_old", "post", "finish"]);
    // A failed build: failed(), then the cleanup.
    expect(await steps("nixpacks.build-fails")).toEqual(["start", "detect", "prepare", "source", "configure", "build", "failed", "finish"]);
  });
});

describe("the engine, where no golden run reaches", () => {
  const base = runCases.find((run) => run.id === "run.rolling")!;

  it("a variable the job created is read once: from the state, or from the rows when they were read again", async () => {
    const run = runCases.find((r) => r.id === "nixpacks.laravel")!;
    const golden = goldenRun(run.id);
    const world = newWorld(run);
    const deps = depsOf(world, replayExecutor(world, golden.processes));
    let state = initialState(contextOf(run), deps.now());
    while (state.next !== "done") {
      // As the Workflow's store would: what the job created is among the rows of the next step.
      const ctx = contextOf(run);
      for (const made of world.build.createdVariables) {
        ctx.variables.push({ id: 100 + ctx.variables.length, key: made.key, value: made.value, realValue: made.value, is_literal: false, is_multiline: false, is_runtime: true, is_buildtime: true, is_shown_once: false, referencesLockedSharedVariable: false });
      }
      state = await runStep(deps, ctx, JSON.parse(JSON.stringify(state)) as EngineState);
    }
    expect(world.mismatch).toBeNull();
    expect(world.processes.map((p) => p.script)).toEqual(golden.processes.map((p) => p.script));
    expect(world.build.createdVariables.map((v) => v.key)).toEqual(["NIXPACKS_PHP_FALLBACK_PATH", "NIXPACKS_PHP_ROOT_DIR"]);
  });

  it("an SSH host key another deployment saved meanwhile is kept, and the log says the new one was not saved", async () => {
    const run = runCases.find((r) => r.id === "dockerfile.known-hosts")!;
    const golden = goldenRun(run.id);
    const world = newWorld(run);
    const deps = depsOf(world, replayExecutor(world, golden.processes));
    const other = "git.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherKeyThatAnotherDeploymentSavedFirst00000000";
    // The other deployment's key arrives after this job read its application.
    const ctx = contextOf(run);
    world.build.gitSshKnownHosts = other;
    await runDeployment(deps, ctx);
    expect(world.mismatch).toBeNull();
    expect(world.build.gitSshKnownHosts).toBe(other);
    const outputs = compactLogs(world.deployment.logs);
    expect(outputs).toContainEqual({
      output: "Freeploy did not save the SSH host key of git.example.com (ssh-ed25519). Another deployment saved a different key of this type at the same time. Later deployments accept only the saved key.",
      type: "stderr",
    });
    expect(outputs.map((e) => e.output).filter((o) => o.startsWith("Saved the SSH host key"))).toEqual([]);
    expect(world.deployment.status).toBe("finished");
  });

  it("the key of the build secrets hash is derived from the deployment encryption key, one an org", async () => {
    const a = await buildSecretsHashKey("the-deployment-encryption-key", "00000000-0000-4000-8000-00000000000a");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await buildSecretsHashKey("the-deployment-encryption-key", "00000000-0000-4000-8000-00000000000a")).toBe(a);
    expect(await buildSecretsHashKey("the-deployment-encryption-key", "00000000-0000-4000-8000-00000000000b")).not.toBe(a);
    expect(a).not.toContain("the-deployment-encryption-key");
    expect(await buildSecretsHashKey(undefined, "00000000-0000-4000-8000-00000000000a")).toBe("");
    // hash_hmac('sha256', '', ''): an empty key is a key of zero bytes.
    expect(await hmacSha256Hex("", "")).toBe("b613679a0814d9ec772f95d778c35fc5ff1697c493715653c6c712144292c5ad");
  });

  it.each([
    // DP-156: a build server builds it (the buildserver.* golden runs); DP-203: a preserved repository is deployed (the preserve.* runs).
    ["a base directory that is no safe path", (ctx: ReturnType<typeof contextOf>) => void (ctx.build.base_directory = "/app; rm -rf /"), "RuntimeException: Invalid base_directory: contains forbidden characters."],
    ["a base directory that leaves the repository", (ctx: ReturnType<typeof contextOf>) => void (ctx.build.base_directory = "/app/../.."), "RuntimeException: Invalid base_directory: path traversal detected."],
  ])("a build with %s is refused before anything runs on the server", async (_what, change, thrown) => {
    const run = runCases.find((r) => r.id === "nixpacks.first")!;
    const world = newWorld(run);
    const ctx = contextOf(run);
    change(ctx);
    // failed() removes the container the deployment would have started; nothing else runs.
    const state = await runDeployment(depsOf(world, replayExecutor(world, goldenRun("run.server-not-functional").processes)), ctx);
    expect(world.processes).toHaveLength(1);
    expect(world.deployment.status).toBe("failed");
    expect(thrownText(state)).toBe(thrown);
  });

  it.each([
    ["App\\Models\\GitlabApp", "GitLab App"],
    ["App\\Models\\GiteaApp", "Gitea App"],
  ])("DP-176: a %s that is gone fails the deployment before any git command (ensureGitSourceExists())", async (sourceType, name) => {
    const run = runCases.find((r) => r.id === "oauth.gitlab")!;
    const world = newWorld(run);
    const ctx = { ...contextOf(run), oauthApp: null };
    Object.assign(ctx.build, { source_id: 12, source_type: sourceType });
    // Coolify's processes up to the git commands; failed()'s cleanup after them is answered as done.
    const replay = replayExecutor(world, goldenRun(run.id).processes);
    const executor: typeof replay = {
      run: async (process, onOutput) => {
        try {
          return await replay.run(process, onOutput);
        } catch {
          world.mismatch = null;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
      },
    };
    const state = await runDeployment(depsOf(world, executor, run), ctx);
    expect(world.deployment.status).toBe("failed");
    expect(thrownText(state)).toBe(`RuntimeException: The Git source of this application (${name} with ID 12) does not exist. Select a Git source on the Source page of the application, then deploy again.`);
    expect(world.processes.some((p) => p.script.includes("ls-remote") || p.script.includes(" clone "))).toBe(false);
  });

  it("is a list of steps: run one at a time, with the state kept between them, it does the same", async () => {
    const run = runCases.find((r) => r.id === "run.rolling.healthy")!;
    const golden = goldenRun(run.id);
    const world = newWorld(run);
    const deps = depsOf(world, replayExecutor(world, golden.processes));
    let state = initialState(contextOf(run), deps.now());
    const visited: string[] = [];
    while (state.next !== "done") {
      visited.push(state.next);
      // What a Workflow keeps between two steps: the state as JSON, and the rows read again.
      state = await runStep(deps, contextOf(run), JSON.parse(JSON.stringify(state)) as EngineState);
      if (state.wait) world.sleeps.push(...(state.wait.ticks ? Array<number>(state.wait.seconds).fill(1) : [state.wait.seconds]));
    }
    expect(world.processes.map((p) => p.script)).toEqual(golden.processes.map((p) => p.script));
    expect(compactLogs(world.deployment.logs)).toEqual(expectedLogs(golden.deployment!.logs ?? []));
    expect(world.sleeps).toEqual(golden.sleeps);
    expect(world.deployment.status).toBe("finished");
    // start, detect, prepare, configure, deploy, health (its start and two attempts), drain, remove_old, post, finish.
    expect(visited).toEqual(["start", "detect", "prepare", "configure", "deploy", "health", "health", "health", "drain", "remove_old", "post", "finish"]);
    for (const step of visited) expect(DEPLOYMENT_STEPS).toContain(step);
  });

  it("a deployment that was cancelled before its job started runs nothing", async () => {
    const world = newWorld(base);
    world.deployment.status = "cancelled-by-user";
    const state = await runDeployment(depsOf(world, replayExecutor(world, [])), contextOf(base));
    expect(world.processes).toEqual([]);
    expect(compactLogs(world.deployment.logs)).toEqual([{ output: "Deployment was cancelled before starting." }]);
    expect(world.deployment.status).toBe("cancelled-by-user");
    expect(world.effects).toEqual([]);
    expect(state.thrown).toBeNull();
  });

  it("after a deployment ends, the queue advances: what the store started is dispatched", async () => {
    const golden = goldenRun(base.id);
    const world = newWorld(base);
    world.startNext = ["dep-next-1", "dep-next-2"];
    await runDeployment(depsOf(world, replayExecutor(world, golden.processes)), contextOf(base));
    expect(world.nextQueuedCalls).toEqual([{ applicationId: 1, serverId: 1 }]);
    expect(world.effects.filter((e) => e.type === "dispatch")).toEqual([
      { type: "dispatch", deploymentUuid: "dep-next-1" },
      { type: "dispatch", deploymentUuid: "dep-next-2" },
    ]);
    // The broadcasts Coolify sends, in their order.
    expect(world.effects.filter((e) => e.type === "event").map((e) => (e as { event: string }).event)).toEqual(["ApplicationConfigurationChanged", "ServiceStatusChanged"]);
  });

  it("DP-226: an application in maintenance mode asks for syncMaintenancePage() once it finished; one that is not does not", async () => {
    const golden = goldenRun(base.id);
    const world = newWorld(base);
    const ctx = contextOf(base);
    ctx.application.is_maintenance_enabled = true;
    await runDeployment(depsOf(world, replayExecutor(world, golden.processes)), ctx);
    expect(world.mismatch).toBeNull();
    // After the status check, as post_deployment() runs it after the post-deployment command.
    expect(jobs(world.effects)).toEqual([...golden.jobs, "SyncMaintenancePage"]);
    expect(world.effects.find((e) => e.type === "job" && e.job === "SyncMaintenancePage")).toEqual({ type: "job", job: "SyncMaintenancePage", serverId: ctx.application.server_id });
    const off = newWorld(base);
    await runDeployment(depsOf(off, replayExecutor(off, golden.processes)), contextOf(base));
    expect(jobs(off.effects)).toEqual(golden.jobs);
  });

  it("a queue that cannot advance is a warning in the log, not a failed deployment", async () => {
    const golden = goldenRun(base.id);
    const world = newWorld(base);
    const deps = depsOf(world, replayExecutor(world, golden.processes));
    deps.store.startNextQueued = async () => {
      throw new Error("connection lost");
    };
    await runDeployment(deps, contextOf(base));
    expect(world.deployment.status).toBe("finished");
    expect(compactLogs(world.deployment.logs)).toContainEqual({ output: "Warning: Starting the next queued deployment failed: connection lost", type: "stderr" });
  });

  it.each([
    // DP-136: a Docker Compose application from a public repository is deployed (the dockercompose.* golden runs), and
    // DP-138 one through a GitHub App or with a deploy key. Its failed() leaves the containers to Compose: nothing runs.
    [
      "a Docker Compose application from a repository over SSH without a deploy key",
      (run: RunCase): void => void Object.assign(run.application, { build_pack: "dockercompose", git_repository: "ssh://deploy@git.example.com/acme/app.git", source_id: null, source_type: null }),
      "Deploying a Docker Compose application from a Git repository over SSH without a deploy key is not available yet: add a deploy key, or use the repository's HTTPS URL.",
      0,
    ],
    // DP-177: Railpack is deployed (the railpack.* golden runs); a build pack Coolify does not have is refused.
    ["another build pack", (run: RunCase): void => void (run.application.build_pack = "heroku"), "Deploying the heroku build pack is not available yet.", 1],
  ] as const)("refuses %s before anything runs on the server", async (_what, change, message, processes) => {
    const run = JSON.parse(JSON.stringify(base)) as RunCase;
    change(run);
    const world = newWorld(run);
    // failed() removes the container the deployment would have started; nothing else runs.
    const removal = goldenRun("run.server-not-functional").processes;
    const state = await runDeployment(depsOf(world, replayExecutor(world, removal)), contextOf(run));
    expect(world.processes).toHaveLength(processes);
    expect(world.deployment.status).toBe("failed");
    expect(thrownText(state)).toBe(`App\\Exceptions\\DeploymentException: ${message}`);
    expect(compactLogs(world.deployment.logs).map((e) => e.output)).toContain(`Deployment failed: ${message}`);
  });

  it("a variable name that would break a line of the .env file stops the deployment, explained in the log", async () => {
    const run = JSON.parse(JSON.stringify(base)) as RunCase;
    run.variables.push({ key: "A=B", value: "x", is_runtime: true, is_buildtime: false });
    const world = newWorld(run);
    const state = await runDeployment(depsOf(world, replayExecutor(world, goldenRun("run.server-not-functional").processes)), contextOf(run));
    const outputs = compactLogs(world.deployment.logs).map((e) => e.output);
    expect(outputs.slice(0, 6)).toEqual([
      "----------------------------------------",
      "⚠️ Invalid environment variable name from the deployment environment: A=B",
      "Build-time variable names must start with a letter or underscore and contain only letters, numbers, underscores, and dots.",
      "💡 How to fix:",
      "Rename the environment variable to use only letters, numbers, and underscores, then redeploy.",
      "----------------------------------------",
    ]);
    // The log already explains it: failed() does not repeat the message.
    expect(outputs).toContain("Deployment failed.");
    expect(state.thrown?.alreadyLogged).toBe(true);
    expect(world.deployment.status).toBe("failed");
  });
});
