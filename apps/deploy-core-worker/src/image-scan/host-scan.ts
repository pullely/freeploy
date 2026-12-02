// Derived from coollabsio/coolify@91b7e3e:app/Actions/ImageScan/ScanHostPackages.php (whole) and
// app/Jobs/ScanHostPackagesJob.php (whole) (Apache-2.0), modified.
//
// DP-217: the OS packages of a server scanned with the image scanner's tools, under the server lease, so it never runs
// with an image scan: the database check, the size of the package databases and the disk check, Syft over a copy of
// them, Grype, `uname -r`, then the relevant findings — exploited first, then likely, then fixable, by risk; findings in
// installed kernels the server does not run counted only as `other_kernels` and listed last — stored on the server's
// server_host_scans row (at most MAX_STORED_FINDINGS). A failure keeps the last result and records its error.
//
// ScanHostPackagesJob is the "host-scan" kind of the server's Workflow: a busy lease sleeps 300 seconds (six tries), the
// last records `lock_busy`; the "running" mark of a manual scan (the server page's Scan host packages) is forgotten when
// its scan ends, unless a later request replaced it. A step's result is a word.
import { recordServerHostScanFailure, saveServerHostScan } from "@saas/db/deploy";
import type { Finding } from "./finding.js";
import { isOtherKernelPackage } from "./server-scanning.js";
import { parseGrypeReport } from "./scan-parsers.js";
import { EXPLOITED, exploitSignal, IgnoreMatcher, isRelevant, LIKELY, RelevanceRules } from "./rules.js";
import { assertSucceeded, checkDiskSpace, databaseBuiltAt, runStep, ScanFailed, ServerLock, type ImageScanErrorCode, type ScanEnv } from "./scan-image.js";
import { inOrg, scanEnvOf, type HostScanParams, type ImageScanDeps, type ImageScanSteps, type ImageScanWorkflow } from "./scan-jobs.js";
import { grypeStepTimeout, HOST_SBOM, lockTtl, readPayload, sbomStepTimeout, ScannerCommands, SCAN_TIMEOUTS, type StepResult } from "./scanner-commands.js";
import { phpTrim } from "./php.js";

const TIMEOUT_DEFAULT = 120;
/** A host has more findings than an image; all of them are counted. */
const MAX_PARSED_FINDINGS = 20000;
/** ServerHostScan::MAX_STORED_FINDINGS */
export const MAX_STORED_FINDINGS = 500;
const RETRY_DELAY_SECONDS = 300;
const TRIES = 6;

export const hostScanRunningKey = (serverId: string | number): string => `server-host-scan-running:${serverId}`;

export interface HostScanSummary {
  critical: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
  fixable: number;
  exploited: number;
  likely: number;
  other_kernels: number;
  total: number;
  running_kernel: string | null;
}

/** rank(): [other kernel, exploit signal, no fix, -risk], compared in order. */
function rank(f: Finding, runningKernel: string): [number, number, number, number] {
  const signal = exploitSignal(f);
  return [isOtherKernelPackage(f.package, f.version, runningKernel) ? 1 : 0, signal === EXPLOITED ? 0 : signal === LIKELY ? 1 : 2, f.fixedIn !== null ? 0 : 1, -(f.risk ?? 0)];
}

const compareRanks = (a: number[], b: number[]): number => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return 0;
};

/** complete()'s values: the relevant findings in rank order, the summary, whether the list was cut. */
export function hostScanResult(grype: Pick<StepResult, "size" | "payload">, runningKernel: string, now: Date): { eol: unknown; summary: HostScanSummary; findings: Finding[]; truncated: boolean } {
  const [payload, cut] = readPayload(grype);
  const report = parseGrypeReport(payload, MAX_PARSED_FINDINGS);
  const rules = new RelevanceRules(IgnoreMatcher.fromIgnores([], now));
  // usort() is stable (PHP 8): equal ranks keep the report's order.
  const relevant = report.findings
    .filter((f) => isRelevant(f, rules))
    .map((f, i) => ({ f, i, r: rank(f, runningKernel) }))
    .sort((a, b) => compareRanks(a.r, b.r) || a.i - b.i)
    .map((x) => x.f);
  const summary: HostScanSummary = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0, fixable: 0, exploited: 0, likely: 0, other_kernels: 0, total: report.findings.length, running_kernel: runningKernel !== "" ? runningKernel : null };
  for (const f of relevant) {
    if (isOtherKernelPackage(f.package, f.version, runningKernel)) {
      summary.other_kernels++;
      continue;
    }
    const severity = f.severity as keyof HostScanSummary;
    if (severity in summary && typeof summary[severity] === "number") (summary[severity] as number)++;
    summary.fixable += f.fixedIn !== null ? 1 : 0;
    const signal = exploitSignal(f);
    summary.exploited += signal === EXPLOITED ? 1 : 0;
    summary.likely += signal === LIKELY ? 1 : 0;
  }
  return { eol: report.eol, summary, findings: relevant.slice(0, MAX_STORED_FINDINGS), truncated: cut || report.truncated || relevant.length > MAX_STORED_FINDINGS };
}

/** What a host scan writes: the server's server_host_scans row. */
export interface HostScanStore {
  save(result: ReturnType<typeof hostScanResult>, grypeDbBuiltAt: Date): Promise<void>;
  recordFailure(code: ImageScanErrorCode, context: Record<string, string | number>): Promise<void>;
}

/** ScanHostPackages::handle(): false when another scan holds the server lease (the caller tries again later). */
export async function scanHostPackages(env: ScanEnv & { server: { functional: boolean } }, store: HostScanStore): Promise<boolean> {
  const { server } = env;
  // ImageRescanJob::canRunOn()
  if (server.settings.is_image_scan_enabled !== true || server.transferredAway || !server.functional) return true;
  const lock = new ServerLock(env.store, server);
  if (!(await lock.acquire())) return false;
  const commands = new ScannerCommands(server, env.runId());
  try {
    const builtAt = await databaseBuiltAt(env, commands);
    const packages = await runStep(env.remote, commands.hostPackagesSize(), "packages-size", TIMEOUT_DEFAULT);
    if (packages.code !== 0 || packages.size === null) throw new ScanFailed("unknown", {}, `step packages-size exited with code ${packages.code}`);
    await checkDiskSpace(env.remote, commands, packages.size * 1024);
    const sbom = await runStep(env.remote, commands.sbomFromHost(), "sbom", sbomStepTimeout(server));
    const copy = sbom.exit_codes.copy ?? 2;
    if (copy !== 0) throw new ScanFailed(copy === 1 ? "no_package_database" : "unknown", {}, `step copy exited with code ${copy}`);
    assertSucceeded(sbom, "sbom");
    const grype = await runStep(env.remote, commands.grype(HOST_SBOM), "grype", grypeStepTimeout(server));
    assertSucceeded(grype, "grype");
    const runningKernel = phpTrim((await env.remote(["uname -r"], TIMEOUT_DEFAULT)) ?? "");
    await store.save(hostScanResult(grype, runningKernel, env.now()), builtAt);
  } catch (e) {
    if (e instanceof ScanFailed) await store.recordFailure(e.errorCode, e.errorContext());
    else await store.recordFailure("unknown", new ScanFailed("unknown", {}, `${e instanceof Error ? e.name : "Error"}: ${e instanceof Error ? e.message : String(e)}`).errorContext());
  } finally {
    await env.remote(commands.cleanup(), SCAN_TIMEOUTS.default);
    await lock.release();
  }
  return true;
}

/** The store of a server's host scan in its org. */
export const sqlHostScanStore = (deps: ImageScanDeps, orgId: string, serverId: string): HostScanStore => ({
  save: (r, builtAt) =>
    inOrg(deps, orgId, (tx) =>
      saveServerHostScan(tx, orgId, serverId, {
        eolJson: r.eol === null || r.eol === undefined ? null : JSON.stringify(r.eol),
        summaryJson: JSON.stringify(r.summary),
        findingsJson: JSON.stringify(r.findings),
        findingsTruncated: r.truncated,
        grypeDbBuiltAt: builtAt,
      }),
    ),
  recordFailure: (code, context) => inOrg(deps, orgId, (tx) => recordServerHostScanFailure(tx, orgId, serverId, code, Object.keys(context).length === 0 ? null : JSON.stringify(context))),
});

/** ScanHostPackagesJob over its tries. */
export async function runHostScanJob(steps: ImageScanSteps, deps: ImageScanDeps, params: HostScanParams): Promise<"done"> {
  const request = await steps.do("request", async () => {
    const env = await scanEnvOf(deps, params.orgId, params.serverId);
    return JSON.stringify(env === null ? null : await env.store.cacheGet(hostScanRunningKey(params.serverId)));
  });
  try {
    for (let attempt = 1; attempt <= TRIES; attempt++) {
      const result = await steps.do(`scan attempt ${attempt}`, async () => {
        const env = await scanEnvOf(deps, params.orgId, params.serverId);
        if (env === null) return "done";
        if (await scanHostPackages(env, sqlHostScanStore(deps, params.orgId, params.serverId))) return "done";
        if (attempt < TRIES) return "busy";
        await sqlHostScanStore(deps, params.orgId, params.serverId).recordFailure("lock_busy", {});
        return "done";
      });
      if (result !== "busy") break;
      await steps.sleep(`lock busy ${attempt}`, RETRY_DELAY_SECONDS);
    }
  } finally {
    // A request made during this scan queued a new scan, which clears the mark when it ends. failed(): forgotten.
    await steps.do("running mark", async () => {
      const env = await scanEnvOf(deps, params.orgId, params.serverId);
      if (env !== null && JSON.stringify(await env.store.cacheGet(hostScanRunningKey(params.serverId))) === request) await env.store.cacheForget(hostScanRunningKey(params.serverId));
      return "ok";
    });
  }
  return "done";
}

/** ScanHostPackagesJob::dispatch(): ShouldBeUniqueUntilProcessing per server — one instance per server and minute. */
export async function dispatchHostScan(workflow: ImageScanWorkflow, serverUuid: string, params: HostScanParams, at: Date = new Date()): Promise<void> {
  try {
    await workflow.create({ id: `host-scan-${serverUuid}-${Math.floor(at.getTime() / 60_000).toString(36)}`, params });
  } catch {
    // Queued already.
  }
}

/**
 * dispatchManual(): the scan marked as running, so the server page shows its progress after a reload, for the longest
 * wait and run; each request writes a new token.
 */
export async function dispatchManualHostScan(store: Pick<ScanEnv["store"], "cachePut">, workflow: ImageScanWorkflow, server: ScanEnv["server"] & { uuid: string }, params: HostScanParams, at: Date = new Date()): Promise<void> {
  await store.cachePut(hostScanRunningKey(params.serverId), crypto.randomUUID(), 2 * lockTtl(server));
  await dispatchHostScan(workflow, server.uuid, params, at);
}

/** DP-216's hook: ImageRescanJob dispatches the host scan when it ends. */
export const afterRescanHostScan = async (deps: ImageScanDeps, params: { orgId: string; serverId: string }): Promise<void> => {
  const workflow = deps.followUp?.workflow;
  if (workflow === undefined) return;
  const env = await scanEnvOf(deps, params.orgId, params.serverId);
  if (env === null) return;
  await dispatchHostScan(workflow, env.server.uuid, { kind: "host-scan", orgId: params.orgId, serverId: params.serverId }, (deps.now ?? (() => new Date()))());
};

