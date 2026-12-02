// DP-207: the deployments of an application with additional destinations, replayed against Coolify's own PHP. Each
// `multi.*` golden run (fixtures/deployments/multi-cases.py) is the main deployment and the deployments it queued for
// the additional servers (`children`), which Coolify's sync queue ran inside the main one. Here the main deployment runs
// first, against the processes of its own server, and queues the others through the store; then each of those runs
// as its own deployment (the job of a Workflow instance of its own), against the processes of its server, on the
// application's row as sql.ts moves it there (onDeploymentServer()). Each must start Coolify's processes in Coolify's
// order and write Coolify's log; together they send Coolify's one notification.
import { compactLogs, contextOf, depsOf, newWorld, replayExecutor, storeOf, type World } from "./deployment-fixtures";
import { goldenRun, runCases, type GoldenChild, type GoldenLog, type GoldenProcess, type GoldenRun, type RunCase } from "./deployment-goldens";
import { onDeploymentServer, proxyMismatchReason, runDeployment, thrownText, type AdditionalDeploymentInput, type AdditionalDestination, type DeploymentContext, type DeploymentEffect, type DeploymentStore, type EngineDeps } from "@deploy-core-worker/deployments/engine";

const brand = (text: string): string => text.replace(/Coolify/g, "Freeploy").replace(/<br>/g, "\n");

/** The log Freeploy must write: its own name in the messages, without the lines that name a PHP source file. */
function expectedLogs(logs: GoldenLog[]): GoldenLog[] {
  return logs.filter((entry) => !(entry.hidden && (/^Location: .+:\d+$/.test(entry.output) || /^at .+:\d+$/.test(entry.output)))).map((entry) => ({ ...entry, output: brand(entry.output) }));
}

/**
 * The batch of a log entry counts the execute_remote_command() calls of Coolify's worker process, which ran the
 * deployments of the additional servers inside the main one: theirs, and the main one's after them, are left out.
 */
const withoutBatch = (logs: GoldenLog[]): GoldenLog[] => logs.map(({ batch: _batch, ...entry }) => entry as GoldenLog);
function mainLogs(logs: GoldenLog[], golden: GoldenRun): GoldenLog[] {
  const at = logs.findIndex((entry) => entry.output.startsWith("Deployment to "));
  // Coolify's sync queue ran each queued deployment inside dispatch(): one that failed threw out of it, and the main
  // deployment logged "Deployment to <server> could not be started: <its failure>". On a real queue (and in a
  // Workflow) dispatch() returns at once, and the line is the link to that deployment.
  const children = [...(golden.children ?? [])];
  const linked = logs.map((entry): GoldenLog => {
    const failed = /^Deployment to (\S+) could not be started: /.exec(entry.output);
    const child = failed ? children.find((c) => c.server_name === failed[1]) : undefined;
    if (!child) return entry;
    children.splice(children.indexOf(child), 1);
    return { output: `Deployment to ${child.server_name}. Logs: ${golden.baseUrl}${child.deployment_url}` } as GoldenLog;
  });
  return at < 0 ? linked : [...linked.slice(0, at), ...withoutBatch(linked.slice(at))];
}

const multiRuns = runCases.filter((run) => run.id.startsWith("multi."));

/**
 * Whose each golden process is. A deployment that Coolify's sync queue ran inside the main one also ran commands on the
 * application's own server (its Compose file read, Application::loadComposeFile()): the processes of the main server
 * between that deployment's first and last on its own server are its, on the application's server.
 */
function processesOf(golden: GoldenRun): { main: GoldenProcess[]; own: Map<string, GoldenProcess[]>; primary: Map<string, GoldenProcess[]> } {
  const own = new Map<string, GoldenProcess[]>();
  const primary = new Map<string, GoldenProcess[]>();
  const windows = (golden.children ?? []).map((c) => {
    const at = golden.processes.map((p, i) => (p.server === c.server_name ? i : -1)).filter((i) => i >= 0);
    return { name: c.server_name, from: at[0] ?? -1, to: at[at.length - 1] ?? -2 };
  });
  const main: GoldenProcess[] = [];
  golden.processes.forEach((p, i) => {
    if (p.server !== undefined) return void own.set(p.server, [...(own.get(p.server) ?? []), p]);
    const inside = windows.find((w) => i > w.from && i < w.to);
    if (inside) primary.set(inside.name, [...(primary.get(inside.name) ?? []), p]);
    else main.push(p);
  });
  return { main, own, primary };
}

const ENDED = ["finished", "failed", "cancelled-by-user"];

/** The application's additional destinations as sql.ts reads them: the emitter's ids (the main server is 1). */
function destinationsOf(run: RunCase): AdditionalDestination[] {
  return (run.additionalServers ?? []).map((server, index) => ({ destinationId: index + 2, serverId: index + 2, serverName: server.name, serverProxy: server.proxy ?? null }));
}

/** The application's row as sql.ts moves it to an additional server: that server's columns and its network. */
function childContext(run: RunCase, golden: GoldenRun, child: GoldenChild, id: number): DeploymentContext {
  const base = contextOf(run);
  const index = (run.additionalServers ?? []).findIndex((server) => server.name === child.server_name);
  const server = run.additionalServers![index]!;
  const settings = server.settings ?? {};
  const moved = onDeploymentServer(base.application, base.build, {
    ...base.application,
    server_id: child.server_id,
    server_uuid: `srva${String(index + 1).padStart(21, "0")}`,
    server_name: server.name,
    server_ip: server.ip,
    server_user: typeof server.user === "string" ? server.user : "root",
    server_port: typeof server.port === "number" ? server.port : 22,
    server_proxy: server.proxy ?? null,
    server_is_swarm_manager: false,
    server_is_swarm_worker: false,
    server_is_reachable: settings.is_reachable !== false,
    server_is_usable: settings.is_usable !== false,
    server_force_disabled: settings.force_disabled === true,
    server_docker_version: null,
    destination_network: typeof server.destination?.network === "string" ? server.destination.network : "coolify",
    server_role: typeof settings.server_role === "string" ? settings.server_role : "both",
  });
  return {
    ...base,
    deployment: {
      ...base.deployment,
      id,
      deployment_uuid: child.deployment_uuid,
      server_id: child.server_id,
      server_name: child.server_name,
      destination_id: child.destination_id,
      parent_deployment_uuid: golden.deployment ? base.deployment.deployment_uuid : null,
      commit: child.commit,
      force_rebuild: false,
      restart_only: false,
      only_this_server: false,
      rollback: child.rollback,
      docker_registry_image_tag: child.docker_registry_image_tag,
      build_server_id: null,
      deployment_url: child.deployment_url,
    },
    application: moved.application,
    build: moved.build,
    primary: moved.primary,
    isThisAdditionalServer: true,
    additionalDestinations: destinationsOf(run),
  };
}

/** The deployments of one multi-server run: the main one and those it queued, and the cache entries between them. */
interface Replay {
  main: World;
  children: Array<{ uuid: string; world: World; thrown: string | null }>;
  queued: AdditionalDeploymentInput[];
  dispatched: string[];
  effects: DeploymentEffect[];
  /** DP-207: what each deployment of an additional server ran on the application's own server. */
  primaryWorlds: Map<string, World>;
}

async function replay(run: RunCase, golden: GoldenRun): Promise<Replay> {
  const children = golden.children ?? [];
  const r: Replay = { main: newWorld(run), children: [], queued: [], dispatched: [], effects: [], primaryWorlds: new Map() };
  const primaryWorlds = r.primaryWorlds;
  const queuedMarker = new Set<string>();
  const notified = new Set<string>();
  const statusOf = (uuid: string): string => r.children.find((c) => c.uuid === uuid)?.world.deployment.status ?? "in_progress";
  // The store's side of a deployment to several servers, over every world of the run.
  const multi: Partial<DeploymentStore> = {
    queueAdditionalDeployment: async (input) => {
      r.queued.push(input);
      return { status: "queued", started: true };
    },
    putMultiServerDeploymentQueued: async (uuid) => {
      queuedMarker.add(uuid);
    },
    multiServerNotification: async (parent) => {
      if (!queuedMarker.has(parent)) return null;
      const statuses = r.queued.filter((q) => q.parentDeploymentUuid === parent).map((q) => ({ uuid: q.deploymentUuid, status: statusOf(q.deploymentUuid) }));
      if (statuses.some((s) => !ENDED.includes(s.status))) return null;
      if (notified.has(parent)) return null;
      notified.add(parent);
      const unsuccessful = statuses.find((s) => s.status !== "finished");
      return { notification: unsuccessful ? "DeploymentFailed" : "DeploymentSuccess", deploymentUuid: unsuccessful?.uuid ?? parent, parent: { commit: r.main.build.commit, commit_message: r.main.build.commitMessage } };
    },
  };
  const deps = (world: World, server?: string): EngineDeps => {
    const split = processesOf(golden);
    const base = depsOf(world, replayExecutor(world, server === undefined ? split.main : (split.own.get(server) ?? []), run.cancelOn, server), run);
    // DP-207: the application's own server, as a deployment on an additional server reaches it.
    const primaryWorld = newWorld(run);
    if (server !== undefined) primaryWorlds.set(server, primaryWorld);
    const uuids = children.map((c) => c.deployment_uuid);
    return {
      ...base,
      store: { ...storeOf(world), ...multi },
      consoleUrl: golden.baseUrl ?? "",
      primaryExecutor: async () => replayExecutor(primaryWorld, split.primary.get(server ?? "") ?? []),
      // A Compose file is read in a folder of /tmp named by new_public_id(): the one this deployment's read used.
      ...(server !== undefined ? { newUuid: () => (split.primary.get(server) ?? []).map((p) => /^(?:sudo )?rm -rf \/tmp\/(\S+)/m.exec(p.script)?.[1]).find((u) => u !== undefined) ?? "tmp" } : {}),
      newDeploymentUuid: () => uuids.shift() ?? "missing",
      effect: (effect) => {
        world.effects.push(effect);
        r.effects.push(effect);
        if (effect.type === "dispatch") r.dispatched.push(effect.deploymentUuid);
      },
    };
  };
  const mainCtx: DeploymentContext = { ...contextOf(run), additionalDestinations: destinationsOf(run), isThisAdditionalServer: false };
  const mainState = await runDeployment(deps(r.main), mainCtx);
  (r as Replay & { thrown?: string | null }).thrown = thrownText(mainState);
  // The Workflow instances the main deployment started, in the order it started them.
  for (const [index, child] of children.entries()) {
    const world = newWorld(run);
    world.deploymentUuids = [child.deployment_uuid, run.deployment.deployment_uuid];
    // The application's rows are the ones the main deployment left (a Compose parse's volumes among them).
    world.compose = r.main.compose;
    const entry = { uuid: child.deployment_uuid, world, thrown: null as string | null };
    r.children.push(entry);
    const ctx = childContext(run, golden, child, 200 + index);
    if (r.main.compose) {
      ctx.persistentStorages = r.main.compose.persistentVolumes().map((v) => ({ id: v.id, name: v.name, mount_path: v.mount_path ?? "", host_path: v.host_path }));
      // …and the variables the main deployment's parse created, as sql.ts reads them again.
      ctx.variables = await storeOf(world).deploymentVariables!(ctx.application, false);
    }
    entry.thrown = thrownText(await runDeployment(deps(world, child.server_name), ctx));
  }
  return r;
}

const sorted = <T>(list: T[]): T[] => [...list].sort();

describe("the deployments to an application's additional destinations (DP-207), replayed against Coolify's ApplicationDeploymentJob", () => {
  it("has golden runs on two and three servers, that end well and that fail", () => {
    expect(multiRuns.length).toBeGreaterThanOrEqual(12);
    const all = multiRuns.flatMap((run) => goldenRun(run.id).children ?? []);
    expect(all.filter((c) => c.status === "finished").length).toBeGreaterThanOrEqual(8);
    expect(all.filter((c) => c.status === "failed").length).toBeGreaterThanOrEqual(3);
    expect(multiRuns.some((run) => (goldenRun(run.id).children ?? []).length === 2)).toBe(true);
  });

  it.each(multiRuns.map((run) => [run.id, run.about, run] as const))("%s — %s", async (_id, _about, run) => {
    const golden = goldenRun(run.id);
    const r = await replay(run, golden);
    const children = golden.children ?? [];

    // The main deployment: its own server's processes, its log, its status, and what it queued.
    expect(r.main.mismatch).toBeNull();
    const split = processesOf(golden);
    expect(r.main.processes.map((p) => p.script)).toEqual(split.main.map((p) => p.script));
    expect(compactLogs(r.main.deployment.logs)).toEqual(mainLogs(expectedLogs(golden.deployment!.logs ?? []), golden));
    expect(r.main.deployment.status).toBe(golden.deployment!.status);
    expect((r as Replay & { thrown?: string | null }).thrown ?? null).toBe(golden.thrown === null ? null : brand(golden.thrown));
    expect(r.queued.map((q) => q.deploymentUuid)).toEqual(children.map((c) => c.deployment_uuid));
    expect(r.dispatched).toEqual(children.map((c) => c.deployment_uuid));
    for (const [index, child] of children.entries()) {
      const q = r.queued[index]!;
      expect({ server: q.serverName, commit: q.commit, rollback: q.rollback, tag: q.dockerRegistryImageTag, url: q.deploymentUrl, parent: q.parentDeploymentUuid }).toEqual({
        server: child.server_name,
        commit: child.commit,
        rollback: child.rollback,
        tag: child.docker_registry_image_tag,
        url: child.deployment_url,
        parent: run.deployment.deployment_uuid,
      });
      expect(String(q.serverId)).toBe(String(child.server_id));
      expect(String(q.destinationId)).toBe(String(child.destination_id));
    }

    // Each deployment of an additional server, on that server.
    for (const [index, child] of children.entries()) {
      const { world } = r.children[index]!;
      expect(withoutBatch(compactLogs(world.deployment.logs))).toEqual(withoutBatch(expectedLogs(child.logs ?? [])));
      expect(world.mismatch).toBeNull();
      expect(world.processes.map((p) => p.script)).toEqual((split.own.get(child.server_name) ?? []).map((p) => p.script));
      expect(world.processes.map((p) => p.input ?? null)).toEqual((split.own.get(child.server_name) ?? []).map((p) => p.input ?? null));
      // What it ran on the application's own server: its Compose file read.
      const onPrimary = r.primaryWorlds.get(child.server_name);
      expect(onPrimary?.mismatch ?? null).toBeNull();
      expect((onPrimary?.processes ?? []).map((p) => p.script)).toEqual((split.primary.get(child.server_name) ?? []).map((p) => p.script));
      expect(withoutBatch(compactLogs(world.deployment.logs))).toEqual(withoutBatch(expectedLogs(child.logs ?? [])));
      expect(world.deployment.status).toBe(child.status);
    }

    // Together: the one notification, the sleeps and the jobs of them all.
    expect(sorted(r.effects.filter((e): e is Extract<DeploymentEffect, { type: "notify" }> => e.type === "notify").map((e) => e.notification))).toEqual(sorted(golden.notifications));
    const sleeps = [...r.main.sleeps, ...r.children.flatMap((c) => c.world.sleeps)];
    expect(sorted(sleeps.map(String))).toEqual(sorted(golden.sleeps.map(String)));
    expect(sorted(r.effects.filter((e): e is Extract<DeploymentEffect, { type: "job" }> => e.type === "job").map((e) => e.job))).toEqual(sorted(golden.jobs));
  });

  it("deploys the image the main server pushed: the additional server pulls it and builds nothing", () => {
    const golden = goldenRun("multi.dockerfile");
    const on = (server: string | undefined) => golden.processes.filter((p) => p.server === server).map((p) => p.script);
    expect(on(undefined).some((s) => s.includes("bash /artifacts/build.sh"))).toBe(true);
    expect(on(undefined).some((s) => s.includes("docker push"))).toBe(true);
    expect(on("srv2").some((s) => s.includes("bash /artifacts/build.sh") || s.includes("docker push"))).toBe(false);
    expect(golden.children![0]!.logs!.some((e) => e.output === "Additional server: pulls the image from the registry, no build server needed.")).toBe(true);
    // The third server's network has its own name: the container joins it there.
    const three = goldenRun("multi.dockerimage.two");
    expect(three.processes.find((p) => p.server === "srv3" && p.script.startsWith("docker run -d --network"))?.script).toContain("--network 'edge'");
  });

  it("names a proxy that does not route the same labels", () => {
    expect(proxyMismatchReason({ type: "TRAEFIK" }, "srv2", { type: "CADDY" })).toBe(
      "The primary server uses TRAEFIK and srv2 uses CADDY. All servers of an application must use the same proxy, because they share the same proxy labels.",
    );
    expect(proxyMismatchReason('{"type":"TRAEFIK"}', "srv2", { type: "TRAEFIK" })).toBeNull();
    expect(proxyMismatchReason({ type: "NONE" }, "srv2", { type: "CADDY" })).toBeNull();
  });
});
