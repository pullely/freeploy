// The SQL of DP-216 (ImageRescanJob) on the schema at head: the servers the cron rescans, an additional destination's
// applications, the existing previews, the scans of a server in retention's order with their deployment's pull request,
// an application's retention settings and finished commits, the scans and unused SBOMs deleted, the server's retention
// switch and the ignores that ended — each org's rows to itself.
import type { PGlite } from "@electric-sql/pglite";
import {
  withOrg,
  asPlatformAdmin,
  insertPrivateKey,
  insertServer,
  insertProject,
  listServerDestinations,
  insertDockerImageApplication,
  listServersToRescan,
  listAdditionalDestinationApplicationIds,
  listPreviewPullRequests,
  listServerScansForRetention,
  findRetentionApplication,
  listFinishedDeploymentCommits,
  deleteServerScans,
  listUnusedSboms,
  deleteUnusedSboms,
  serverImageRetentionDisabled,
  listEndedImageScanIgnores,
  saveServerHostScan,
  recordServerHostScanFailure,
  findServerPatchState,
  saveServerPatchCheck,
  listServersForPatchCheck,
  savePatchSettings,
  saveAutomaticSecurityUpdates,
  updateApplicationImageTag,
  updateDatabaseImage,
  findServiceComposeRaw,
  updateServiceComposeRaw,
  updateServicePartImage,
  findRunningDeployment,
  findServerHostScan,
  findDigestState,
  insertDigestState,
  updateDigestState,
  isApplicationDeploying,
  listEndingImageScanIgnores,
  listImageScanningServers,
  listOrgsToDigest,
  APPLICATION_WEBHOOK_SECRET_COLUMNS,
  type NewDockerImageApplication,
} from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { deployDatabase, executor } from "./deploy-schema.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const APP_MORPH = "App\\Models\\Application";
const NOW = new Date("2026-11-20T10:00:00Z");

let db: PGlite;
let ex: TransactionalSqlExecutor;
const ids: Record<string, number> = {};
const admin = <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => asPlatformAdmin(ex, async (tx) => (await tx.execute<T>(sql, params)).rows);

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
  await withOrg(ex, A, async (tx) => {
    const key = await insertPrivateKey(tx, { orgId: A, uuid: "keya", name: "key", description: null, privateKey: "fp1:fake", fingerprint: null });
    const row = await insertServer(tx, {
      orgId: A, uuid: "srva", name: "server-a", description: null, ip: "203.0.113.10", user: "root", port: 22, privateKeyId: key.id,
      proxy: { type: "TRAEFIK", status: "exited" }, serverRole: "both", imageScanEnabled: true, defaultDestinationUuid: "dsta",
    });
    const destination = (await listServerDestinations(tx, row.id))[0]!;
    const { environment } = await insertProject(tx, { orgId: A, uuid: "prja", name: "Project-a", description: null, productionEnvironmentUuid: "enva" });
    const uuid = "appa".padEnd(24, "a");
    const app: NewDockerImageApplication = {
      orgId: A, uuid, name: "app-a", fqdn: null, domainPortOverrides: null, dockerRegistryImageName: "nginx", dockerRegistryImageTag: "1.27.1",
      environmentId: environment.id, destinationId: destination.id, destinationType: "standalone",
      webhookSecrets: Object.fromEntries(APPLICATION_WEBHOOK_SECRET_COLUMNS.map((c) => [c, `fp1:${uuid}:${c}`])) as NewDockerImageApplication["webhookSecrets"],
    };
    ids.server = Number(row.id);
    ids.destination = Number(destination.id);
    ids.app = Number((await insertDockerImageApplication(tx, app)).id);
  });
  await admin("UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = $1", [ids.server]);
  await admin("INSERT INTO deploy.additional_destinations (application_id, server_id, standalone_docker_id, org_id) VALUES ($1, $2, $3, $4)", [ids.app, ids.server, ids.destination, A]);
  await admin("INSERT INTO deploy.application_previews (uuid, pull_request_id, pull_request_html_url, application_id, org_id) VALUES ('pv7', 7, 'https://x/7', $1, $2), ('pv9', 9, 'https://x/9', $1, $2)", [ids.app, A]);
  await admin("UPDATE deploy.application_previews SET deleted_at = '2026-11-01 00:00:00' WHERE uuid = 'pv9'");
  const deployments = await admin<{ id: number }>(
    `INSERT INTO deploy.application_deployment_queues (application_id, deployment_uuid, pull_request_id, status, "commit", created_at, org_id) VALUES
       ($1, 'd1', 0, 'finished', 'c1', '2026-11-20 09:00:00', $2), ($1, 'd2', 0, 'finished', 'c2', '2026-11-20 08:00:00', $2),
       ($1, 'd3', 7, 'finished', 'p7', '2026-11-20 09:30:00', $2), ($1, 'd4', 0, 'failed', 'c3', '2026-11-20 09:40:00', $2)
     RETURNING id::float8 AS id`,
    [String(ids.app), A],
  );
  ids.d1 = Number(deployments[0]!.id);
  ids.d3 = Number(deployments[2]!.id);
  const sbom = await admin<{ id: number }>("INSERT INTO deploy.image_sboms (server_id, image_id, platform, packages, last_used_at, org_id) VALUES ($1, 'sha256:used', 'linux/amd64', '[]', '2026-01-01 00:00:00', $2) RETURNING id::float8 AS id", [ids.server, A]);
  const unused = await admin<{ id: number }>("INSERT INTO deploy.image_sboms (server_id, image_id, platform, packages, last_used_at, org_id) VALUES ($1, 'sha256:old', 'linux/amd64', '[]', '2026-01-01 00:00:00', $2), ($1, 'sha256:new', 'linux/amd64', '[]', '2026-11-19 00:00:00', $2) RETURNING id::float8 AS id", [ids.server, A]);
  ids.sbomUnused = Number(unused[0]!.id);
  await admin(
    `INSERT INTO deploy.image_scans (uuid, server_id, image_sbom_id, image_id, resource_type, resource_id, image_ref, status, deployment_queue_id, scanned_at, updated_at, org_id) VALUES
       ('s1', $1, $2, 'sha256:1', $3, $4, 'nginx:1', 'completed', $5, '2026-11-20 09:00:00', '2026-11-20 09:00:00', $6),
       ('s2', $1, NULL, 'sha256:2', $3, $4, 'nginx:2', 'completed', $7, '2026-11-20 09:30:00', '2026-11-20 09:30:00', $6),
       ('s3', $1, NULL, 'sha256:3', $3, $4, 'nginx:3', 'failed', NULL, NULL, '2026-11-20 08:00:00', $6)`,
    [ids.server, sbom[0]!.id, APP_MORPH, ids.app, ids.d1, A, ids.d3],
  );
  await admin(
    `INSERT INTO deploy.image_scan_ignores (uuid, resource_type, resource_id, vulnerability_id, reason, expires_at, created_at, org_id) VALUES
       ('i1', $1, $2, 'CVE-1', 'r', '2026-11-19 10:00:00', '2026-10-01 00:00:00', $3),
       ('i2', NULL, NULL, 'CVE-2', 'r', NULL, '2026-08-21 12:00:00', $3),
       ('i3', NULL, NULL, 'CVE-3', 'r', '2026-11-10 00:00:00', '2026-10-01 00:00:00', $3),
       ('i4', NULL, NULL, 'CVE-4', 'r', NULL, '2026-11-01 00:00:00', $3)`,
    [APP_MORPH, ids.app, A],
  );
}, 120_000);

afterAll(async () => db?.close());

describe("ImageRescanJob's SQL (DP-216)", () => {
  it("lists the servers the cron rescans, as the platform operator", async () => {
    const rows = await asPlatformAdmin(ex, (tx) => listServersToRescan(tx));
    expect(rows.map((r) => ({ ...r }))).toEqual([{ id: String(ids.server), uuid: "srva", org_id: A, server_timezone: "UTC", can_run: true }]);
    await admin("UPDATE deploy.servers SET server_metadata = '{\"transfer\":{\"status\":\"transferred\"}}' WHERE id = $1", [ids.server]);
    expect((await asPlatformAdmin(ex, (tx) => listServersToRescan(tx)))[0]!.can_run).toBe(false);
    await admin("UPDATE deploy.servers SET server_metadata = NULL WHERE id = $1", [ids.server]);
  });

  it("reads the owners' additional destinations and existing previews in the org only", async () => {
    expect(await withOrg(ex, A, (tx) => listAdditionalDestinationApplicationIds(tx, ids.server!))).toEqual([ids.app]);
    expect(await withOrg(ex, B, (tx) => listAdditionalDestinationApplicationIds(tx, ids.server!))).toEqual([]);
    expect(await withOrg(ex, A, (tx) => listPreviewPullRequests(tx, [ids.app!]))).toEqual([{ application_id: ids.app, pull_request_id: 7 }]);
    expect(await withOrg(ex, B, (tx) => listPreviewPullRequests(tx, [ids.app!]))).toEqual([]);
  });

  it("reads the scans in retention's order and the application's rollback inputs", async () => {
    const rows = await withOrg(ex, A, (tx) => listServerScansForRetention(tx, ids.server!));
    // coalesce(scanned_at, updated_at) desc, id desc.
    expect(rows.map((r) => [r.image_id, r.deployment_pull_request_id])).toEqual([["sha256:2", 7], ["sha256:1", 0], ["sha256:3", null]]);
    expect(await withOrg(ex, A, (tx) => findRetentionApplication(tx, ids.app!))).toMatchObject({ id: ids.app, docker_registry_image_name: "nginx", docker_images_to_keep: 2 });
    expect((await withOrg(ex, A, (tx) => listFinishedDeploymentCommits(tx, ids.app!))).map((d) => d.commit)).toEqual(["c1", "c2"]);
    expect(await withOrg(ex, A, (tx) => serverImageRetentionDisabled(tx, ids.server!))).toBe(false);
    expect(await withOrg(ex, B, (tx) => deleteServerScans(tx, ids.server!, rows.map((r) => r.id)))).toBe(0);
    expect(await withOrg(ex, A, (tx) => deleteServerScans(tx, ids.server!, [rows[2]!.id]))).toBe(1);
  });

  it("deletes the SBOMs no scan used for 30 days", async () => {
    const before = new Date(NOW.getTime() - 30 * 86_400_000);
    const unused = await withOrg(ex, A, (tx) => listUnusedSboms(tx, ids.server!, before, 500));
    expect(unused).toEqual([{ id: ids.sbomUnused, image_id: "sha256:old" }]);
    expect(await withOrg(ex, B, (tx) => deleteUnusedSboms(tx, ids.server!, [ids.sbomUnused!]))).toBe(0);
    expect(await withOrg(ex, A, (tx) => deleteUnusedSboms(tx, ids.server!, [ids.sbomUnused!]))).toBe(1);
  });

  it("finds the ignores that ended in the last two days, by their date or by the 90 days of an exploit signal", async () => {
    const ended = await withOrg(ex, A, (tx) => listEndedImageScanIgnores(tx, NOW, 90));
    expect(ended.map((i) => [i.resource_type, i.resource_id])).toEqual([[APP_MORPH, ids.app], [null, null]]);
    expect(await withOrg(ex, B, (tx) => listEndedImageScanIgnores(tx, NOW, 90))).toEqual([]);
  });
});

describe("the host scan and the rebuild's SQL (DP-217)", () => {
  it("records a failure, saves a result over it and keeps it on the next failure, in the org only", async () => {
    await withOrg(ex, A, (tx) => recordServerHostScanFailure(tx, A, ids.server!, "lock_busy", null));
    expect(await withOrg(ex, A, (tx) => findServerHostScan(tx, ids.server!))).toMatchObject({ error_code: "lock_busy", findings: null });
    await withOrg(ex, A, (tx) => saveServerHostScan(tx, A, ids.server!, { eolJson: null, summaryJson: '{"critical":1}', findingsJson: '[{"id":"CVE-1"}]', findingsTruncated: false, grypeDbBuiltAt: NOW }));
    await withOrg(ex, A, (tx) => recordServerHostScanFailure(tx, A, ids.server!, "unknown", '{"detail":"x"}'));
    const row = await withOrg(ex, A, (tx) => findServerHostScan(tx, ids.server!));
    expect(row).toMatchObject({ error_code: "unknown" });
    expect(JSON.stringify(row)).toContain("CVE-1");
    expect(await withOrg(ex, B, (tx) => findServerHostScan(tx, ids.server!))).toBeNull();
    expect((await admin<{ n: number }>("SELECT count(*)::int AS n FROM deploy.server_host_scans WHERE server_id = $1", [ids.server]))[0]!.n).toBe(1);
  });

  it("reads the running deployment: the latest finished one that is not a preview, by id", async () => {
    expect(await withOrg(ex, A, (tx) => findRunningDeployment(tx, ids.app!))).toMatchObject({ id: Math.max(ids.d1!, ids.d1! + 1), commit: "c2", only_this_server: false });
    expect(await withOrg(ex, B, (tx) => findRunningDeployment(tx, ids.app!))).toBeNull();
  });
});

describe("the patch check's SQL (DP-237)", () => {
  it("saves a check (a result, an error, an empty array) and reads it back, in the org only", async () => {
    expect(await withOrg(ex, A, (tx) => findServerPatchState(tx, ids.server!))).toEqual({ patch_check_result: null, patch_check_error: null });
    await withOrg(ex, A, (tx) => saveServerPatchCheck(tx, ids.server!, '{"total_updates":1,"updates":[{"package":"curl"}],"osId":"ubuntu","package_manager":"apt"}', null));
    expect(await withOrg(ex, A, (tx) => findServerPatchState(tx, ids.server!))).toEqual({ patch_check_result: { total_updates: 1, updates: [{ package: "curl" }], osId: "ubuntu", package_manager: "apt" }, patch_check_error: null });
    await withOrg(ex, A, (tx) => saveServerPatchCheck(tx, ids.server!, "[]", "Server is not reachable or not ready."));
    expect(await withOrg(ex, A, (tx) => findServerPatchState(tx, ids.server!))).toEqual({ patch_check_result: [], patch_check_error: "Server is not reachable or not ready." });
    const at = await admin<{ checked: boolean }>("SELECT patch_checked_at IS NOT NULL AS checked FROM deploy.server_settings WHERE server_id = $1", [ids.server]);
    expect(at[0]!.checked).toBe(true);
    expect(await withOrg(ex, B, (tx) => findServerPatchState(tx, ids.server!))).toBeNull();
    await withOrg(ex, B, (tx) => saveServerPatchCheck(tx, ids.server!, "{}", "other org"));
    expect((await withOrg(ex, A, (tx) => findServerPatchState(tx, ids.server!)))!.patch_check_error).toBe("Server is not reachable or not ready.");
  });
});

describe("the scheduled patch check and the Patching page's settings (DP-251)", () => {
  it("lists every server with an address, its time zone and check frequency, as the platform operator", async () => {
    const rows = await asPlatformAdmin(ex, (tx) => listServersForPatchCheck(tx));
    expect(rows.map((r) => ({ ...r }))).toEqual([{ id: String(ids.server), uuid: "srva", org_id: A, server_timezone: "UTC", patch_check_frequency: null }]);
  });

  it("stores the frequency, the time and the switch, in the org only", async () => {
    const read = () => admin<Record<string, unknown>>("SELECT patch_check_frequency, auto_security_updates_time, is_auto_security_updates_enabled FROM deploy.server_settings WHERE server_id = $1", [ids.server]);
    await withOrg(ex, A, (tx) => savePatchSettings(tx, ids.server!, "daily", "04:30"));
    expect(await read()).toEqual([{ patch_check_frequency: "daily", auto_security_updates_time: "04:30", is_auto_security_updates_enabled: false }]);
    await withOrg(ex, A, (tx) => saveAutomaticSecurityUpdates(tx, ids.server!, true, "05:00"));
    expect(await read()).toEqual([{ patch_check_frequency: "daily", auto_security_updates_time: "05:00", is_auto_security_updates_enabled: true }]);
    expect((await asPlatformAdmin(ex, (tx) => listServersForPatchCheck(tx)))[0]!.patch_check_frequency).toBe("daily");
    await withOrg(ex, B, (tx) => savePatchSettings(tx, ids.server!, null, "01:00"));
    await withOrg(ex, A, (tx) => savePatchSettings(tx, ids.server!, null, "03:00"));
    await withOrg(ex, A, (tx) => saveAutomaticSecurityUpdates(tx, ids.server!, false, "03:00"));
    expect(await read()).toEqual([{ patch_check_frequency: null, auto_security_updates_time: "03:00", is_auto_security_updates_enabled: false }]);
  });
});

describe("Update image's SQL (DP-238)", () => {
  it("changes an app's tag in the org only; a missing service has no compose file", async () => {
    await withOrg(ex, B, (tx) => updateApplicationImageTag(tx, ids.app!, "9.9"));
    await withOrg(ex, A, (tx) => updateApplicationImageTag(tx, ids.app!, "1.27.4"));
    expect((await admin<{ tag: string }>("SELECT docker_registry_image_tag AS tag FROM deploy.applications WHERE id = $1", [ids.app]))[0]!.tag).toBe("1.27.4");
    await withOrg(ex, A, (tx) => updateApplicationImageTag(tx, ids.app!, "1.27.1"));
    expect(await withOrg(ex, A, (tx) => findServiceComposeRaw(tx, 999999))).toBeUndefined();
    await withOrg(ex, A, async (tx) => {
      await updateServiceComposeRaw(tx, 999999, "services: {}");
      await updateServicePartImage(tx, "application", 999999, "nginx:1");
      await updateServicePartImage(tx, "database", 999999, "postgres:16");
      await updateDatabaseImage(tx, "postgresql", 999999, "postgres:16");
    });
  });
});

describe("the digest's SQL (DP-218)", () => {
  const v = { notifiedIds: ["CVE-1"], digestIds: ["CVE-1", "CVE-2"], notifiedCandidates: ["nginx:1@sha256:1"], checkReported: true, heldDigests: 2 };
  it("creates an owner's row once, not a baseline, locks and updates it in the org only", async () => {
    expect(await withOrg(ex, A, (tx) => findDigestState(tx, APP_MORPH, ids.app!))).toBeNull();
    await withOrg(ex, A, (tx) => insertDigestState(tx, A, APP_MORPH, ids.app!, v));
    await withOrg(ex, A, (tx) => insertDigestState(tx, A, APP_MORPH, ids.app!, { ...v, notifiedIds: ["other"] }));
    const row = await withOrg(ex, A, (tx) => findDigestState(tx, APP_MORPH, ids.app!, true));
    expect(row).toMatchObject({ notified_ids: ["CVE-1"], digest_ids: ["CVE-1", "CVE-2"], is_baseline: false, check_reported: true, held_digests: 2 });
    expect(await withOrg(ex, B, (tx) => findDigestState(tx, APP_MORPH, ids.app!))).toBeNull();
    await withOrg(ex, A, (tx) => updateDigestState(tx, Number(row!.id), { ...v, checkReported: false, heldDigests: 0 }));
    expect(await withOrg(ex, A, (tx) => findDigestState(tx, APP_MORPH, ids.app!))).toMatchObject({ check_reported: false, held_digests: 0 });
  });

  it("reads a running deployment, the ending ignores, the scanning servers and the orgs to digest", async () => {
    expect(await withOrg(ex, A, (tx) => isApplicationDeploying(tx, ids.app!))).toBe(false);
    const ending = await withOrg(ex, A, (tx) => listEndingImageScanIgnores(tx, new Date("2026-11-18T00:00:00Z"), 7));
    expect(ending.map((i) => i.vulnerability_id)).toEqual(["CVE-1"]);
    expect((await withOrg(ex, A, (tx) => listImageScanningServers(tx))).map((s) => ({ ...s }))).toEqual([{ id: String(ids.server), uuid: "srva", name: "server-a", transferred: false }]);
    expect(await withOrg(ex, B, (tx) => listImageScanningServers(tx))).toEqual([]);
    expect(await asPlatformAdmin(ex, (tx) => listOrgsToDigest(tx))).toEqual([A]);
  });
});
