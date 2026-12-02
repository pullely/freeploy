// DP-219: the deployments with image scanning on (fixtures/deployments' `scangate.*` runs), replayed against Coolify's own
// ApplicationDeploymentJob with DeploymentImageScan in it: the deploy gate of a Docker image, a Dockerfile build and a
// Docker Compose application ("on", "strict", an app's own rule), a scan that cannot run (deploy or block), a stored scan
// reused, the problems the running image has too and the missing baseline, a rollback, "Deploy anyway" (also of the
// blocked image by its digest), the start pins of a security update, the scan queued after the start, and a Compose image
// override the file no longer names. The engine runs each against the processes Coolify started (the scanner's batches
// among them, answered as the case scripts them) and a store of image scans that holds what the emitter stored; the
// gate's result on the deployment, the scans it left and the scan jobs it queued must come out as Coolify's. ImageScanUpdated
// (a broadcast Freeploy does not send) is left out of the jobs.
import { compactLogs, contextOf, depsOf, newWorld, replayExecutor, withoutFingerprint, type World } from "./deployment-fixtures";
import { GOLDEN_NOW, goldenRun, runCases, type GoldenLog, type GoldenRun, type Json, type RunCase } from "./deployment-goldens";
import { initialState, runDeployment, runStep, thrownText, type DeploymentEffect, type EngineState } from "@deploy-core-worker/deployments/engine";
import { composeImagesOf, type GateData, type ImageScanGateDeps } from "@deploy-core-worker/deployments/image-scan-gate";
import { MORPH, type ApplicationModel, type DeploymentRow, type ImageScanRow, type PolicyRow, type ScanData, type ScanServer } from "@deploy-core-worker/image-scan/model";
import { findings, summaryFor } from "@deploy-core-worker/image-scan/resource-scans";
import { IgnoreMatcher } from "@deploy-core-worker/image-scan/rules";
import { shouldRefresh } from "@deploy-core-worker/image-scan/refresh-candidates";
import type { ScanStore } from "@deploy-core-worker/image-scan/scan-image";
import { store as storeSecurity } from "@deploy-core-worker/image-scan/security-status";
import { evaluate, logLines, stored } from "@deploy-core-worker/image-scan/security-gate";
import { finalStage } from "@deploy-core-worker/image-scan/dockerfile-base-image";
import { normalizePinRef, putStartPin, startPinCommands, startPinsFor, takeStartPins } from "@deploy-core-worker/image-scan/start-pin";
import { RelevanceRules } from "@deploy-core-worker/image-scan/rules";
import type { Json as ScanJson } from "@deploy-core-worker/image-scan/php";

const brand = (text: string): string => text.replace(/Coolify/g, "Freeploy").replace(/<br>/g, "\n");
const expectedLogs = (logs: GoldenLog[]): GoldenLog[] =>
  logs.filter((entry) => !(entry.hidden && (/^Location: .+:\d+$/.test(entry.output) || /^at .+:\d+$/.test(entry.output)))).map((entry) => ({ ...entry, output: brand(entry.output) }));
const brandJson = (value: unknown): unknown => JSON.parse(brand(JSON.stringify(value)));

/** The jobs a deployment queued by class, as Queue::pushedJobs() lists them; the scan jobs are compared on their own. */
const SCAN_JOBS = ["ImageScanUpdated", "RefreshCandidatesJob", "ScanResourceImagesJob"];
const jobs = (effects: DeploymentEffect[]): string[] => {
  const names = effects.filter((e): e is Extract<DeploymentEffect, { type: "job" }> => e.type === "job").map((e) => e.job as string);
  return [...new Set(names)].flatMap((name) => names.filter((n) => n === name));
};
const notifications = (effects: DeploymentEffect[]): string[] => effects.filter((e): e is Extract<DeploymentEffect, { type: "notify" }> => e.type === "notify").map((e) => e.notification);

const runs = runCases.filter((run) => run.id.startsWith("scangate."));

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const json = (value: unknown): ScanJson => (value === null || value === undefined ? null : (JSON.parse(typeof value === "string" ? value : JSON.stringify(value)) as ScanJson));

/** What the image scan steps leave: the scans, the gate's result, the scan jobs, the overrides, the cache. */
interface ScanWorld {
  scans: ImageScanRow[];
  sboms: Map<string, number>;
  cache: Map<string, unknown>;
  gateResult: Json | null;
  scanJobs: Array<Record<string, unknown>>;
  overrides: unknown;
  runIds: string[];
}

/** The store of image scans for one golden run: the emitter's rows (the earlier deployments 1 … n, then this one). */
function scanDepsOf(run: RunCase, golden: GoldenRun, world: World): { deps: ImageScanGateDeps; scanWorld: ScanWorld; deploymentId: number } {
  const ids = golden.imageScan!.deploymentIds;
  const deploymentId = ids[run.deployment.deployment_uuid]!;
  const earlier = (run.earlierDeployments ?? []).map((d, index) => ({ ...d, id: ids[String(d.deployment_uuid)] ?? index + 1 }) as Json & { id: number });
  const a = run.application;
  const server: ScanServer = { id: 1, uuid: "srv0000000000000000000001", name: String(run.server.name), isImageScanEnabled: run.serverSettings.is_image_scan_enabled === true, serverMetadata: null };
  const scanWorld: ScanWorld = {
    scans: (run.imageScan?.scans ?? []).map((s, index) => rowOf(index + 1, s)),
    sboms: new Map(),
    cache: new Map(),
    gateResult: run.deployment.scan_gate_pinned_image ? { repo_digest: run.deployment.scan_gate_pinned_image as Json } : null,
    scanJobs: [],
    overrides: a.docker_compose_image_overrides ?? null,
    // The run IDs Coolify's counted random strings gave its scans, in their order.
    runIds: [...new Set(golden.processes.flatMap((p) => [...p.script.matchAll(/coolify-scan-([a-z0-9]{24})/g)].map((m) => m[1]!)))],
  };
  const policies: PolicyRow[] = Object.entries(run.imageScan?.policies ?? {}).map(([level, p], index) => ({
    id: index + 2,
    scopeType: level === "team" ? MORPH.team : level === "app" ? MORPH.application : MORPH.server,
    scopeId: 1,
    gateMode: (p.gate_mode as PolicyRow["gateMode"]) ?? null,
    onScanError: (p.on_scan_error as PolicyRow["onScanError"]) ?? null,
    countMedium: typeof p.count_medium === "boolean" ? p.count_medium : null,
  }));
  const application = (): ApplicationModel => ({
    kind: "application",
    morphClass: MORPH.application,
    id: 1,
    uuid: String(a.uuid),
    name: String(a.name),
    buildPack: String(a.build_pack),
    dockerRegistryImageName: text(a.docker_registry_image_name),
    dockerRegistryImageTag: text(a.docker_registry_image_tag),
    dockerfile: text(a.dockerfile),
    dockerCompose: world.compose?.application.docker_compose ?? null,
    dockerComposeRaw: world.compose?.application.docker_compose_raw ?? null,
    dockerComposeImageOverrides: scanWorld.overrides,
    composeParsingVersion: "5",
    dockerComposeCustomBuildCommand: text(a.docker_compose_custom_build_command),
    dockerComposeCustomStartCommand: text(a.docker_compose_custom_start_command),
    settings: { isImageScanEnabled: run.settings.is_image_scan_enabled === true, isRawComposeDeploymentEnabled: run.settings.is_raw_compose_deployment_enabled === true },
    destinationServer: server,
    environment: { uuid: "env0000000000000000000001", projectUuid: "prj0000000000000000000001" },
    variables: new Map(),
  });
  const deployments = (): Map<number, DeploymentRow> =>
    new Map([
      ...earlier.map((d): [number, DeploymentRow] => [d.id, { id: d.id, applicationId: "1", pullRequestId: Number(d.pull_request_id ?? 0), forceRebuild: false, commit: text(d.commit), status: String(d.status) }]),
      [deploymentId, { id: deploymentId, applicationId: "1", pullRequestId: Number(run.deployment.pull_request_id ?? 0), forceRebuild: false, commit: world.build.commit, status: world.deployment.status }],
    ]);
  const dataOf = (): GateData => {
    const app = application();
    const data: ScanData = {
      now: new Date(GOLDEN_NOW),
      scans: scanWorld.scans,
      deployments: deployments(),
      latestFinishedCommit: new Map(),
      ignores: [],
      policies,
      instancePolicy: { id: 1, scopeType: null, scopeId: null, gateMode: "off", onScanError: "deploy", countMedium: false },
      servers: new Map([[1, server]]),
      owners: new Map(scanWorld.scans.map((s) => [s.id, app])),
    };
    return { application: app, data, imageBuildsByTeam: null };
  };
  const scanStore: ScanStore = {
    cacheGet: async (key) => scanWorld.cache.get(key) ?? null,
    cachePut: async (key, value) => void scanWorld.cache.set(key, value),
    cacheAdd: async (key, value) => {
      if (scanWorld.cache.has(key)) return false;
      scanWorld.cache.set(key, value);
      return true;
    },
    cacheForget: async (key) => void scanWorld.cache.delete(key),
    cacheForgetIf: async (key, field, expected) => {
      const value = scanWorld.cache.get(key) as Record<string, unknown> | undefined;
      if (value?.[field] !== expected) return false;
      scanWorld.cache.delete(key);
      return true;
    },
    hasCompletedScan: async () => scanWorld.scans.some((s) => s.status === "completed"),
    findSbomId: async (imageId) => scanWorld.sboms.get(imageId) ?? null,
    touchSbom: async () => undefined,
    saveSbom: async (row) => {
      const id = scanWorld.sboms.size + 1;
      scanWorld.sboms.set(row.imageId, id);
      return id;
    },
    findScan: async (_owner, imageId) => {
      const s = scanWorld.scans.find((x) => x.imageId === imageId);
      return s === undefined ? null : { id: s.id, deploymentQueueId: s.deploymentQueueId, linkedPullRequestId: s.deploymentQueueId === null ? null : (deployments().get(s.deploymentQueueId)?.pullRequestId ?? null) };
    },
    latestFinishedDeployment: async () => Math.max(0, ...earlier.filter((d) => d.status === "finished" && Number(d.pull_request_id ?? 0) === 0).map((d) => d.id)) || null,
    firstOrCreateScan: async (_owner, imageId, values) => {
      const existing = scanWorld.scans.find((s) => s.imageId === imageId);
      if (existing) return { id: existing.id, uuid: existing.uuid, created: false };
      const id = Math.max(0, ...scanWorld.scans.map((s) => s.id)) + 1;
      scanWorld.scans.push(applied(rowOf(id, { image_id: imageId }), values));
      return { id, uuid: `scan${id}`, created: true };
    },
    updateScan: async (id, values) => {
      scanWorld.scans = scanWorld.scans.map((s) => (s.id === id ? applied(s, values) : s));
    },
    // ResourceScans::summaryFor() and SecurityStatus::store() of the stored row.
    refreshSummary: async (scanId) => {
      const { data, application: app } = dataOf();
      const scan = data.scans.find((s) => s.id === scanId)!;
      const summary = (scan.summary ?? {}) as Record<string, ScanJson>;
      scan.summary = summaryFor(findings(scan), IgnoreMatcher.forResource(app, data), summary.eol_distro ?? null, summary.truncated === true);
      storeSecurity(scan, data);
    },
  };
  // ImageStartPin::put() of the emitter, into the cache the steps read.
  const pinsPut = (async () => {
    for (const pin of run.imageScan?.startPins ?? []) await putStartPin(scanStore, { morphClass: MORPH.application, id: 1 }, pin.ref, pin.digest);
  })();
  let runs = 0;
  const deps: ImageScanGateDeps = {
    load: async () => dataOf(),
    scanServer: async (id) => (id === 1 ? server : null),
    scannerServer: async (id) => (id === 1 ? { id: 1, name: String(run.server.name), user: String(run.server.user ?? "root"), serverMetadata: null, settings: {}, transferredAway: false } : null),
    scanStore: () => scanStore,
    hasEarlierFinishedDeployment: async () => earlier.some((d) => d.status === "finished" && Number(d.pull_request_id ?? 0) === 0),
    commitRanBefore: async (commit, pr) => earlier.some((d) => d.status === "finished" && d.commit === commit && Number(d.pull_request_id ?? 0) === pr),
    blockedDeployments: async () => earlier.filter((d) => (json(d.scan_gate_result) as Record<string, unknown> | null)?.blocked === true).map((d) => ({ id: d.id, imageId: text((json(d.scan_gate_result) as Record<string, unknown>).image_id) })),
    gateColumns: async () => ({ bypassedBy: run.imageScan?.bypassedBy ? 1 : null, result: scanWorld.gateResult, hasParent: false, parentBypassedBy: null, parentResult: null }),
    userName: async (id) => (id === 1 ? (run.imageScan?.bypassedBy ?? null) : null),
    saveGateResult: async (resultJson) => {
      scanWorld.gateResult = JSON.parse(resultJson) as Json;
    },
    deploymentStatus: async () => world.deployment.status,
    linkScans: async (scanIds) => {
      scanWorld.scans = scanWorld.scans.map((s) => (scanIds.includes(s.id) ? { ...s, deploymentQueueId: deploymentId } : s));
    },
    refreshSummaries: async () => undefined,
    saveComposeImageOverrides: async (overrides) => {
      scanWorld.overrides = overrides === null ? null : JSON.parse(overrides);
    },
    takeStartPins: async (serverId) => {
      await pinsPut;
      return takeStartPins(scanStore, { morphClass: MORPH.application, id: 1 }, serverId);
    },
    afterScan: async () => undefined,
    queueCandidates: async (scanId) => {
      const { data } = dataOf();
      const scan = data.scans.find((s) => s.id === scanId);
      if (scan && shouldRefresh(scan, data.owners.get(scan.id) ?? null, data)) scanWorld.scanJobs.push({ job: "RefreshCandidatesJob" });
    },
    dispatchScan: async (imageRefs, baseImageRef) => {
      scanWorld.scanJobs.push({ job: "ScanResourceImagesJob", deploymentQueueId: deploymentId, imageRefs, retryWhenImageMissing: false, baseImageRef });
    },
    pause: async () => undefined,
    runId: () => scanWorld.runIds[runs++] ?? `run${runs}`,
  };
  return { deps, scanWorld, deploymentId };
}

/** A scan row as the emitter inserted it, or a new one. */
function rowOf(id: number, s: Json): ImageScanRow {
  return {
    id,
    uuid: `scn${String(id).padStart(21, "0")}`,
    serverId: 1,
    imageId: String(s.image_id),
    repoDigest: text(s.repo_digest),
    resourceType: MORPH.application,
    resourceId: 1,
    imageRef: text(s.image_ref) ?? "",
    deploymentQueueId: typeof s.deployment_queue_id === "number" ? s.deployment_queue_id : null,
    status: text(s.status),
    errorCode: text(s.error_code),
    errorContext: json(s.error_context),
    summary: json(s.summary),
    findings: json(s.findings),
    candidates: null,
    baseImageRef: text(s.base_image_ref),
    buildsImage: s.builds_image === true,
    isBaseline: s.is_baseline !== false,
    grypeDbBuiltAt: typeof s.grype_db_built_at === "string" ? new Date(`${s.grype_db_built_at.replace(" ", "T")}Z`) : null,
    scannedAt: typeof s.scanned_at === "string" ? new Date(`${s.scanned_at.replace(" ", "T")}Z`) : null,
  };
}

/** $scan->forceFill($values)->save() on the memory row: a new object, so the findings' cache never holds old ones. */
function applied(row: ImageScanRow, values: Parameters<ScanStore["updateScan"]>[1]): ImageScanRow {
  return {
    ...row,
    repoDigest: values.repoDigest,
    imageRef: values.imageRef,
    ...(values.deploymentQueueId !== undefined ? { deploymentQueueId: values.deploymentQueueId } : {}),
    ...(values.baseImageRef !== undefined ? { baseImageRef: values.baseImageRef } : {}),
    status: values.status,
    errorCode: values.errorCode,
    errorContext: values.errorContextJson === null ? null : (JSON.parse(values.errorContextJson) as ScanJson),
    ...(values.summaryJson !== undefined ? { summary: values.summaryJson === null ? null : (JSON.parse(values.summaryJson) as ScanJson) } : {}),
    ...(values.findingsJson !== undefined ? { findings: values.findingsJson === null ? null : (JSON.parse(values.findingsJson) as ScanJson) } : {}),
    buildsImage: values.buildsImage,
    ...(values.isBaseline !== undefined ? { isBaseline: values.isBaseline } : {}),
    ...(values.scanned ? { scannedAt: new Date(GOLDEN_NOW) } : {}),
  };
}

function setUp(run: RunCase) {
  const golden = goldenRun(run.id);
  const world = newWorld(run);
  const { deps: imageScan, scanWorld, deploymentId } = scanDepsOf(run, golden, world);
  const base = contextOf(run);
  const ctx = { ...base, deployment: { ...base.deployment, id: deploymentId } };
  const deps = { ...depsOf(world, replayExecutor(world, golden.processes, run.cancelOn), run), imageScan };
  return { golden, world, scanWorld, ctx, deps };
}

describe("the deployments with image scanning, replayed against Coolify's DeploymentImageScan (DP-219)", () => {
  it("has golden runs of every kind: passed, blocked, skipped, reused, bypassed, pinned, queued after the start", () => {
    expect(runs.length).toBeGreaterThanOrEqual(25);
    const results = runs.map((run) => goldenRun(run.id).imageScan!.scan_gate_result as Record<string, unknown> | null);
    expect(results.filter((r) => r?.blocked === true).length).toBeGreaterThanOrEqual(6);
    expect(results.filter((r) => r?.blocked === false && r?.scan_ran === true).length).toBeGreaterThanOrEqual(6);
    expect(results.filter((r) => typeof r?.error === "string").length).toBeGreaterThanOrEqual(3);
    expect(runs.filter((run) => goldenRun(run.id).imageScan!.scanJobs.some((j) => j.job === "ScanResourceImagesJob")).length).toBeGreaterThanOrEqual(5);
    for (const pack of ["dockerimage", "dockerfile", "dockercompose"]) expect(runs.some((run) => run.application.build_pack === pack)).toBe(true);
  });

  it.each(runs.map((run) => [run.id, run.about, run] as const))("%s — %s", async (_id, _about, run) => {
    const { golden, world, scanWorld, ctx, deps } = setUp(run);
    const state = await runDeployment(deps, ctx);

    expect(world.mismatch).toBeNull();
    expect(world.processes.map((p) => p.script)).toEqual(golden.processes.map((p) => p.script));
    expect(world.processes.map((p) => withoutFingerprint(p.input ?? null))).toEqual(golden.processes.map((p) => withoutFingerprint(p.input ?? null)));
    expect(compactLogs(world.deployment.logs)).toEqual(expectedLogs(golden.deployment!.logs ?? []));
    expect(world.deployment.status).toBe(golden.deployment!.status);
    expect(world.deployment.deployStartedAt).toBe(golden.deployment!.deploy_started_at !== null);
    expect(world.application).toEqual(golden.application);
    expect(notifications(world.effects)).toEqual(golden.notifications);
    expect(jobs(world.effects)).toEqual(golden.jobs.filter((job) => !SCAN_JOBS.includes(job)));
    expect(thrownText(state)).toBe(golden.thrown === null ? null : brand(golden.thrown));
    expect(state.next).toBe("done");

    // What the image scan steps left: the gate's result, the application's scans, the scan jobs, the overrides.
    const expected = golden.imageScan!;
    expect(scanWorld.gateResult).toEqual(brandJson(expected.scan_gate_result));
    expect(
      scanWorld.scans.map((s) => ({ id: s.id, image_id: s.imageId, repo_digest: s.repoDigest, image_ref: s.imageRef, deployment_queue_id: s.deploymentQueueId, status: s.status, error_code: s.errorCode, base_image_ref: s.baseImageRef, builds_image: s.buildsImage, is_baseline: s.isBaseline })),
    ).toEqual(expected.scans.map((s) => ({ ...s, builds_image: Boolean(s.builds_image), is_baseline: Boolean(s.is_baseline) })));
    expect(scanWorld.scanJobs).toEqual(expected.scanJobs);
    expect(scanWorld.overrides ?? null).toEqual(expected.imageOverrides === null ? null : JSON.parse(expected.imageOverrides));
  });

  it.each(runs.map((run) => [run.id, run] as const))("%s, one step at a time with the state kept as JSON", async (_id, run) => {
    const { golden, world, scanWorld, ctx, deps } = setUp(run);
    let state = initialState(ctx, deps.now());
    for (let n = 0; state.next !== "done"; n++) {
      expect(n).toBeLessThan(200);
      state = await runStep(deps, ctx, JSON.parse(JSON.stringify(state)) as EngineState);
    }
    expect(world.mismatch).toBeNull();
    expect(world.processes.map((p) => p.script)).toEqual(golden.processes.map((p) => p.script));
    expect(compactLogs(world.deployment.logs)).toEqual(expectedLogs(golden.deployment!.logs ?? []));
    expect(scanWorld.gateResult).toEqual(brandJson(golden.imageScan!.scan_gate_result));
    expect(scanWorld.scanJobs).toEqual(golden.imageScan!.scanJobs);
  });

  it("a deployment without the image scan deps neither gates nor scans: the existing runs replay as before", async () => {
    const run = runCases.find((r) => r.id === "run.first")!;
    const world = newWorld(run);
    await runDeployment(depsOf(world, replayExecutor(world, goldenRun(run.id).processes), run), contextOf(run));
    expect(world.mismatch).toBeNull();
    expect(world.processes.some((p) => p.script.includes("coolify-scan"))).toBe(false);
  });
});

describe("the gate's parts, where no golden run reaches", () => {
  it("SecurityGate: a likely-to-be-exploited problem, more than five, the counted headline and the plain one", () => {
    const row = (id: string, score: number, kev = false) => ({ id, aliases: [], severity: "high", package: "p", version: "1", type: "deb", fixedIn: null, fixState: "not-fixed", kev, epss: 0.5, risk: 1, summary: "", layer: "app", cvssScore: score, title: "", displayId: id, namespace: "debian:distro:debian:12", matchType: "exact-direct-match" });
    const scan = { status: "completed", summary: { truncated: false }, findings: [1, 2, 3, 4, 5, 6].map((n) => row(`CVE-2026-100${n}`, 7 + n / 10)) } as unknown as ImageScanRow;
    const r = evaluate(scan, null, "on", new RelevanceRules(IgnoreMatcher.fromIgnores([], new Date()), false));
    expect(r.blocked).toBe(true);
    expect(r.headline).toBe("Deploy blocked: this image has 6 security problems that attackers are likely to use.");
    expect(r.headline_plain).toBe("Deploy blocked: this image has security problems that attackers are likely to use.");
    const lines = logLines(r);
    expect(lines[1]).toBe("  CVE-2026-1006  7.6 High  p 1  likely to be exploited");
    expect(lines).toContain("  and 1 more");
    expect(stored(r).top).toHaveLength(5);
    // A cut report is a scan that could not run.
    const cut = evaluate({ ...scan, summary: { truncated: true } } as ImageScanRow, null, "strict", new RelevanceRules(IgnoreMatcher.fromIgnores([], new Date()), false), null, {}, "block");
    expect([cut.blocked, cut.error, cut.headline]).toEqual([true, "truncated", "Deploy blocked: The scan result was too large to read completely."]);
  });

  it("DockerfileBaseImage: the final stage through its aliases, a build target, scratch, a build argument", () => {
    const dockerfile = "# escape=`\nFROM node:22 AS build\nRUN echo `\n  hi\nFROM build AS app\nFROM --platform=linux/amd64 nginx:1.27 AS web\nRUN <<EOF\nFROM evil\nEOF\n";
    expect(finalStage(dockerfile)).toBe("nginx:1.27");
    expect(finalStage(dockerfile, "APP")).toBe("node:22");
    expect(finalStage(dockerfile, "missing")).toBeNull();
    expect(finalStage("FROM scratch\n")).toBeNull();
    expect(finalStage("ARG V\nFROM node:${V}\n")).toBeNull();
  });

  it("ImageStartPin: the same image under its names, taken once a server, and the commands", async () => {
    const cache = new Map<string, unknown>();
    const store = {
      cacheGet: async (k: string) => cache.get(k) ?? null,
      cachePut: async (k: string, v: unknown) => void cache.set(k, v),
      cacheAdd: async (k: string, v: unknown) => (cache.has(k) ? false : (cache.set(k, v), true)),
      cacheForget: async (k: string) => void cache.delete(k),
    };
    const owner = { morphClass: MORPH.application, id: 7 };
    await putStartPin(store, owner, "mysql:8", "sha256:" + "f".repeat(64));
    expect(normalizePinRef("index.docker.io/library/mysql:8")).toBe(normalizePinRef("mysql:8"));
    const pins = await takeStartPins(store, owner, 1);
    expect(Object.keys(startPinsFor(pins, ["docker.io/mysql:8"]))).toHaveLength(1);
    expect(await takeStartPins(store, owner, 1)).toEqual({});
    expect(Object.keys(await takeStartPins(store, owner, 2))).toHaveLength(1);
    expect(startPinCommands(pins)).toEqual([
      "echo 'Pulling the scanned build of mysql:8.'",
      `docker pull 'docker.io/library/mysql@sha256:${"f".repeat(64)}' && docker tag 'docker.io/library/mysql@sha256:${"f".repeat(64)}' 'mysql:8' || docker pull 'mysql:8'`,
    ]);
    await expect(putStartPin(store, owner, "mysql@sha256:" + "f".repeat(64), "sha256:" + "f".repeat(64))).rejects.toThrow("A pin needs an image tag and a digest.");
  });

  it("composeImagesOf(): each image once, in order, without the services that have none", () => {
    expect(composeImagesOf("services:\n  a:\n    image: redis:7\n  b:\n    build: .\n  c:\n    image: redis:7\n  d:\n    image: ''\n")).toEqual(["redis:7"]);
    expect(composeImagesOf("not: [yaml")).toEqual([]);
  });

  it("the gate waits for a busy server lock, logs it once, and scans once the lock is free", async () => {
    const run = runs.find((r) => r.id === "scangate.on.passed")!;
    const { world, scanWorld, ctx, deps } = setUp(run);
    // Another scan holds the lease until the gate has waited twice.
    scanWorld.cache.set("image-scan:1", { owner: "other" });
    let pauses = 0;
    let clock = Date.parse(GOLDEN_NOW);
    const imageScan = {
      ...deps.imageScan,
      // Each try of the scan takes a run ID; the one that runs has the golden run's.
      runId: () => "000000000000000000000009",
      pause: async (seconds: number) => {
        pauses++;
        clock += seconds * 1000;
        // The lease is freed; the clock goes back to the golden run's, which dates the README the deployment writes.
        if (pauses === 30) {
          scanWorld.cache.delete("image-scan:1");
          clock = Date.parse(GOLDEN_NOW);
        }
      },
    };
    await runDeployment({ ...deps, imageScan, now: () => new Date(clock) }, ctx);
    const logged = compactLogs(world.deployment.logs).map((e) => e.output);
    expect(world.mismatch).toBeNull();
    // The budget: Coolify's default timeout of 3600 s less the scan's reserve (an SBOM and two Grype runs, 2580 s), 17 minutes.
    expect(pauses).toBe(30);
    expect(logged.filter((line) => line.startsWith("Another image scan is running on srv."))).toEqual(["Another image scan is running on srv. Waiting up to 15 more minutes for it to finish."]);
    expect(logged).toContain("Image scan: passed.");
    expect(scanWorld.cache.has("image-scan:gate-waiting:1")).toBe(false);
  });
});
