// The SQL of DP-219 on the schema at head: what the image scan gate of a deployment reads and writes — an earlier finished
// deployment, a commit that ran before, the deployments it blocked with their stored image IDs, its gate columns and those
// of the deployment that queued it, its result, the reused scans joining it, and the server of a deployment's scan — each
// org's rows to itself.
import type { PGlite } from "@electric-sql/pglite";
import {
  withOrg,
  asPlatformAdmin,
  insertPrivateKey,
  insertServer,
  insertProject,
  listServerDestinations,
  insertDockerImageApplication,
  hasEarlierFinishedDeployment,
  finishedDeploymentOfCommit,
  listBlockedGateDeployments,
  findDeploymentGate,
  saveDeploymentGateResult,
  linkImageScansToDeployment,
  findDeploymentScanServer,
  latestUnskippedDeploymentId,
  findDeployAnywayTarget,
  enqueueDeployment,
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

async function deployment(uuid: string, values: { status: string; pr?: number; commit?: string; gate?: unknown; bypassedBy?: number; parent?: string }): Promise<number> {
  const rows = await admin<{ id: number }>(
    `INSERT INTO deploy.application_deployment_queues (application_id, deployment_uuid, pull_request_id, status, commit, scan_gate_result, scan_gate_bypassed_by, parent_deployment_uuid, server_id, org_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10) RETURNING id::float8 AS id`,
    [String(ids.app), uuid, values.pr ?? 0, values.status, values.commit ?? "HEAD", values.gate === undefined ? null : JSON.stringify(values.gate), values.bypassedBy ?? null, values.parent ?? null, ids.server, A],
  );
  return Number(rows[0]!.id);
}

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
  ids.finished = await deployment("dep-finished", { status: "finished", commit: "abc123" });
  ids.preview = await deployment("dep-preview", { status: "finished", pr: 7, commit: "def456" });
  ids.blocked = await deployment("dep-blocked", { status: "failed", gate: { blocked: true, image_id: "sha256:blocked" }, bypassedBy: 5 });
  ids.passed = await deployment("dep-passed", { status: "failed", gate: { blocked: false, image_id: "sha256:passed" } });
  ids.current = await deployment("dep-current", { status: "in_progress", parent: "dep-blocked" });
  for (const [uuid, deploymentId] of [["scan-reused", ids.finished], ["scan-free", null]] as const) {
    const scan = await admin<{ id: number }>(
      `INSERT INTO deploy.image_scans (uuid, server_id, image_id, resource_type, resource_id, image_ref, status, deployment_queue_id, org_id) VALUES ($1, $2, $3, $4, $5, 'nginx:1.27.1', 'completed', $6, $7) RETURNING id::float8 AS id`,
      [uuid, ids.server, `sha256:${uuid}`, APP_MORPH, ids.app, deploymentId, A],
    );
    ids[uuid] = Number(scan[0]!.id);
  }
}, 120_000);

afterAll(async () => db?.close());

describe("the image scan gate of a deployment", () => {
  it("knows an earlier finished deployment that is not a preview, and a commit that ran", async () => {
    expect(await withOrg(ex, A, (tx) => hasEarlierFinishedDeployment(tx, ids.app!, ids.current!))).toBe(true);
    expect(await withOrg(ex, A, (tx) => hasEarlierFinishedDeployment(tx, ids.app!, ids.finished!))).toBe(false);
    expect(await withOrg(ex, A, (tx) => finishedDeploymentOfCommit(tx, ids.app!, "abc123", 0))).toBe(true);
    expect(await withOrg(ex, A, (tx) => finishedDeploymentOfCommit(tx, ids.app!, "def456", 0))).toBe(false);
    expect(await withOrg(ex, A, (tx) => finishedDeploymentOfCommit(tx, ids.app!, "def456", 7))).toBe(true);
    expect(await withOrg(ex, B, (tx) => hasEarlierFinishedDeployment(tx, ids.app!, ids.current!))).toBe(false);
  });

  it("lists the deployments it blocked, with the image IDs they stored", async () => {
    expect(await withOrg(ex, A, (tx) => listBlockedGateDeployments(tx, ids.app!, ids.current!))).toEqual([{ id: String(ids.blocked), image_id: "sha256:blocked" }]);
    expect(await withOrg(ex, A, (tx) => listBlockedGateDeployments(tx, ids.app!, ids.blocked!))).toEqual([]);
    expect(await withOrg(ex, B, (tx) => listBlockedGateDeployments(tx, ids.app!, ids.current!))).toEqual([]);
  });

  it("reads its gate columns and those of the deployment that queued it, and stores its result", async () => {
    expect(await withOrg(ex, A, (tx) => findDeploymentGate(tx, ids.current!))).toEqual({
      scan_gate_result: null,
      scan_gate_bypassed_by: null,
      parent_deployment_uuid: "dep-blocked",
      parent_scan_gate_result: { blocked: true, image_id: "sha256:blocked" },
      parent_scan_gate_bypassed_by: "5",
    });
    await withOrg(ex, A, (tx) => saveDeploymentGateResult(tx, ids.current!, JSON.stringify({ blocked: false, repo_digest: "nginx@sha256:d" })));
    expect((await withOrg(ex, A, (tx) => findDeploymentGate(tx, ids.current!)))!.scan_gate_result).toEqual({ blocked: false, repo_digest: "nginx@sha256:d" });
    expect(await withOrg(ex, B, (tx) => findDeploymentGate(tx, ids.current!))).toBeNull();
  });

  it("links the reused scans to the deployment, once, in its org only", async () => {
    await withOrg(ex, B, (tx) => linkImageScansToDeployment(tx, APP_MORPH, ids.app!, [ids["scan-reused"]!], ids.current!));
    const linked = () => admin<{ uuid: string; d: number | null }>("SELECT uuid, deployment_queue_id::float8 AS d FROM deploy.image_scans ORDER BY id");
    expect(await linked()).toEqual([{ uuid: "scan-reused", d: ids.finished }, { uuid: "scan-free", d: null }]);
    await withOrg(ex, A, (tx) => linkImageScansToDeployment(tx, APP_MORPH, ids.app!, [ids["scan-reused"]!, ids["scan-free"]!], ids.current!));
    expect(await linked()).toEqual([{ uuid: "scan-reused", d: ids.current }, { uuid: "scan-free", d: ids.current }]);
    await withOrg(ex, A, (tx) => linkImageScansToDeployment(tx, APP_MORPH, ids.app!, [], ids.finished!));
  });

  it("finds the server of a deployment's scan, with its scan setting", async () => {
    expect(await withOrg(ex, A, (tx) => findDeploymentScanServer(tx, ids.current!, ids.app!))).toEqual({ serverId: ids.server, isImageScanEnabled: true });
    expect(await withOrg(ex, A, (tx) => findDeploymentScanServer(tx, ids.current!, ids.app! + 1))).toBeNull();
    expect(await withOrg(ex, B, (tx) => findDeploymentScanServer(tx, ids.current!, ids.app!))).toBeNull();
  });

  it("DP-229: knows the newest deployment that was not skipped, by pull request", async () => {
    const skipped = await deployment("dep-skipped", { status: "skipped" });
    expect(await withOrg(ex, A, (tx) => latestUnskippedDeploymentId(tx, ids.app!, 0))).toBe(String(ids.current));
    expect(await withOrg(ex, A, (tx) => latestUnskippedDeploymentId(tx, ids.app!, 7))).toBe(String(ids.preview));
    expect(await withOrg(ex, A, (tx) => latestUnskippedDeploymentId(tx, ids.app!, 9))).toBeNull();
    expect(await withOrg(ex, B, (tx) => latestUnskippedDeploymentId(tx, ids.app!, 0))).toBeNull();
    await admin("DELETE FROM deploy.application_deployment_queues WHERE id = $1", [skipped]);
  });

  it("DP-229: finds the blocked deployment's server when it is the application's, with its network on it", async () => {
    const target = (serverId: number | null, destinationId: string | null, appServer: number | null = ids.server!) =>
      withOrg(ex, A, (tx) => findDeployAnywayTarget(tx, ids.app!, appServer, serverId, destinationId));
    expect(await target(ids.server!, String(ids.destination))).toEqual({ server_id: String(ids.server), server_name: "server-a", destination_id: String(ids.destination) });
    expect(await target(ids.server!, "999999")).toEqual({ server_id: String(ids.server), server_name: "server-a", destination_id: null });
    expect(await target(ids.server!, "x")).toEqual({ server_id: String(ids.server), server_name: "server-a", destination_id: null });
    // Not the application's own server, and no additional destination there.
    expect(await target(ids.server!, String(ids.destination), ids.server! + 1)).toBeNull();
    await admin("INSERT INTO deploy.additional_destinations (application_id, server_id, standalone_docker_id, org_id) VALUES ($1, $2, $3, $4)", [ids.app, ids.server, ids.destination, A]);
    expect(await target(ids.server!, String(ids.destination), ids.server! + 1)).toMatchObject({ server_id: String(ids.server) });
    await admin("DELETE FROM deploy.additional_destinations WHERE application_id = $1", [ids.app]);
    expect(await target(null, null)).toBeNull();
    expect(await withOrg(ex, B, (tx) => findDeployAnywayTarget(tx, ids.app!, ids.server!, ids.server!, null))).toBeNull();
  });

  it("DP-229: a deployment queued with Deploy anyway stores who chose it and the blocked image's digest", async () => {
    const digest = "nginx@sha256:" + "a".repeat(64);
    const result = await withOrg(ex, A, (tx) =>
      enqueueDeployment(tx, {
        orgId: A, applicationId: ids.app!, applicationName: "app-a", serverId: ids.server!, serverName: "server-a", destinationId: ids.destination!,
        deploymentUuid: "dep-anyway", deploymentUrl: "/d/dep-anyway", commit: "HEAD", noQuestionsAsked: true, scanGateBypassedBy: 0, scanGatePinnedImage: digest,
      }),
    );
    expect(result.status).toBe("queued");
    const rows = await admin<{ id: string; by: string; result: unknown }>("SELECT id::text AS id, scan_gate_bypassed_by::text AS by, scan_gate_result AS result FROM deploy.application_deployment_queues WHERE deployment_uuid = 'dep-anyway'");
    expect(rows.map((r) => [r.by, r.result])).toEqual([["0", { repo_digest: digest }]]);
    const gate = await withOrg(ex, A, (tx) => findDeploymentGate(tx, rows[0]!.id));
    expect(gate?.scan_gate_bypassed_by).toBe("0");
  });
});
