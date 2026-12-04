// DP-218: ImageScanDigestJob replayed against Coolify's own runs of it — fixtures/image-scan-digest/goldens.json, emitted
// by emit.php from cases.json (see its README). Each case's Docker image application, its scan (the case's Grype rows and
// candidates, its stored security status), its notification state, the team's ignores and the server's rescan failure
// count are made as the engine's models; the digest (VulnerabilityDigest's resources, ignores and servers), the state row
// afterwards (ScanNotifications::applyDigest()) and the per-team cron slot must be Coolify's.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digestOf, imageScanDigestCron, IGNORE_WINDOW_DAYS } from "@deploy-core-worker/image-scan/digest-job";
import { MORPH, type ApplicationModel, type IgnoreRow, type ImageScanRow, type ScanData, type ScanServer } from "@deploy-core-worker/image-scan/model";
import { findings, summaryFor } from "@deploy-core-worker/image-scan/resource-scans";
import { IgnoreMatcher } from "@deploy-core-worker/image-scan/rules";
import { parseGrypeReport } from "@deploy-core-worker/image-scan/scan-parsers";
import { applyDigestWrite, type DigestState } from "@deploy-core-worker/image-scan/scan-notifications";
import { store } from "@deploy-core-worker/image-scan/security-status";
import { loadTeamVulnerabilities } from "@deploy-core-worker/image-scan/team-vulnerabilities";
import type { Json } from "@deploy-core-worker/image-scan/php";
import { productName } from "./product-name.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (name: string): unknown => JSON.parse(readFileSync(resolve(HERE, "../fixtures/image-scan-digest", name), "utf8"));

interface Case {
  id: string;
  scan: { rows: unknown[]; candidates: Json; scanned_minutes_ago: number; created_minutes_ago: number };
  state: { is_baseline: boolean; notified_ids?: string[]; digest_ids?: string[]; notified_candidates?: string[]; check_reported?: boolean; held_digests?: number } | null;
  ignores?: Array<{ uuid: string; team_wide: boolean; id: string | null; package: string | null; expires_in_hours: number; named?: boolean }>;
  failures?: { days: number; last: string; notified: boolean };
}
interface Goldens {
  now: string;
  cron: Record<string, string>;
  runs: Record<string, { digests: unknown[]; state: Record<string, unknown> | null; security_status: string }>;
}

const CASES = read("cases.json") as { cron: number[]; runs: Case[] };
const GOLDENS = read("goldens.json") as Goldens;
const NOW = new Date(GOLDENS.now);
const BASE_URL = "https://coolify.example";
const SERVER: ScanServer = { id: 1, uuid: "s1parityserveruuid000001", name: "parity-server", isImageScanEnabled: true, serverMetadata: null };
const minutesAgo = (n: number): Date => new Date(NOW.getTime() - n * 60_000);
const grypePayload = (rows: unknown[]): string => [JSON.stringify({ eol: null }), ...rows.map((r) => JSON.stringify(r))].join("\n");

function world(c: Case) {
  const owner: ApplicationModel = {
    kind: "application",
    morphClass: MORPH.application,
    id: 1,
    uuid: "a1parityimageapp00000001",
    name: "parity-app",
    buildPack: "dockerimage",
    dockerRegistryImageName: "nginx",
    dockerRegistryImageTag: "1.27.1",
    dockerfile: null,
    dockerCompose: null,
    dockerComposeRaw: null,
    dockerComposeImageOverrides: null,
    composeParsingVersion: null,
    dockerComposeCustomBuildCommand: null,
    dockerComposeCustomStartCommand: null,
    settings: { isImageScanEnabled: true, isRawComposeDeploymentEnabled: false },
    destinationServer: SERVER,
    environment: { uuid: "env0000000000000000000001", projectUuid: "prj0000000000000000000001" },
    variables: new Map(),
  };
  const ignores: IgnoreRow[] = (c.ignores ?? []).map((i, n) => ({
    id: n + 1,
    uuid: i.uuid,
    resourceType: i.team_wide ? null : MORPH.application,
    resourceId: i.team_wide ? null : 1,
    vulnerabilityId: i.id,
    package: i.package,
    reason: "r",
    expiresAt: new Date(NOW.getTime() + i.expires_in_hours * 3_600_000),
    createdAt: new Date(NOW.getTime() - 10 * 86_400_000),
  }));
  const scan: ImageScanRow = {
    id: 1,
    uuid: "scan000000000000000000001",
    serverId: 1,
    imageId: `sha256:${"a".repeat(64)}`,
    repoDigest: `sha256:${"1".repeat(64)}`,
    resourceType: MORPH.application,
    resourceId: 1,
    imageRef: "nginx:1.27.1",
    deploymentQueueId: null,
    status: "completed",
    errorCode: null,
    errorContext: null,
    summary: { eol_distro: null, truncated: false },
    findings: JSON.parse(JSON.stringify(parseGrypeReport(grypePayload(c.scan.rows)).findings)) as Json,
    candidates: c.scan.candidates,
    baseImageRef: null,
    buildsImage: false,
    isBaseline: false,
    grypeDbBuiltAt: new Date(NOW.getTime() - 6 * 3_600_000),
    scannedAt: minutesAgo(c.scan.scanned_minutes_ago),
    createdAt: minutesAgo(c.scan.created_minutes_ago),
  };
  const data: ScanData = {
    now: NOW,
    scans: [scan],
    deployments: new Map(),
    latestFinishedCommit: new Map(),
    ignores,
    policies: [],
    instancePolicy: { id: 1, scopeType: null, scopeId: null, gateMode: "off", onScanError: "deploy", countMedium: false },
    servers: new Map([[1, SERVER]]),
    owners: new Map([[1, owner]]),
  };
  // The scan's stored summary and security status, as the scan wrote them (SecurityStatus::store()).
  scan.summary = summaryFor(findings(scan), IgnoreMatcher.forResource(owner, data), null, false);
  store(scan, data);
  const st = c.state;
  const state: DigestState | null =
    st === null ? null : { notifiedIds: st.notified_ids ?? [], digestIds: st.digest_ids ?? [], notifiedCandidates: st.notified_candidates ?? [], isBaseline: st.is_baseline, checkReported: st.check_reported ?? false, heldDigests: st.held_digests ?? 0 };
  return { owner, scan, data, state, ignores };
}

describe("ServerManagerJob::imageScanDigestCron (DP-218)", () => {
  it.each(CASES.cron)("team %i", (id) => {
    expect(imageScanDigestCron(id)).toBe(GOLDENS.cron[String(id)]);
  });
});

describe("ImageScanDigestJob (DP-218)", () => {
  it.each(CASES.runs)("$id", (c) => {
    const golden = GOLDENS.runs[c.id]!;
    const w = world(c);
    expect(String((w.scan.summary as Record<string, Record<string, unknown>>).security!.status)).toBe(golden.security_status);
    const entries = loadTeamVulnerabilities([w.owner], w.data);
    // endingIgnores() and failingServers(), as the job reads them.
    const window = NOW.getTime() + IGNORE_WINDOW_DAYS * 86_400_000;
    const endingIgnores = w.ignores
      .filter((i, n) => i.expiresAt!.getTime() > NOW.getTime() && i.expiresAt!.getTime() <= window && !(c.ignores![n]!.named ?? false))
      .sort((a, b) => a.expiresAt!.getTime() - b.expiresAt!.getTime());
    const failing = c.failures !== undefined && c.failures.days >= 2 && !c.failures.notified ? [{ name: SERVER.name, uuid: SERVER.uuid }] : [];
    const outcome = digestOf({ entries, data: w.data, states: new Map([["App\\Models\\Application:1", w.state]]), deploying: new Set(), resources: [w.owner], endingIgnores, failingServers: failing, baseUrl: BASE_URL });
    expect(outcome.digest === null ? [] : [JSON.parse(JSON.stringify(outcome.digest))]).toEqual(productName(golden.digests));
    let state = w.state;
    for (const mark of outcome.marks) {
      const write = applyDigestWrite(mark, state);
      state = { notifiedIds: write.notifiedIds, digestIds: write.digestIds, notifiedCandidates: write.notifiedCandidates, isBaseline: false, checkReported: write.checkReported, heldDigests: write.heldDigests };
    }
    expect(
      state === null
        ? null
        : { notified_ids: state.notifiedIds, digest_ids: state.digestIds, notified_candidates: state.notifiedCandidates, is_baseline: state.isBaseline, check_reported: state.checkReported, held_digests: state.heldDigests },
    ).toEqual(golden.state);
  });
});
