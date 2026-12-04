// DP-181: an image scan run — ScanImage under the per-server lease, ScanResourceImagesJob and PrepareImageScannerJob as
// the server Workflow's "image-scan" and "image-scan-prepare" instances, over DP-113's image scan cases in Freeploy's
// database (PGlite with every deploy migration, row-level security on) and a fake SSH executor that answers each of
// ScannerCommands' batches with the markers and payloads Coolify's output contract names. What is stored (the scan and
// SBOM rows, the summary with its security status, the cache entries), what the Security pages show of it, and Scan now,
// Prepare scanner and Delete scanner data through the handlers.
import "@deploy-core-worker/router";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { withOrg } from "@saas/db/deploy";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { handleImageScanPages, type ImageScanPagesRunner } from "@deploy-core-worker/handlers/image-scan-pages";
import { handleServerImageScanning, type ImageScanSettingsRunner } from "@deploy-core-worker/handlers/image-scan-settings";
import { buildsImage, scanImageName } from "@deploy-core-worker/image-scan/scan-image";
import { lockRetryDelay, prepareStateKey, runPrepareScannerJob, runResourceScanJob, type ImageScanDeps, type ImageScanWorkflowParams } from "@deploy-core-worker/image-scan/scan-jobs";
import { afterScan, candidateCheckOnce, queueCandidateCheck } from "@deploy-core-worker/image-scan/candidate-jobs";
import { runImageRescanJob } from "@deploy-core-worker/image-scan/rescan-job";
import { hostScanRunningKey, runHostScanJob } from "@deploy-core-worker/image-scan/host-scan";
import { runImageScanDigest } from "@deploy-core-worker/image-scan/digest-job";
import type { NotificationInput } from "@deploy-core-worker/notifications/payloads";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";
import { CASES } from "./api-v1-goldens.js";
import { query, seedScans, seedVariables, type Dp113Case } from "./image-scan-seed.js";
import { productName } from "./product-name.js";

const ORG = ORG_UUID[1]!;
const POSTGRES = "b1paritypostgres00000001";
const NOW = new Date();
const HEX = "c".repeat(64);
const DIGEST = "sha256:" + "d".repeat(64);
const actor = { subjectId: "usr_1", subjectType: "user" };

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const caseOf = (name: string) => (CASES.cases as Dp113Case[]).find((c) => c.name === name)!;
async function seed(db: TransactionalSqlExecutor, name: string) {
  const c = caseOf(name);
  for (const table of ["image_scan_ignores", "image_scan_policies"]) await db.execute(`SELECT setval(pg_get_serial_sequence('deploy.${table}', 'id'), 1000)`);
  for (const sql of [...(c.setup ?? []), ...(c.setupFreeploy ?? [])]) await query(db, sql);
  await seedVariables(db, c.serviceVariables ?? []);
  await seedScans(db, c.imageScans ?? []);
}
const q = (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** The database's server, scanning on, reachable and with a key. */
async function scanServer(db: TransactionalSqlExecutor): Promise<{ id: string; uuid: string; dbId: number; morph: string }> {
  const d = (await q(db, "SELECT d.id::float8 AS id, s.id::text AS server_id, s.uuid FROM deploy.standalone_postgresqls d JOIN deploy.standalone_dockers sd ON sd.id = d.destination_id JOIN deploy.servers s ON s.id = sd.server_id WHERE d.uuid = $1", [POSTGRES]))[0]!;
  await q(db, "UPDATE deploy.server_settings SET is_image_scan_enabled = true, is_reachable = true, force_disabled = false WHERE server_id = $1", [d.server_id]);
  const key = (await q(db, "SELECT id::text AS id FROM deploy.private_keys ORDER BY id LIMIT 1"))[0]!;
  await q(db, "UPDATE deploy.servers SET private_key_id = $2 WHERE id = $1 AND private_key_id IS NULL", [d.server_id, key.id]);
  return { id: String(d.server_id), uuid: String(d.uuid), dbId: Number(d.id), morph: "App\\Models\\StandalonePostgresql" };
}

const M = "coolify-scan-exit";
const GRYPE = [
  JSON.stringify({ eol: null }),
  JSON.stringify({ id: "CVE-2026-0001", rel: [], sev: "Critical", pkg: "openssl", ver: "3.0.1", type: "deb", art: "a1", fix: "fixed", fixv: ["3.0.2"], kev: true, risk: 90, desc: "A flaw in OpenSSL lets attackers run code remotely. More.", rdesc: "", cvss: [{ source: "nvd@nist.gov", version: "3.1", score: 9.8 }], rcvss: [], ns: "debian:distro:debian:12", mt: "exact-direct-match" }),
  JSON.stringify({ id: "CVE-2026-0002", rel: [], sev: "Low", pkg: "zlib", ver: "1.2", type: "deb", art: "a2", fix: "not-fixed", fixv: [], kev: false, risk: 1, desc: "", rdesc: "", cvss: [], rcvss: [], ns: "debian:distro:debian:12", mt: "exact-direct-match" }),
].join("\n");
const SYFT = [JSON.stringify({ id: "p1", name: "openssl", version: "3.0.1", type: "deb", licenses: ["Apache-2.0"], purl: "pkg:deb/debian/openssl@3.0.1", layer: "" })].join("\n");

interface Answers {
  dbStatus?: string;
  inspect?: number;
  pull?: number;
  prepare?: string;
  /** DP-216: the `docker inspect` lines of the running containers, or a whole answer of the batch. */
  containers?: string;
}

/** A server that answers each batch by what it runs; `batches` records the step of each. */
function fakeServer(answers: Answers = {}) {
  const batches: string[] = [];
  const builtAt = new Date(NOW.getTime() - 86_400_000).toISOString();
  const fetch: ExecutorFetch = async (_path, init) => {
    const body = JSON.parse(init.body) as { commands: string[] };
    const script = body.commands.join("\n");
    let out: string;
    let kind: string;
    if (script.includes(`${M} db-status`)) {
      kind = "db-status";
      out = answers.dbStatus ?? `${M} db-status 0 60\ncoolify-scan-payload\n{"valid":true,"built":"${builtAt}","schemaVersion":"v6"}`;
    } else if (script.includes(`${M} db-update`)) [kind, out] = ["db-update", `${M} db-update 0`];
    // DP-217: the host package scan's batches.
    else if (script.includes("packages-size")) [kind, out] = ["packages-size", `${M} packages-size 0 2048`];
    else if (script.includes("dir:/in/host")) [kind, out] = ["host-sbom", `${M} copy 0\n${M} sbom 0`];
    else if (script.trim() === "uname -r") [kind, out] = ["uname", "6.1.0-13-amd64"];
    else if (script.includes("pull-syft")) [kind, out] = ["prepare", answers.prepare ?? `${M} pull-syft 0\n${M} pull-grype 0\n${M} pull-regctl 0\n${M} pull-init 0\n${M} db-volume 0`];
    else if (script.includes("scanner-images")) [kind, out] = ["scanner-images", `${M} scanner-images 0`];
    else if (script.includes("disk-db")) [kind, out] = ["disk-usage", `${M} disk-db 0 1000\n${M} disk-sboms 0 24`];
    else if (script.includes("docker image inspect --format '{{.Id}}'")) {
      kind = "inspect";
      const code = answers.inspect ?? 0;
      out = code === 0 ? `${M} inspect 0\ncoolify-scan-payload\nsha256:${HEX}|postgres@${DIGEST}|linux/amd64|1000` : `${M} inspect ${code}\ncoolify-scan-payload\n`;
      if (code !== 0 && answers.pull === 0) answers.inspect = 0;
    } else if (script.includes("docker pull") && script.includes("if ") && script.includes(" pull ")) [kind, out] = ["pull", `${M} pull ${answers.pull ?? 1}`];
    else if (script.includes("df -P -B1")) [kind, out] = ["disk-free", "107374182400 107374182400"];
    else if (script.includes("docker save")) [kind, out] = ["sbom", `${M} save 0\n${M} sbom 0`];
    else if (script.includes("syft.tmpl")) [kind, out] = ["packages", `${M} packages 0 ${SYFT.length}\ncoolify-scan-payload\n${SYFT}`];
    else if (script.includes("grype.tmpl")) [kind, out] = ["grype", `${M} grype 0 ${GRYPE.length}\ncoolify-scan-payload\n${GRYPE}`];
    else if (script.includes("-mmin +60")) [kind, out] = ["cleanup", ""];
    else if (script.includes(`${M} containers`)) [kind, out] = ["containers", answers.containers ?? `${M} containers 0\ncoolify-scan-payload`];
    else if (script.includes(`${M} sbom-delete`)) [kind, out] = ["sbom-delete", `${M} sbom-delete 0`];
    else if (script.includes("docker volume rm -f coolify-grype-db")) [kind, out] = ["delete", ""];
    else [kind, out] = ["other", ""];
    batches.push(kind);
    const lines = out === "" ? [] : out.split("\n");
    return new Response([...lines.map((line) => JSON.stringify({ t: "out", line })), JSON.stringify({ t: "exit", code: 0 })].join("\n") + "\n");
  };
  return { fetch, batches };
}

function job(db: TransactionalSqlExecutor, fetch: ExecutorFetch, onSleep?: (seconds: number) => Promise<void>) {
  const steps: string[] = [];
  const sleeps: number[] = [];
  const stepsApi = {
    do: async (name: string, fn: () => Promise<string>) => {
      steps.push(name);
      return fn();
    },
    sleep: async (_name: string, seconds: number) => {
      sleeps.push(seconds);
      await onSleep?.(seconds);
    },
  };
  let n = 0;
  const deps: ImageScanDeps = {
    db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
    executorFetch: () => fetch,
    secret: TEST_KEK,
    runId: () => `run${String((n += 1)).padStart(9, "0")}`,
    uuid: () => `w9scanrow${String((n += 1)).padStart(6, "0")}`,
  };
  return { steps, sleeps, stepsApi, deps };
}

const params = (over: Partial<Extract<ImageScanWorkflowParams, { kind: "image-scan" }>> = {}): Extract<ImageScanWorkflowParams, { kind: "image-scan" }> => ({
  kind: "image-scan",
  orgId: ORG,
  resourceType: "database",
  resourceUuid: POSTGRES,
  imageRefs: [],
  afterStart: false,
  pullWhenMissing: true,
  ...over,
});
const cache = async (db: TransactionalSqlExecutor) => Object.fromEntries((await q(db, "SELECT key, value FROM deploy.image_scan_cache WHERE expires_at > now() ORDER BY key")).map((r) => [r.key as string, r.value]));

describe("ScanImage and ScanResourceImagesJob", () => {
  it("scans a database's image: SBOM, Grype, the row with its findings and security status, the lease released", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      const fake = fakeServer();
      const j = job(db, fake.fetch);
      const result = await runResourceScanJob(j.stepsApi, j.deps, params());
      expect(result).toEqual({ scanned: 1, failed: 0 });
      expect(j.steps).toEqual(["targets", "scan 1 attempt 1", "clear queued marks"]);
      expect(fake.batches).toEqual(["db-status", "inspect", "disk-free", "sbom", "packages", "grype", "cleanup"]);
      const scan = (await q(db, "SELECT status, image_id, repo_digest, image_ref, error_code, builds_image, is_baseline, findings, summary, scanned_at IS NOT NULL AS scanned FROM deploy.image_scans WHERE resource_type = $1 AND resource_id = $2 AND image_id = $3", [server.morph, server.dbId, `sha256:${HEX}`]))[0]!;
      expect([scan.status, scan.repo_digest, scan.error_code, scan.builds_image, scan.scanned]).toEqual(["completed", DIGEST, null, false, true]);
      const findings = scan.findings as Array<Record<string, unknown>>;
      expect(findings.map((f) => [f.id, f.severity, f.fixedIn, f.title])).toEqual([
        ["CVE-2026-0001", "critical", "3.0.2", "A flaw in OpenSSL lets attackers run code remotely."],
        ["CVE-2026-0002", "low", null, "zlib 1.2: low vulnerability"],
      ]);
      const summary = scan.summary as Record<string, unknown>;
      expect([summary.ignored, summary.eol_distro, summary.truncated]).toEqual([0, null, false]);
      // SecurityStatus::store(): the critical, exploited finding of an OS package with a fix.
      const security = summary.security as Record<string, unknown>;
      expect([security.status, security.problem_count, security.exploited_count, security.any_exploited]).toEqual([expect.any(String), 1, 1, true]);
      const sbom = (await q(db, "SELECT platform, packages, packages_truncated FROM deploy.image_sboms WHERE server_id = $1 AND image_id = $2", [server.id, `sha256:${HEX}`]))[0]!;
      expect([sbom.platform, (sbom.packages as Array<{ name: string }>).map((p) => p.name), sbom.packages_truncated]).toEqual(["linux/amd64", ["openssl"], false]);
      // The lease, the progress and the last error are gone.
      expect(Object.keys(await cache(db)).filter((k) => k.startsWith("image-scan:"))).toEqual([]);

      // Scanned again: the stored SBOM is reused (Grype only) and the row updated in place.
      const again = fakeServer();
      await runResourceScanJob(job(db, again.fetch).stepsApi, job(db, again.fetch).deps, params());
      expect(again.batches).toEqual(["db-status", "inspect", "grype", "cleanup"]);
      expect((await q(db, "SELECT count(*)::int AS n, bool_and(is_baseline) AS baseline FROM deploy.image_scans WHERE resource_type = $1 AND resource_id = $2 AND image_id = $3", [server.morph, server.dbId, `sha256:${HEX}`]))[0]).toEqual({ n: 1, baseline: false });
    });
  });

  it("waits for a busy server lock, 60, 120 then 300 seconds, and scans once it is free", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      await q(db, "INSERT INTO deploy.image_scan_cache (org_id, key, value, expires_at) VALUES ($1, $2, '{\"owner\":\"other\"}', now() + interval '1 hour')", [ORG, `image-scan:${server.id}`]);
      const fake = fakeServer();
      let slept = 0;
      const j = job(db, fake.fetch, async () => {
        if ((slept += 1) === 3) await q(db, "DELETE FROM deploy.image_scan_cache WHERE key = $1", [`image-scan:${server.id}`]);
      });
      expect(await runResourceScanJob(j.stepsApi, j.deps, params())).toEqual({ scanned: 1, failed: 0 });
      expect(j.sleeps).toEqual([60, 120, 300]);
      expect([lockRetryDelay(1), lockRetryDelay(2), lockRetryDelay(3), lockRetryDelay(9)]).toEqual([60, 120, 300, 300]);
      expect(fake.batches.filter((b) => b === "grype")).toHaveLength(1);
    });
  });

  it("remembers why a scan failed, and pulls a missing image only for Scan now", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      const missing = fakeServer({ inspect: 1 });
      const j = job(db, missing.fetch);
      expect(await runResourceScanJob(j.stepsApi, j.deps, params({ pullWhenMissing: false }))).toEqual({ scanned: 1, failed: 1 });
      expect(missing.batches).toEqual(["db-status", "inspect", "cleanup"]);
      const error = (await cache(db))[`image-scan:last-error:${server.morph}:${server.dbId}`] as Record<string, unknown>;
      expect([error.code, (error.context as Record<string, unknown>).server]).toEqual(["image_missing", expect.any(String)]);
      expect((error.context as Record<string, unknown>).detail).toBe("step inspect exited with code 1");

      // Scan now pulls it, then scans; the error is forgotten.
      const pulled = fakeServer({ inspect: 1, pull: 0 });
      const k = job(db, pulled.fetch);
      expect(await runResourceScanJob(k.stepsApi, k.deps, params())).toEqual({ scanned: 1, failed: 0 });
      expect(pulled.batches.slice(0, 4)).toEqual(["db-status", "inspect", "pull", "inspect"]);
      expect((await cache(db))[`image-scan:last-error:${server.morph}:${server.dbId}`]).toBeUndefined();

      // An old database: Grype refuses it.
      const old = fakeServer({ dbStatus: `${M} db-status 0 60\ncoolify-scan-payload\n{"valid":true,"built":"2020-01-01T00:00:00Z"}` });
      const o = job(db, old.fetch);
      expect(await runResourceScanJob(o.stepsApi, o.deps, params())).toEqual({ scanned: 1, failed: 1 });
      expect(((await cache(db))[`image-scan:last-error:${server.morph}:${server.dbId}`] as Record<string, unknown>).code).toBe("db_too_old");
    });
  });

  it("decides which images Coolify builds", () => {
    const app = { uuid: "abc", buildPack: "dockerimage", dockerCompose: null, dockerComposeRaw: null, imageBuildsByTeam: null };
    expect([buildsImage(null, "nginx"), buildsImage(app, "nginx:1"), buildsImage(app, "acme/app:1"), buildsImage({ ...app, imageBuildsByTeam: false }, "acme/app"), buildsImage({ ...app, buildPack: "nixpacks" }, "x")]).toEqual([false, false, true, false, true]);
    const compose = { ...app, buildPack: "dockercompose" };
    expect([buildsImage(compose, "abc_web:latest"), buildsImage(compose, "acme/api:2", () => [{ image: "acme/api:1", build: "." }]), buildsImage(compose, "redis:7", () => [{ image: "redis:7", build: null }])]).toEqual([true, true, false]);
    expect([scanImageName("Ghcr.io/A/B:1@sha256:x"), scanImageName("localhost:5000/x")]).toEqual(["ghcr.io/a/b", "localhost:5000/x"]);
  });
});

describe("PrepareImageScannerJob", () => {
  it("pulls the scanner, updates the database and stores what the server page shows", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      const fake = fakeServer();
      const j = job(db, fake.fetch);
      await runPrepareScannerJob(j.stepsApi, j.deps, { kind: "image-scan-prepare", orgId: ORG, serverId: server.id });
      expect(fake.batches).toEqual(["prepare", "db-update", "db-status", "disk-usage"]);
      const c = await cache(db);
      expect([c[prepareStateKey(server.id)], c[`${prepareStateKey(server.id)}:disk-used`], c[`${prepareStateKey(server.id)}:failed-step`]]).toEqual(["ready", 1024, undefined]);
      expect(c[`${prepareStateKey(server.id)}:built-at`]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

      // A failed pull: failed, at the pulling step.
      const failing = fakeServer({ prepare: `${M} pull-syft 0\n${M} pull-grype 125\n${M} pull-regctl 0\n${M} pull-init 0\n${M} db-volume 0` });
      const k = job(db, failing.fetch);
      await runPrepareScannerJob(k.stepsApi, k.deps, { kind: "image-scan-prepare", orgId: ORG, serverId: server.id });
      const after = await cache(db);
      expect([after[prepareStateKey(server.id)], after[`${prepareStateKey(server.id)}:failed-step`]]).toEqual(["failed", "pulling"]);
    });
  });
});

// ── the handlers ────────────────────────────────────────────────────────────

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function fetcher(handler: (req: Request) => Promise<Response> | Response): Fetcher {
  return { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) } as unknown as Fetcher;
}

function handlers(db: TransactionalSqlExecutor, created: Array<{ id: string; params: ImageScanWorkflowParams }>) {
  const env: Env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(() => json({ data: { decision: "allow", allow: true } })),
    SSH_SESSION: {} as Env["SSH_SESSION"],
    SERVER_INSTALL_WORKFLOW: { create: async (o: { id: string; params: unknown }) => void created.push(o as { id: string; params: ImageScanWorkflowParams }) },
  } as Env;
  const runner: ImageScanPagesRunner & ImageScanSettingsRunner = (_env, orgId, fn) => withOrg(db, orgId, fn);
  const page = async (method = "GET", body?: unknown) => {
    const res = await handleImageScanPages(env, "req_1", actor, ORG, "database", [POSTGRES, "vulnerabilities"], new Request(`https://x/${POSTGRES}/vulnerabilities`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), { runner, now: () => NOW });
    return (await res.json()) as { data?: Record<string, unknown>; error?: { message: string } };
  };
  const serverPage = async (uuid: string, method = "GET", body?: unknown, deleteScannerData?: () => Promise<"deleted" | "busy" | "failed">) => {
    const res = await handleServerImageScanning(env, "req_1", actor, ORG, uuid, ["security", "vulnerabilities"], new Request(`https://x/servers/${uuid}/security/vulnerabilities`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), {
      runner,
      now: () => NOW,
      ...(deleteScannerData ? { deleteScannerData } : {}),
    });
    return { status: res.status, body: (await res.json()) as { data?: Record<string, unknown>; error?: { message: string } } };
  };
  return { page, serverPage };
}

describe("Scan now, Prepare scanner and Delete scanner data", () => {
  it("queues a scan once a minute and shows its progress and its last error", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      const created: Array<{ id: string; params: ImageScanWorkflowParams }> = [];
      const h = handlers(db, created);
      expect((await h.page("PATCH", { action: "scanNow" })).data!.toasts).toEqual([{ type: "success", message: "Scan started" }]);
      expect(created.map((c) => c.params)).toEqual([params()]);
      const shown = (await h.page()).data!.vulnerabilities as Record<string, unknown>;
      expect([(shown.progress as Record<string, unknown>).stage, (shown.checkpoints as Array<{ status: string }>).map((c) => c.status)]).toEqual(["queued", ["running", "pending", "pending", "pending"]]);
      expect((await h.page("PATCH", { action: "scanNow" })).data!.toasts).toEqual([{ type: "error", message: "A scan is already running." }]);
      await q(db, "DELETE FROM deploy.image_scan_cache WHERE key LIKE 'image-scan:progress:%'");
      expect((await h.page("PATCH", { action: "scanNow" })).data!.toasts).toEqual([{ type: "error", message: "A scan started less than a minute ago. Try again later." }]);
      expect(created).toHaveLength(1);

      await q(db, "INSERT INTO deploy.image_scan_cache (org_id, key, value, expires_at) VALUES ($1, $2, $3::jsonb, now() + interval '1 day')", [ORG, `image-scan:last-error:${server.morph}:${server.dbId}`, JSON.stringify({ code: "lock_busy", context: { server: "box", detail: "x" }, at: "2026-01-01T00:00:00+00:00" })]);
      expect(((await h.page()).data!.vulnerabilities as Record<string, unknown>).errorMessages).toEqual([{ message: "Another scan is still running on box.", detail: "x" }]);
    });
  });

  it("turns scanning on with the scanner's preparation, and deletes the scanner data under the lock", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      const created: Array<{ id: string; params: ImageScanWorkflowParams }> = [];
      const h = handlers(db, created);
      expect((await h.serverPage(server.uuid, "PATCH", { action: "prepareScanner" })).body.data!.toasts).toEqual(productName([{ type: "success", message: "Coolify is getting the scanner." }]));
      expect(created.map((c) => c.params)).toEqual([{ kind: "image-scan-prepare", orgId: ORG, serverId: server.id }]);
      expect(((await h.serverPage(server.uuid)).body.data!.scanning as Record<string, unknown>).prepareState).toBe("pulling");
      expect((await h.serverPage(server.uuid, "PATCH", { action: "deleteScannerData" }, async () => "busy")).body.data!.toasts).toEqual([{ type: "error", message: "A scan or a scanner update is running on this server. Try again when it is complete." }]);
      expect((await h.serverPage(server.uuid, "PATCH", { action: "deleteScannerData" }, async () => "deleted")).body.data!.toasts).toEqual([{ type: "success", message: "Scanner data deleted." }]);
      expect((await h.serverPage(server.uuid, "PATCH", { action: "disable" })).body.data!.toasts).toEqual([{ type: "success", message: "Image scanning turned off." }]);
      expect(((await h.serverPage(server.uuid)).body.data!.scanning as Record<string, unknown>).prepareState).toBeNull();
      expect((await h.serverPage(server.uuid, "PATCH", { action: "enable" })).body.data!.toasts).toEqual(productName([{ type: "success", message: "Image scanning turned on. Coolify is getting the scanner." }]));
      expect(created).toHaveLength(2);
    });
  });
});

describe("after a scan: the notifications and the version check (DP-215)", () => {
  it("records the baseline, queues the check, holds a new exploited problem, and alerts once the check has a result", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      const fake = fakeServer();
      const j = job(db, fake.fetch);
      const created: Array<{ id: string; params: ImageScanWorkflowParams }> = [];
      const sent: NotificationInput[] = [];
      j.deps.followUp = {
        workflow: { create: async (o) => void created.push(o) },
        notify: async (_org, input) => void sent.push(input),
        baseUrl: "https://stage.freeploy.io",
      };
      await runResourceScanJob(j.stepsApi, j.deps, params());
      expect(j.steps).toEqual(["targets", "scan 1 attempt 1", "after scan 1 attempt 1", "clear queued marks"]);
      const scanId = Number((await q(db, "SELECT id FROM deploy.image_scans WHERE resource_type = $1 AND resource_id = $2 AND image_id = $3", [server.morph, server.dbId, `sha256:${HEX}`]))[0]!.id);
      const state = async () => (await q(db, "SELECT notified_ids, is_baseline FROM deploy.image_scan_notification_states WHERE resource_type = $1 AND resource_id = $2", [server.morph, server.dbId]))[0];
      // The first scan of the owner is its baseline: recorded, nothing sent; its version check is queued once.
      expect(await state()).toEqual({ notified_ids: ["CVE-2026-0001"], is_baseline: true });
      expect(sent).toEqual([]);
      expect(created.map((c) => c.params)).toEqual([{ kind: "image-scan-candidates", orgId: ORG, scanId }]);
      expect(Object.keys(await cache(db))).toContain(`image-scan:version-check-queued:${scanId}`);
      await queueCandidateCheck(j.deps, ORG, scanId);
      expect(created).toHaveLength(1);

      // Past the baseline, a new exploited problem waits for its outstanding check (ImageScanAlertCheckJob).
      await q(db, "UPDATE deploy.image_scan_notification_states SET is_baseline = false, notified_ids = '[]'::jsonb");
      await afterScan(j.deps, ORG, scanId);
      expect(sent).toEqual([]);
      expect(created[1]!.params).toMatchObject({ kind: "image-scan-alert-check", orgId: ORG, scanId });

      // The check (ImageRescanJob::canRunOn(): a functional server): the registry does not answer, so it fails; the alert
      // that waited for it goes out.
      await q(db, "UPDATE deploy.server_settings SET is_usable = true WHERE server_id = $1", [server.id]);
      expect(await candidateCheckOnce(j.deps, { kind: "image-scan-candidates", orgId: ORG, scanId }, true)).toBe("done");
      const candidates = (await q(db, "SELECT candidates FROM deploy.image_scans WHERE id = $1", [scanId]))[0]!.candidates as Record<string, unknown>;
      expect([candidates.status, candidates.error, candidates.entries]).toEqual(["failed", "registry", []]);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ class: "ExploitedProblemFound", input: { count: 1, exploited: true, action: null, checkIncomplete: true } });
      expect((sent[0] as { input: { url: string } }).input.url).toMatch(new RegExp(`^https://stage\\.freeploy\\.io/project/[^/]+/environment/[^/]+/database/${POSTGRES}/vulnerabilities$`));
      expect(await state()).toEqual({ notified_ids: ["CVE-2026-0001"], is_baseline: false });
      expect(Object.keys(await cache(db))).not.toContain(`image-scan:version-check-queued:${scanId}`);
      // Told once: the alert check that wakes later sends nothing more.
      await afterScan(j.deps, ORG, scanId, { candidateCheck: true });
      expect(sent).toHaveLength(1);
    });
  });
});

describe("ImageRescanJob (DP-216)", () => {
  const rescan = (serverId: string) => ({ kind: "image-rescan" as const, orgId: ORG, serverId });
  const functional = (db: TransactionalSqlExecutor, serverId: string) => q(db, "UPDATE deploy.server_settings SET is_usable = true WHERE server_id = $1", [serverId]);
  const line = JSON.stringify({ id: `sha256:${HEX}`, ref: "postgres:16", labels: { "coolify.databaseUuid": POSTGRES } });

  it("rescans the running images by owner, counts the day, keeps the latest scans and deletes unused SBOMs", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      await functional(db, server.id);
      // Six older scans of other images of the database, and an SBOM no scan has used for 31 days.
      for (let i = 1; i <= 6; i++) {
        await q(db, "INSERT INTO deploy.image_scans (uuid, server_id, image_id, resource_id, resource_type, image_ref, status, org_id, scanned_at) VALUES ($1, $2, $3, $4, $5, 'postgres:old', 'completed', $6, timezone('UTC', now()) - make_interval(days => $7::int))", [`w9old${i}`, server.id, `sha256:${String(i).repeat(64)}`, server.dbId, server.morph, ORG, i]);
      }
      await q(db, "INSERT INTO deploy.image_sboms (server_id, image_id, platform, packages, last_used_at, org_id) VALUES ($1, $2, 'linux/amd64', '[]', timezone('UTC', now()) - interval '31 days', $3)", [server.id, `sha256:${"9".repeat(64)}`, ORG]);
      const fake = fakeServer({ containers: `${M} containers 0\ncoolify-scan-payload\n${line}\n${line}` });
      const j = job(db, fake.fetch);
      const summary = await runImageRescanJob(j.stepsApi, j.deps, rescan(server.id));
      expect(summary).toEqual({ ran: true, scanned: 1, completed: 1, errors: 0, listed: true });
      const scan = (await q(db, "SELECT id::int AS id, status, image_ref FROM deploy.image_scans WHERE resource_type = $1 AND resource_id = $2 AND image_id = $3", [server.morph, server.dbId, `sha256:${HEX}`]))[0]!;
      expect([scan.status, scan.image_ref]).toEqual(["completed", "postgres:16"]);
      expect(j.steps).toEqual(["can run", "database attempt 1", "containers attempt 1", "rescan 1 attempt 1", `after rescan 1 scan ${scan.id} attempt 1`, "result", "ended ignores", "clean up"]);
      expect(fake.batches).toEqual(["db-update", "db-status", "scanner-images", "disk-usage", "containers", "db-status", "inspect", "disk-free", "sbom", "packages", "grype", "cleanup", "other", "sbom-delete"]);
      // ("other": the version check's registry call, run here — the fake answers nothing, so it stores no candidate.)
      // Retention: the running image and the latest five others stay; the oldest goes. The unused SBOM is deleted.
      const left = (await q(db, "SELECT uuid FROM deploy.image_scans WHERE resource_type = $1 AND resource_id = $2 AND uuid LIKE 'w9old%' ORDER BY uuid", [server.morph, server.dbId])).map((r) => r.uuid);
      expect(left).toEqual(["w9old1", "w9old2", "w9old3", "w9old4"]);
      expect(await q(db, "SELECT id FROM deploy.image_sboms WHERE image_id = $1", [`sha256:${"9".repeat(64)}`])).toEqual([]);
      expect(Object.keys(await cache(db)).filter((k) => k.startsWith("image-rescan:") || k === `image-scan:${server.id}`)).toEqual([]);

      // A list that cannot be read counts a failed day; nothing is scanned or cleaned up.
      const failed = fakeServer({ containers: `${M} containers 1` });
      const k = job(db, failed.fetch);
      expect(await runImageRescanJob(k.stepsApi, k.deps, rescan(server.id))).toEqual({ ran: true, scanned: 0, completed: 0, errors: 0, listed: false });
      expect(k.steps).toEqual(["can run", "database attempt 1", "containers attempt 1", "result"]);
      expect((await cache(db))[`image-rescan:failures:${server.id}`]).toEqual({ days: 1, last: new Date().toISOString().slice(0, 10), notified: false });

      // Scanning off: nothing runs.
      await q(db, "UPDATE deploy.server_settings SET is_image_scan_enabled = false WHERE server_id = $1", [server.id]);
      const off = job(db, fakeServer().fetch);
      expect((await runImageRescanJob(off.stepsApi, off.deps, rescan(server.id))).ran).toBe(false);
    });
  });

  it("waits for a busy lock before the database update, and goes on where it stopped", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      await functional(db, server.id);
      await q(db, "INSERT INTO deploy.image_scan_cache (org_id, key, value, expires_at) VALUES ($1, $2, '{\"owner\":\"other\"}', now() + interval '1 hour')", [ORG, `image-scan:${server.id}`]);
      const fake = fakeServer({ containers: `${M} containers 0\ncoolify-scan-payload\n${line}` });
      const j = job(db, fake.fetch, async () => void (await q(db, "DELETE FROM deploy.image_scan_cache WHERE key = $1", [`image-scan:${server.id}`])));
      expect((await runImageRescanJob(j.stepsApi, j.deps, rescan(server.id))).completed).toBe(1);
      expect(j.sleeps).toEqual([60]);
      expect(j.steps.slice(0, 4)).toEqual(["can run", "database attempt 1", "database attempt 2", "containers attempt 2"]);
    });
  });
});

describe("ScanHostPackagesJob (DP-217)", () => {
  const hostScan = (serverId: string) => ({ kind: "host-scan" as const, orgId: ORG, serverId });

  it("scans the host's packages under the lease, stores the relevant findings and forgets the running mark", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      await q(db, "UPDATE deploy.server_settings SET is_usable = true WHERE server_id = $1", [server.id]);
      await q(db, "INSERT INTO deploy.image_scan_cache (org_id, key, value, expires_at) VALUES ($1, $2, '\"token\"', now() + interval '1 hour')", [ORG, hostScanRunningKey(server.id)]);
      const fake = fakeServer();
      const j = job(db, fake.fetch);
      await runHostScanJob(j.stepsApi, j.deps, hostScan(server.id));
      expect(j.steps).toEqual(["request", "scan attempt 1", "running mark"]);
      expect(fake.batches).toEqual(["db-status", "packages-size", "disk-free", "host-sbom", "grype", "uname", "cleanup"]);
      const row = (await q(db, "SELECT error_code, summary, findings, findings_truncated, scanned_at IS NOT NULL AS scanned FROM deploy.server_host_scans WHERE server_id = $1", [server.id]))[0]!;
      expect([row.error_code, row.findings_truncated, row.scanned]).toEqual([null, false, true]);
      expect((row.findings as Array<{ id: string }>).map((f) => f.id)).toEqual(["CVE-2026-0001"]);
      expect(row.summary).toMatchObject({ critical: 1, fixable: 1, exploited: 1, total: 2, running_kernel: "6.1.0-13-amd64" });
      expect((await cache(db))[hostScanRunningKey(server.id)]).toBeUndefined();
    });
  });

  it("waits five times for a busy lease, then records lock_busy and keeps the last result", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      await q(db, "UPDATE deploy.server_settings SET is_usable = true WHERE server_id = $1", [server.id]);
      await q(db, "INSERT INTO deploy.server_host_scans (server_id, summary, findings, org_id) VALUES ($1, '{\"critical\":1}', '[]', $2)", [server.id, ORG]);
      await q(db, "INSERT INTO deploy.image_scan_cache (org_id, key, value, expires_at) VALUES ($1, $2, '{\"owner\":\"other\"}', now() + interval '1 hour')", [ORG, `image-scan:${server.id}`]);
      const j = job(db, fakeServer().fetch);
      await runHostScanJob(j.stepsApi, j.deps, hostScan(server.id));
      expect(j.sleeps).toEqual([300, 300, 300, 300, 300]);
      expect((await q(db, "SELECT error_code, summary FROM deploy.server_host_scans WHERE server_id = $1", [server.id]))[0]).toEqual({ error_code: "lock_busy", summary: { critical: 1 } });
    });
  });
});

describe("ImageScanDigestJob (DP-218)", () => {
  it("ends the baseline without a digest, then names a failing server once and records what it covered", async () => {
    await fixture.inCase(async (db) => {
      await seed(db, "vulnerabilities: application");
      const server = await scanServer(db);
      const j = job(db, fakeServer().fetch);
      const sent: NotificationInput[] = [];
      j.deps.followUp = { workflow: { create: async () => undefined }, notify: async (_org, input) => void sent.push(input), baseUrl: "https://stage.freeploy.io" };
      await runResourceScanJob(j.stepsApi, j.deps, params());
      const state = async () => (await q(db, "SELECT is_baseline, digest_ids, check_reported FROM deploy.image_scan_notification_states WHERE resource_type = $1 AND resource_id = $2", [server.morph, server.dbId]))[0];
      expect((await state())!.is_baseline).toBe(true);
      await q(db, "UPDATE deploy.image_scans SET created_at = timezone('UTC', now()) - interval '2 days' WHERE resource_type = $1 AND resource_id = $2", [server.morph, server.dbId]);
      expect(await runImageScanDigest(j.deps, ORG)).toMatchObject({ sent: false });
      expect((await state())!.is_baseline).toBe(false);
      expect(sent).toEqual([]);

      // Two failed rescan days: the digest names the server once.
      await q(db, "INSERT INTO deploy.image_scan_cache (org_id, key, value, expires_at) VALUES ($1, $2, '{\"days\":2,\"last\":\"2026-11-20\",\"notified\":false}', now() + interval '1 day')", [ORG, `image-rescan:failures:${server.id}`]);
      expect(await runImageScanDigest(j.deps, ORG)).toMatchObject({ sent: true });
      expect(sent).toHaveLength(1);
      const digest = sent[0]!;
      expect(digest.class).toBe("VulnerabilityDigest");
      expect(digest.class === "VulnerabilityDigest" ? digest.input.digest.servers.map((s) => s.url) : null).toEqual([`https://stage.freeploy.io/server/${server.uuid}`]);
      expect(((await cache(db))[`image-rescan:failures:${server.id}`] as Record<string, unknown>).notified).toBe(true);
      expect(await runImageScanDigest(j.deps, ORG)).toMatchObject({ sent: false });
      expect(sent).toHaveLength(1);
    });
  });
});
