// DP-215: the version check (RefreshCandidates, TagSelector, CandidateEvaluator, singleRegistryConfig) and the scan
// notifications (ScanNotifications::afterScan(), ExploitedProblemFound's fields, ImageScanAlertCheckJob's hold) replayed
// against Coolify's own runs of them — fixtures/image-scan-candidates/goldens.json, emitted by emit.php from cases.json
// (see its README). Each run's world (an application, its scan with the case's Grype rows, the server's SBOMs and daily
// count, the notification state) is made as the engine's rows; the check runs over a fake SSH executor that answers what
// the case scripts: every SSH process byte for byte, the stored `candidates`, the SBOM rows, the daily count, then the
// notification state, the alert and the held scans must be Coolify's.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Finding } from "@deploy-core-worker/image-scan/finding";
import { MORPH, type ApplicationModel, type ImageScanRow, type ScanData, type ScanServer } from "@deploy-core-worker/image-scan/model";
import { refreshCandidates, type CandidateEnv } from "@deploy-core-worker/image-scan/refresh-candidates";
import { IgnoreMatcher, RelevanceRules, exploitSignal } from "@deploy-core-worker/image-scan/rules";
import { parseGrypeReport } from "@deploy-core-worker/image-scan/scan-parsers";
import { afterScanPlan, exploitedProblemFound, type NotificationState } from "@deploy-core-worker/image-scan/scan-notifications";
import { addedCount, fixedIds, fixedOf, isBetter, isVersionTag, relevantOf, selectTags, severityCounts, sharedOf } from "@deploy-core-worker/image-scan/tag-selector";
import { singleRegistryConfig } from "@deploy-core-worker/registries/logins";
import type { Json } from "@deploy-core-worker/image-scan/php";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (name: string): unknown => JSON.parse(readFileSync(resolve(HERE, "../fixtures/image-scan-candidates", name), "utf8"));

interface Rule {
  match: string[];
  output?: string;
  exitCode?: number;
  sequence?: Array<{ output?: string; exitCode?: number }>;
}
interface WorldCase {
  id: string;
  app: { build_pack: string; image: string | null; tag: string | null };
  scan: { image_ref: string; image_id: string; repo_digest: string | null; rows: unknown[]; eol: Json; base_image_ref: string | null; builds_image: boolean; scanned_minutes_ago: number; candidates: Json; deployment?: boolean };
  state: { is_baseline: boolean; notified_ids: string[]; baseline_deployment?: boolean; created_minutes_ago?: number } | null;
  daily_today?: number;
  lock_held?: boolean;
  sboms?: string[];
  responses: Rule[];
  options?: { candidateCheck?: boolean; checkGaveUp?: boolean };
}
interface Cases {
  tags: Array<{ id: string; current: string; tags: string[] }>;
  evaluator: Array<{ id: string; current: string; candidate: string; countMedium: boolean; currentEol?: Json; candidateEol?: Json }>;
  registry: Array<{ id: string; config: string | null; registry: string }>;
  runs: WorldCase[];
  after: WorldCase[];
}
interface Outcome {
  candidates: Json;
  sboms: Array<{ image_id: string; platform: string; packages: number; packages_truncated: boolean; touched: boolean }>;
  daily: { today: number; date: string | null };
  state: { notified_ids: string[]; digest_ids: string[]; notified_candidates: string[]; is_baseline: boolean; baseline_deployment: boolean } | null;
  notifications: Array<Record<string, unknown>>;
  jobs: Array<{ class: string; scanId?: string; scannedAt?: string | null }>;
}
interface Goldens {
  now: string;
  tags: Record<string, unknown>;
  evaluator: Record<string, unknown>;
  registry: Record<string, unknown>;
  runs: Record<string, Outcome & { thrown: string | null; processes: Array<{ script: string; output?: string; exitCode?: number }> }>;
  after: Record<string, Outcome>;
}

const CASES = read("cases.json") as Cases;
const GOLDENS = read("goldens.json") as Goldens;
const NOW = new Date(GOLDENS.now);
const BASE_URL = "https://coolify.example";
const SERVER: ScanServer = { id: 1, uuid: "s1parityserveruuid000001", name: "parity-server", isImageScanEnabled: true, serverMetadata: null };

const grypePayload = (rows: unknown[], eol: Json): string => [JSON.stringify({ eol }), ...rows.map((r) => JSON.stringify(r))].join("\n");
const minutesAgo = (n: number): Date => new Date(NOW.getTime() - n * 60_000);

function world(c: WorldCase): { owner: ApplicationModel; scan: ImageScanRow; data: ScanData; state: NotificationState | null } {
  const owner: ApplicationModel = {
    kind: "application",
    morphClass: MORPH.application,
    id: 1,
    uuid: "a1parityimageapp00000001",
    name: "parity-app",
    buildPack: c.app.build_pack,
    dockerRegistryImageName: c.app.image,
    dockerRegistryImageTag: c.app.tag,
    dockerfile: null,
    dockerCompose: null,
    dockerComposeRaw: null,
    dockerComposeImageOverrides: null,
    composeParsingVersion: null,
    dockerComposeCustomBuildCommand: null,
    dockerComposeCustomStartCommand: null,
    settings: { isImageScanEnabled: true, isRawComposeDeploymentEnabled: false },
    destinationServer: SERVER,
    environment: { uuid: "r".repeat(24), projectUuid: "prj0000000000000000000001" },
    variables: new Map(),
  };
  const s = c.scan;
  const scan: ImageScanRow = {
    id: 1,
    uuid: "scan000000000000000000001",
    serverId: 1,
    imageId: s.image_id,
    repoDigest: s.repo_digest,
    resourceType: MORPH.application,
    resourceId: 1,
    imageRef: s.image_ref,
    deploymentQueueId: s.deployment ? 1 : null,
    status: "completed",
    errorCode: null,
    errorContext: null,
    summary: { eol_distro: s.eol, truncated: false },
    findings: JSON.parse(JSON.stringify(parseGrypeReport(grypePayload(s.rows, s.eol)).findings)) as Json,
    candidates: s.candidates,
    baseImageRef: s.base_image_ref,
    buildsImage: s.builds_image,
    isBaseline: false,
    grypeDbBuiltAt: new Date(NOW.getTime() - 6 * 3_600_000),
    scannedAt: minutesAgo(s.scanned_minutes_ago),
  };
  const data: ScanData = {
    now: NOW,
    scans: [scan],
    deployments: new Map(s.deployment ? [[1, { id: 1, applicationId: "1", pullRequestId: 0, forceRebuild: false, commit: null, status: "finished" }]] : []),
    latestFinishedCommit: new Map(s.deployment ? [[1, null]] : []),
    ignores: [],
    policies: [],
    instancePolicy: { id: 1, scopeType: null, scopeId: null, gateMode: "off", onScanError: "deploy", countMedium: false },
    servers: new Map([[1, SERVER]]),
    owners: new Map([[1, owner]]),
  };
  const st = c.state;
  const state: NotificationState | null =
    st === null
      ? null
      : { id: 1, notifiedIds: st.notified_ids, digestIds: [], notifiedCandidates: [], isBaseline: st.is_baseline, baselineDeploymentQueueId: st.baseline_deployment ? 1 : null, createdAt: minutesAgo(st.created_minutes_ago ?? 600) };
  return { owner, scan, data, state };
}

/** What afterScan() leaves: the state row as Coolify reads it back, the alert's fields and the held scans. */
function notify(c: WorldCase, w: ReturnType<typeof world>, options: { candidateCheck?: boolean; checkGaveUp?: boolean }): Pick<Outcome, "state" | "notifications" | "jobs"> {
  const plan = afterScanPlan({ scan: w.scan, owner: w.owner, data: w.data, state: w.state, ...options });
  let state = w.state === null ? null : { notified_ids: w.state.notifiedIds, digest_ids: w.state.digestIds, notified_candidates: w.state.notifiedCandidates, is_baseline: w.state.isBaseline, baseline_deployment: w.state.baselineDeploymentQueueId !== null };
  const write = plan.write;
  if (write?.kind === "create") state = { notified_ids: write.notifiedIds, digest_ids: write.digestIds, notified_candidates: write.notifiedCandidates, is_baseline: true, baseline_deployment: write.baselineDeploymentQueueId !== null };
  else if (write?.kind === "update" && state !== null) {
    state = { ...state, notified_ids: write.notifiedIds, digest_ids: write.digestIds, notified_candidates: write.notifiedCandidates ?? state.notified_candidates, is_baseline: write.isBaseline ?? state.is_baseline };
  }
  void c;
  return {
    state,
    notifications: plan.alert.length === 0 ? [] : [{ class: "ExploitedProblemFound", ...exploitedProblemFound(w.owner, plan.alert, BASE_URL).input }],
    jobs: [...plan.held].map(([scanId, scannedAt]) => ({ class: "ImageScanAlertCheckJob", scanId: scanId === w.scan.id ? "scan" : String(scanId), scannedAt })),
  };
}

const phpTrim = (s: string): string => s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");

describe("TagSelector (DP-215)", () => {
  it.each(CASES.tags)("$id: $current", (c) => {
    expect({ isVersion: isVersionTag(c.current), ...selectTags(c.current, c.tags) }).toEqual(GOLDENS.tags[c.id]);
  });
});

describe("CandidateEvaluator (DP-215)", () => {
  it.each(CASES.evaluator)("$id", (c) => {
    const current = parseGrypeReport(c.current).findings;
    const candidate = parseGrypeReport(c.candidate).findings;
    const rules = new RelevanceRules(IgnoreMatcher.fromIgnores([], NOW), c.countMedium);
    const relevant = relevantOf(current, rules);
    expect({
      isBetter: isBetter(current, candidate, rules, c.currentEol ?? null, c.candidateEol ?? null),
      fixedIds: fixedIds(current, candidate, rules.withAllMediums()),
      fixes: severityCounts(fixedOf(relevant, candidate)),
      added: addedCount(relevant, candidate, rules),
      left: severityCounts(relevantOf(candidate, rules)),
      shared: sharedOf(current, candidate).map((f: Finding) => f.id),
      signal: current.map((f) => exploitSignal(f)),
    }).toEqual(GOLDENS.evaluator[c.id]);
  });
});

describe("DockerRegistryLogins::singleRegistryConfig (DP-215)", () => {
  it.each(CASES.registry)("$id", (c) => {
    expect(singleRegistryConfig(c.config, c.registry)).toEqual(GOLDENS.registry[c.id]);
  });
});

describe("RefreshCandidates over a fake SSH executor (DP-215)", () => {
  it.each(CASES.runs)("$id", async (c) => {
    const golden = GOLDENS.runs[c.id]!;
    const w = world(c);
    const processes: Array<{ script: string; output?: string; exitCode?: number }> = [];
    const matched = new Map<number, number>();
    const sboms = [{ image_id: c.scan.image_id, platform: "linux/amd64", packages: 0, packages_truncated: false, touched: false }, ...(c.sboms ?? []).map((ch) => ({ image_id: `sha256:${ch.repeat(64)}`, platform: "linux/amd64", packages: 0, packages_truncated: false, touched: false }))];
    let today = c.daily_today ?? 0;
    let lockHeld = c.lock_held === true;
    const env: CandidateEnv = {
      server: { id: "1", name: "parity-server", user: "root", serverMetadata: null, settings: { is_image_scan_enabled: true, image_scan_memory_mb: null, image_scan_syft_timeout: null, image_scan_grype_timeout: null, image_scan_cpus: null }, transferredAway: false, functional: true },
      now: () => NOW,
      runId: () => "r".repeat(24),
      remote: async (commands) => {
        const script = commands.join("\n");
        let answer: { output: string; exitCode: number } = { output: "", exitCode: 0 };
        for (const [index, rule] of c.responses.entries()) {
          if (!rule.match.every((m) => script.includes(m))) continue;
          const n = (matched.get(index) ?? 0) + 1;
          matched.set(index, n);
          const given = rule.sequence ? (rule.sequence[n - 1] ?? rule.sequence[rule.sequence.length - 1]!) : rule;
          answer = { output: given.output ?? "", exitCode: given.exitCode ?? 0 };
          break;
        }
        processes.push({ script, ...(answer.output === "" ? {} : { output: answer.output }), ...(answer.exitCode === 0 ? {} : { exitCode: answer.exitCode }) });
        return answer.exitCode === 0 ? phpTrim(answer.output) : null;
      },
      store: {
        cacheGet: async () => null,
        cacheAdd: async () => {
          if (lockHeld) return false;
          lockHeld = true;
          return true;
        },
        cacheForgetIf: async () => {
          lockHeld = c.lock_held === true;
          return true;
        },
        findSbomId: async (imageId) => {
          const i = sboms.findIndex((s) => s.image_id === imageId);
          return i === -1 ? null : i + 1;
        },
        touchSbom: async (id) => {
          sboms[id - 1]!.touched = true;
        },
        saveSbom: async (row) => {
          const entry = { image_id: row.imageId, platform: row.platform, packages: (JSON.parse(row.packagesJson) as unknown[]).length, packages_truncated: row.packagesTruncated, touched: true };
          const i = sboms.findIndex((s) => s.image_id === row.imageId);
          if (i === -1) sboms.push(entry);
          else sboms[i] = entry;
          return i === -1 ? sboms.length : i + 1;
        },
        dailyScansLeft: async () => Math.max(0, 20 - today),
        reserveDailyScan: async () => {
          if (today >= 20) return false;
          today++;
          return true;
        },
      },
    };
    const outcome = await refreshCandidates(env, { scan: w.scan, owner: w.owner, data: w.data, platform: "linux/amd64", scanEnabled: true });
    expect(golden.thrown).toBeNull();
    expect(processes).toEqual(golden.processes);
    expect(outcome.kind).not.toBe("busy");
    expect(outcome.kind === "stored" ? outcome.candidates : null).toEqual(golden.candidates);
    expect(sboms).toEqual(golden.sboms);
    expect(today).toBe(golden.daily.today);
    if (outcome.kind === "stored") w.scan.candidates = outcome.candidates;
    const checkGaveUp = outcome.kind === "skipped" && outcome.checkGaveUp;
    expect(notify(c, w, { candidateCheck: true, checkGaveUp })).toEqual({ state: golden.state, notifications: golden.notifications, jobs: golden.jobs });
  });
});

describe("ScanNotifications::afterScan (DP-215)", () => {
  it.each(CASES.after)("$id", (c) => {
    const golden = GOLDENS.after[c.id]!;
    const w = world(c);
    expect(notify(c, w, c.options ?? {})).toEqual({ state: golden.state, notifications: golden.notifications, jobs: golden.jobs });
  });
});
