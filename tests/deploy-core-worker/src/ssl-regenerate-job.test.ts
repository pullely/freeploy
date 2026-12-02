// DP-168: RegenerateSslCertJob over the API fixture's database (PGlite) and a fake SSH executor — the server's
// certificates signed again with its CA, their rows and file mounts replaced and the files written; the expiry window;
// a server without a CA skipped; nothing secret in a step's answer.
import { withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { loadDatabaseOperationContext, sqlDatabaseOperationStore, type OrgRun } from "@deploy-core-worker/databases/start-sql";
import { generateSslCertificate, CA_COMMON_NAME, CA_VALIDITY_DAYS } from "@deploy-core-worker/ssl/ssl-helper";
import { runRegenerateSslCertJob, runRegenerateSslCertCron, dispatchRegenerateSslCertJob, REGENERATE_SSL_CERT_SCHEDULE } from "@deploy-core-worker/ssl/regenerate-job";
import type { Env } from "@deploy-core-worker/env";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const DB = "b1paritypostgres00000001";
const NOW = new Date("2026-11-20T10:11:12Z");

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

function fakeServer() {
  const scripts: string[] = [];
  const fetch: ExecutorFetch = async (_path, init) => {
    const script = (JSON.parse(init.body) as { commands: string[] }).commands.join("\n");
    scripts.push(script);
    // The path check before a file is written answers OK; the file's state check, that it is missing.
    const line = script.includes("echo OK ;;") ? "OK" : script.includes("sh -c 'i=0") ? "1:missing" : null;
    const out = line ? JSON.stringify({ t: "out", line }) + "\n" : "";
    return new Response(out + JSON.stringify({ t: "exit", code: 0 }) + "\n");
  };
  return { fetch, scripts };
}

/** The database's CA (when `ca`) and a certificate expiring at `validUntil`, made as a start with SSL makes them. */
async function seed(db: TransactionalSqlExecutor, options: { ca: boolean; validUntil: Date }) {
  const run: OrgRun = (work) => withOrg(db, ORG, work);
  const loaded = (await run((tx) => loadDatabaseOperationContext(tx, ORG, TEST_KEK, DB)))!;
  const store = sqlDatabaseOperationStore(run, ORG, TEST_KEK, loaded.target);
  const ca = await generateSslCertificate({ commonName: CA_COMMON_NAME, isCaCertificate: true, validityDays: CA_VALIDITY_DAYS, now: NOW });
  await store.replaceCaCertificate(ca);
  const days = Math.round((options.validUntil.getTime() - NOW.getTime()) / 86_400_000);
  const cert = await generateSslCertificate({ commonName: DB, subjectAlternativeNames: [], caCert: ca.sslCertificate, caKey: ca.sslPrivateKey, validityDays: days, now: NOW });
  const mountPath = "/etc/postgresql/certs";
  await store.replaceCertificate(cert, { configurationDir: `/data/coolify/databases/${DB}`, mountPath }, [`${mountPath}/server.crt`, `${mountPath}/server.key`, `${mountPath}/server.pem`], [
    { fs_path: `/data/coolify/databases/${DB}/ssl/server.crt`, mount_path: `${mountPath}/server.crt`, content: cert.sslCertificate, chmod: "644" },
    { fs_path: `/data/coolify/databases/${DB}/ssl/server.key`, mount_path: `${mountPath}/server.key`, content: cert.sslPrivateKey, chmod: "600" },
  ]);
  if (!options.ca) await withOrg(db, ORG, (tx) => tx.execute("DELETE FROM deploy.ssl_certificates WHERE is_ca_certificate = true AND server_id = $1", [loaded.target.serverId]));
  return { serverId: String(loaded.target.serverId) };
}

const certificates = (db: TransactionalSqlExecutor) =>
  withOrg(db, ORG, async (tx) => (await tx.execute<{ id: string; ssl_certificate: string; valid_until: Date | string; common_name: string; mount_path: string | null }>("SELECT id::text, ssl_certificate, valid_until, common_name, mount_path FROM deploy.ssl_certificates WHERE is_ca_certificate = false ORDER BY id")).rows);

function run(db: TransactionalSqlExecutor, fetch: ExecutorFetch, params: { orgId: string | null; serverId: string | null; force: boolean }) {
  const answers: string[] = [];
  const steps = { do: async <T>(name: string, fn: () => Promise<T>) => { const v = await fn(); answers.push(`${name}: ${JSON.stringify(v)}`); return v; } };
  const deps = { db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> }, executorFetch: () => fetch, secret: TEST_KEK, now: () => NOW };
  return { answers, done: runRegenerateSslCertJob(steps, deps, { kind: "ssl-regenerate", ...params }) };
}

describe("RegenerateSslCertJob", () => {
  it("for one server with force: the certificate signed again, its rows and files replaced, the files written", async () => {
    await fixture.inCase(async (db) => {
      const { serverId } = await seed(db, { ca: true, validUntil: new Date(NOW.getTime() + 300 * 86_400_000) });
      const before = await certificates(db);
      const server = fakeServer();
      const { answers, done } = run(db, server.fetch, { orgId: ORG, serverId, force: true });
      expect(await done).toEqual({ regenerated: 1, failed: 0, skipped: 0 });
      const after = await certificates(db);
      expect(after).toHaveLength(1);
      expect(after[0]!.ssl_certificate).not.toBe(before[0]!.ssl_certificate);
      expect([after[0]!.common_name, after[0]!.mount_path]).toEqual([DB, "/etc/postgresql/certs"]);
      // SslHelper's 365 days from now.
      expect(new Date(String(after[0]!.valid_until) + (String(after[0]!.valid_until).endsWith("Z") ? "" : "Z")).getTime()).toBeGreaterThan(NOW.getTime() + 360 * 86_400_000);
      // ServerStorageSaveJob: each new file written to the server.
      expect(server.scripts.filter((s) => s.includes("| base64 -d | tee '")).map((s) => /tee '([^']+)'/.exec(s)![1])).toEqual([`/data/coolify/databases/${DB}/ssl/server.crt`, `/data/coolify/databases/${DB}/ssl/server.key`]);
      // No step answers a key or a certificate.
      expect(answers.join("\n")).not.toMatch(/BEGIN|PRIVATE KEY/);
    });
  });

  it("without force only certificates valid for at most 14 more days; a server without a CA is skipped", async () => {
    await fixture.inCase(async (db) => {
      const { serverId } = await seed(db, { ca: true, validUntil: new Date(NOW.getTime() + 30 * 86_400_000) });
      expect(await run(db, fakeServer().fetch, { orgId: null, serverId: null, force: false }).done).toEqual({ regenerated: 0, failed: 0, skipped: 0 });
      await withOrg(db, ORG, (tx) => tx.execute("UPDATE deploy.ssl_certificates SET valid_until = $1::timestamp WHERE is_ca_certificate = false", ["2026-11-30 00:00:00"]));
      expect(await run(db, fakeServer().fetch, { orgId: null, serverId: null, force: false }).done).toEqual({ regenerated: 1, failed: 0, skipped: 0 });
      await withOrg(db, ORG, (tx) => tx.execute("DELETE FROM deploy.ssl_certificates WHERE is_ca_certificate = true AND server_id = $1", [serverId]));
      const logged: string[] = [];
      const original = console.error;
      console.error = (line: string) => void logged.push(line);
      try {
        expect(await run(db, fakeServer().fetch, { orgId: ORG, serverId, force: true }).done).toEqual({ regenerated: 0, failed: 0, skipped: 1 });
      } finally {
        console.error = original;
      }
      expect(logged).toEqual([`No CA certificate found for server_id: ${serverId}`]);
    });
  });

  it("dispatch and the twice-daily schedule start instances of the server's Workflow", async () => {
    const created: Array<{ id: string; params: unknown }> = [];
    const env = { SSH_SESSION: {}, PLATFORM_DB: {}, SERVER_INSTALL_WORKFLOW: { create: async (o: { id: string; params: unknown }) => { if (created.some((c) => c.id === o.id)) throw new Error("exists"); created.push(o); } } } as unknown as Env;
    expect(await dispatchRegenerateSslCertJob(env, ORG, 7, NOW)).toBe(true);
    expect(created[0]!.params).toEqual({ kind: "ssl-regenerate", orgId: ORG, serverId: "7", force: true });
    expect(await dispatchRegenerateSslCertJob({} as Env, ORG, 7, NOW)).toBe(false);
    expect(REGENERATE_SSL_CERT_SCHEDULE).toBe("0 0,12 * * *");
    expect(await runRegenerateSslCertCron(env, new Date("2026-11-20T10:11:12Z"))).toBeNull();
    expect(await runRegenerateSslCertCron(env, new Date("2026-11-20T12:02:00Z"))).toEqual({ dispatched: true });
    expect(await runRegenerateSslCertCron(env, new Date("2026-11-20T12:04:00Z"))).toEqual({ dispatched: false });
    expect(created[1]!.params).toEqual({ kind: "ssl-regenerate", orgId: null, serverId: null, force: false });
  });
});
