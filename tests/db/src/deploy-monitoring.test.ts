// DP-142: the rows of the scheduled status check against a real Postgres with the deploy schema at head: the servers
// the cron lists as the platform operator (only what the dispatch needs), a server's resources through its destinations
// and its services, their status changes, the reachability columns, markResourcesAsExited, and the notification
// throttles — each confined to the org by row-level security.
import type { PGlite } from "@electric-sql/pglite";
import {
  withOrg,
  asPlatformAdmin,
  insertPrivateKey,
  insertServer,
  insertProject,
  insertDatabase,
  insertParsedService,
  listServerDestinations,
  listServersToCheck,
  findMonitoredServer,
  listServerMonitoredResources,
  updateMonitoredResource,
  incrementServerUnreachableCount,
  setServerReachability,
  markServerResourcesExited,
  claimNotificationThrottle,
  releaseNotificationThrottle,
  notificationThrottleSent,
} from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { deployDatabase, executor } from "./deploy-schema.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

let db: PGlite;
let ex: TransactionalSqlExecutor;
const servers: Record<string, string> = {};

async function fixture(org: string, tag: string): Promise<void> {
  await withOrg(ex, org, async (tx) => {
    const key = await insertPrivateKey(tx, { orgId: org, uuid: `key${tag}`, name: "key", description: null, privateKey: "fp1:fake", fingerprint: null });
    const server = await insertServer(tx, {
      orgId: org, uuid: `srv${tag}`, name: `server-${tag}`, description: null, ip: "203.0.113.10", user: "root", port: 22, privateKeyId: key.id,
      proxy: { type: "TRAEFIK" }, serverRole: "both", imageScanEnabled: false, defaultDestinationUuid: `dst${tag}`,
    });
    servers[tag] = String(server.id);
    await tx.execute("UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = $1", [server.id]);
    const destination = (await listServerDestinations(tx, server.id))[0]!;
    const { environment } = await insertProject(tx, { orgId: org, uuid: `prj${tag}`, name: `project-${tag}`, description: null, productionEnvironmentUuid: `env${tag}` });
    await insertDatabase(tx, "postgresql", { orgId: org, uuid: `pg${tag}`, name: `pg-${tag}`, environmentId: environment.id, destinationId: destination.id, destinationType: "standalone", values: { postgres_password: "fp1:fake" }, volumes: [] });
    await insertParsedService(tx, {
      orgId: org, uuid: `svc${tag}`, name: `svc-${tag}`, environmentId: environment.id, serverId: server.id, destinationId: destination.id, destinationType: "standalone",
      dockerComposeRaw: "services:\n  web:\n    image: nginx\n", dockerCompose: "services:\n  web:\n    image: nginx\n", connectToDockerNetwork: false, serviceType: null,
      composeParsingVersion: "5", isContainerLabelEscapeEnabled: true, includeCoolifyDefaultVariables: true,
      applications: [{ localId: 1, uuid: `web${tag}`, name: "web", humanName: null, ports: "", image: "nginx", excludeFromStatus: false, isLogDrainEnabled: false, isGzipEnabled: true, isStripprefixEnabled: true, isMigrated: false, isRemovedFromCompose: false, fqdn: null, noindexDomains: null, redirect: "both", isForceHttpsEnabled: true, isPermanentRedirectEnabled: false, domainPortOverrides: null, traefikCertificateResolver: null }],
      databases: [],
      variables: [],
      persistentVolumes: [],
      fileVolumes: [],
    } as never);
  });
}

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
  await fixture(A, "a");
  await fixture(B, "b");
}, 120_000);
afterAll(async () => db?.close());

describe("the cron's servers", () => {
  it("lists every org's reachable server as the platform operator, with only what the dispatch needs", async () => {
    const listed = await asPlatformAdmin(ex, (tx) => listServersToCheck(tx));
    expect(listed).toEqual([
      { id: servers.a, uuid: "srva", org_id: A, unreachable_count: 0 },
      { id: servers.b, uuid: "srvb", org_id: B, unreachable_count: 0 },
    ]);
    // In an org, only its own.
    expect((await withOrg(ex, A, (tx) => listServersToCheck(tx))).map((s) => s.uuid)).toEqual(["srva"]);
  });

  it("leaves out a force-disabled server, and a server that never was reachable", async () => {
    await withOrg(ex, B, (tx) => tx.execute("UPDATE deploy.server_settings SET force_disabled = true"));
    expect((await asPlatformAdmin(ex, (tx) => listServersToCheck(tx))).map((s) => s.uuid)).toEqual(["srva"]);
    await withOrg(ex, B, (tx) => tx.execute("UPDATE deploy.server_settings SET force_disabled = false, is_reachable = false"));
    expect((await asPlatformAdmin(ex, (tx) => listServersToCheck(tx))).map((s) => s.uuid)).toEqual(["srva"]);
    // Counting failed checks, it is checked again.
    await withOrg(ex, B, (tx) => tx.execute("UPDATE deploy.servers SET unreachable_count = 3"));
    expect((await asPlatformAdmin(ex, (tx) => listServersToCheck(tx))).map((s) => [s.uuid, s.unreachable_count])).toEqual([["srva", 0], ["srvb", 3]]);
    await withOrg(ex, B, (tx) => tx.execute("UPDATE deploy.servers SET unreachable_count = 0"));
    await withOrg(ex, B, (tx) => tx.execute("UPDATE deploy.server_settings SET is_reachable = true"));
  });
});

describe("a server's check", () => {
  it("reads the server's databases and service parts, and writes a status change with the restart count", async () => {
    await withOrg(ex, A, async (tx) => {
      const resources = await listServerMonitoredResources(tx, servers.a!);
      expect(resources.map((r) => [r.kind, r.table, r.morph_class, r.uuid, r.service_uuid, r.environment_uuid, r.project_name])).toEqual([
        ["database", "standalone_postgresqls", "App\\Models\\StandalonePostgresql", "pga", null, "enva", "project-a"],
        ["service_application", "service_applications", "App\\Models\\ServiceApplication", "weba", "svca", "enva", "project-a"],
      ]);
      const [pg, web] = resources;
      expect(await updateMonitoredResource(tx, "database", pg!.table, pg!.id, { status: "running:healthy", restart_count: 2, last_restart_at: "now" })).toBe(true);
      expect(await updateMonitoredResource(tx, "service_application", web!.table, web!.id, { status: "exited", restart_count: 0, last_restart_at: null, last_restart_type: null, restart_limit_reached: false })).toBe(true);
      expect(await updateMonitoredResource(tx, "service_application", web!.table, web!.id, { seen: true })).toBe(true);
      const after = await listServerMonitoredResources(tx, servers.a!);
      expect(after.map((r) => [r.status, r.restart_count, r.last_restart_at !== null])).toEqual([
        ["running:healthy", 2, true],
        ["exited", 0, false],
      ]);
      await markServerResourcesExited(tx, servers.a!);
      expect((await listServerMonitoredResources(tx, servers.a!)).map((r) => r.status)).toEqual(["exited", "exited"]);
      await expect(updateMonitoredResource(tx, "database", "servers", pg!.id, { status: "x" })).rejects.toThrow("Not a monitored table");
    });
  });

  it("counts failed checks, then resets them when the server answers", async () => {
    await withOrg(ex, A, async (tx) => {
      expect(await incrementServerUnreachableCount(tx, servers.a!)).toBe(1);
      expect(await incrementServerUnreachableCount(tx, servers.a!)).toBe(2);
      await setServerReachability(tx, servers.a!, false, false);
      expect(await findMonitoredServer(tx, servers.a!)).toMatchObject({ uuid: "srva", unreachable_count: 2, is_reachable: false, is_usable: false });
      await setServerReachability(tx, servers.a!, true, true);
      expect(await findMonitoredServer(tx, servers.a!)).toMatchObject({ unreachable_count: 0, is_reachable: true, is_usable: true });
    });
  });

  it("another org reads and writes nothing of the server", async () => {
    await withOrg(ex, B, async (tx) => {
      expect(await findMonitoredServer(tx, servers.a!)).toBeNull();
      expect(await listServerMonitoredResources(tx, servers.a!)).toEqual([]);
      expect(await incrementServerUnreachableCount(tx, servers.a!)).toBe(0);
    });
  });
});

describe("notification throttles", () => {
  const server = () => ({ type: "App\\Models\\Server", id: servers.a! });
  const UNREACHABLE = "App\\Notifications\\Server\\Unreachable";

  it("claims once until released; with an interval, again once it has passed", async () => {
    await withOrg(ex, A, async (tx) => {
      expect(await claimNotificationThrottle(tx, A, server(), UNREACHABLE)).toBe(true);
      expect(await claimNotificationThrottle(tx, A, server(), UNREACHABLE)).toBe(false);
      expect(await notificationThrottleSent(tx, server(), UNREACHABLE)).toBe(true);
      expect(await claimNotificationThrottle(tx, A, server(), UNREACHABLE, 15)).toBe(false);
      await tx.execute("UPDATE deploy.notification_throttles SET sent_at = now() - interval '20 minutes'");
      expect(await claimNotificationThrottle(tx, A, server(), UNREACHABLE, 15)).toBe(true);
      expect(await claimNotificationThrottle(tx, A, server(), UNREACHABLE, 15)).toBe(false);
    });
    // Another org neither sees nor releases it.
    expect(await withOrg(ex, B, (tx) => notificationThrottleSent(tx, server(), UNREACHABLE))).toBe(false);
    expect(await withOrg(ex, B, (tx) => releaseNotificationThrottle(tx, server(), UNREACHABLE))).toBe(false);
    expect(await withOrg(ex, A, (tx) => releaseNotificationThrottle(tx, server(), UNREACHABLE))).toBe(true);
    expect(await withOrg(ex, A, (tx) => notificationThrottleSent(tx, server(), UNREACHABLE))).toBe(false);
  });
});
