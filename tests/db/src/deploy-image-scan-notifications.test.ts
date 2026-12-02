// The SQL of DP-215 on the schema at head: a scan's check target (its page resource and SBOM platform), its candidates
// written, the server's daily count of registry scans (reset on a new day, raised under the limit), the notification
// state row (created once, locked, updated) and the preview check — each org's rows to itself.
import type { PGlite } from "@electric-sql/pglite";
import {
  withOrg,
  asPlatformAdmin,
  insertPrivateKey,
  insertServer,
  insertProject,
  listServerDestinations,
  insertDockerImageApplication,
  findImageScanCheckTarget,
  saveImageScanCandidates,
  candidateScansToday,
  reserveCandidateScan,
  lockImageScanNotificationState,
  insertImageScanNotificationState,
  updateImageScanNotificationState,
  isPreviewDeployment,
  APPLICATION_WEBHOOK_SECRET_COLUMNS,
  type NewDockerImageApplication,
} from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { deployDatabase, executor } from "./deploy-schema.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const APP_MORPH = "App\\Models\\Application";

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
    ids.app = Number((await insertDockerImageApplication(tx, app)).id);
  });
  const sbom = await admin<{ id: number }>(`INSERT INTO deploy.image_sboms (server_id, image_id, platform, packages, last_used_at, org_id) VALUES ($1, 'sha256:x', 'linux/arm64', '[]', '2026-01-01 00:00:00', $2) RETURNING id::float8 AS id`, [ids.server, A]);
  const scan = await admin<{ id: number }>(
    `INSERT INTO deploy.image_scans (uuid, server_id, image_sbom_id, image_id, resource_type, resource_id, image_ref, status, org_id) VALUES ('scana', $1, $2, 'sha256:x', $3, $4, 'nginx:1.27.1', 'completed', $5) RETURNING id::float8 AS id`,
    [ids.server, sbom[0]!.id, APP_MORPH, ids.app, A],
  );
  ids.scan = Number(scan[0]!.id);
  const deployment = await admin<{ id: number }>(
    `INSERT INTO deploy.application_deployment_queues (application_id, deployment_uuid, pull_request_id, status, org_id) VALUES ($1, 'dep-preview', 7, 'finished', $2) RETURNING id::float8 AS id`,
    [String(ids.app), A],
  );
  ids.preview = Number(deployment[0]!.id);
}, 120_000);

afterAll(async () => db?.close());

describe("the scan of a version check", () => {
  it("reads its page resource and SBOM platform, and writes its candidates, in its org only", async () => {
    const target = await withOrg(ex, A, (tx) => findImageScanCheckTarget(tx, ids.scan!));
    expect(target).toMatchObject({ uuid: "scana", server_id: String(ids.server), page_type: "application", page_uuid: "appa".padEnd(24, "a"), platform: "linux/arm64" });
    expect(await withOrg(ex, B, (tx) => findImageScanCheckTarget(tx, ids.scan!))).toBeNull();
    expect(await withOrg(ex, B, (tx) => saveImageScanCandidates(tx, ids.scan!, "{}"))).toBe(false);
    expect(await withOrg(ex, A, (tx) => saveImageScanCandidates(tx, ids.scan!, JSON.stringify({ status: "ok", entries: [] })))).toBe(true);
    expect((await admin<{ c: string }>("SELECT candidates::text AS c FROM deploy.image_scans WHERE id = $1", [ids.scan]))[0]!.c).toBe('{"status": "ok", "entries": []}');
  });
});

describe("the daily limit of registry scans", () => {
  it("resets an older day, counts under the limit and refuses at it", async () => {
    await admin("UPDATE deploy.server_settings SET image_candidate_scans_today = 19, image_candidate_scans_date = '2020-01-01' WHERE server_id = $1", [ids.server]);
    expect(await withOrg(ex, A, (tx) => candidateScansToday(tx, ids.server!))).toBe(0);
    expect(await withOrg(ex, A, (tx) => reserveCandidateScan(tx, ids.server!, 2))).toBe(true);
    expect(await withOrg(ex, A, (tx) => reserveCandidateScan(tx, ids.server!, 2))).toBe(true);
    expect(await withOrg(ex, A, (tx) => reserveCandidateScan(tx, ids.server!, 2))).toBe(false);
    expect(await withOrg(ex, A, (tx) => candidateScansToday(tx, ids.server!))).toBe(2);
    expect(await withOrg(ex, B, (tx) => reserveCandidateScan(tx, ids.server!, 20))).toBe(false);
  });
});

describe("the notification state", () => {
  it("is created once, locked and updated in its org", async () => {
    expect(await withOrg(ex, A, (tx) => lockImageScanNotificationState(tx, APP_MORPH, ids.app!))).toBeNull();
    const row = { resourceType: APP_MORPH, resourceId: ids.app!, notifiedIds: ["CVE-1"], digestIds: [], notifiedCandidates: ["nginx:1.27.3@sha256:3"], baselineDeploymentQueueId: null };
    await withOrg(ex, A, (tx) => insertImageScanNotificationState(tx, A, row));
    await withOrg(ex, A, (tx) => insertImageScanNotificationState(tx, A, { ...row, notifiedIds: ["other"] }));
    const state = await withOrg(ex, A, (tx) => lockImageScanNotificationState(tx, APP_MORPH, ids.app!));
    expect(state).toMatchObject({ notified_ids: ["CVE-1"], digest_ids: [], notified_candidates: ["nginx:1.27.3@sha256:3"], is_baseline: true, baseline_deployment_queue_id: null });
    expect(await withOrg(ex, B, (tx) => lockImageScanNotificationState(tx, APP_MORPH, ids.app!))).toBeNull();
    await withOrg(ex, A, (tx) => updateImageScanNotificationState(tx, Number(state!.id), { notifiedIds: ["CVE-1", "CVE-2"], digestIds: ["CVE-2"], isBaseline: false }));
    expect(await withOrg(ex, A, (tx) => lockImageScanNotificationState(tx, APP_MORPH, ids.app!))).toMatchObject({ notified_ids: ["CVE-1", "CVE-2"], digest_ids: ["CVE-2"], notified_candidates: ["nginx:1.27.3@sha256:3"], is_baseline: false });
  });

  it("knows a preview's deployment", async () => {
    expect(await withOrg(ex, A, (tx) => isPreviewDeployment(tx, ids.preview!))).toBe(true);
    expect(await withOrg(ex, A, (tx) => isPreviewDeployment(tx, 999_999))).toBe(false);
  });
});
