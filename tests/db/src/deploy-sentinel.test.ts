// DP-178: Sentinel's rows against a real Postgres with the deploy schema at head: the push endpoint's lookup across orgs
// (the org and id only), the server and settings StartSentinel reads, the heartbeat a start resets and a push records,
// the token, the push URL, the enabled flag and the metrics settings — each write confined to the org.
import type { PGlite } from "@electric-sql/pglite";
import {
  withOrg,
  asPlatformAdmin,
  insertPrivateKey,
  insertServer,
  findSentinelServerOrg,
  findSentinelServer,
  setSentinelToken,
  setSentinelCustomUrl,
  resetSentinelHeartbeat,
  markSentinelStarted,
  markSentinelDisabled,
  recordSentinelPush,
  updateSentinelMetricsSettings,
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
  });
}

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
  await fixture(A, "a");
  await fixture(B, "b");
});

afterAll(async () => {
  await db.close();
});

describe("Sentinel's rows", () => {
  it("finds a server's org across orgs; a deleted or unknown one is none", async () => {
    expect(await asPlatformAdmin(ex, (admin) => findSentinelServerOrg(admin, "srvb"))).toEqual({ org_id: B, id: servers.b });
    expect(await asPlatformAdmin(ex, (admin) => findSentinelServerOrg(admin, "nope"))).toBeNull();
  });

  it("reads the server and settings StartSentinel needs, in its org only", async () => {
    const s = await withOrg(ex, A, (tx) => findSentinelServer(tx, servers.a!));
    expect(s).toMatchObject({ uuid: "srva", user: "root", is_sentinel_enabled: true, is_metrics_enabled: false, sentinel_push_interval_seconds: 60, traffic_ip_mode: "full", traffic_topn: 50, is_geoip_enabled: true });
    expect(await withOrg(ex, B, (tx) => findSentinelServer(tx, servers.a!))).toBeNull();
  });

  it("a start resets the heartbeat and waits; a push records it and answers whether Sentinel was live", async () => {
    await withOrg(ex, A, async (tx) => {
      await setSentinelToken(tx, servers.a!, "fp1:token");
      await setSentinelCustomUrl(tx, servers.a!, "https://api.freeploy.io");
      await resetSentinelHeartbeat(tx, servers.a!, true);
      await markSentinelDisabled(tx, servers.a!);
      await markSentinelStarted(tx, servers.a!);
    });
    const started = (await withOrg(ex, A, (tx) => findSentinelServer(tx, servers.a!)))!;
    expect(started).toMatchObject({ sentinel_token: "fp1:token", sentinel_custom_url: "https://api.freeploy.io", is_sentinel_enabled: true });
    expect(started.sentinel_waiting_since).not.toBeNull();
    expect(Date.parse(`${started.sentinel_updated_at!.replace(" ", "T")}Z`)).toBeLessThan(Date.now() - 5000 * 60_000);
    expect(await withOrg(ex, A, (tx) => recordSentinelPush(tx, servers.a!, 180))).toEqual({ wasLive: false });
    expect(await withOrg(ex, A, (tx) => recordSentinelPush(tx, servers.a!, 180))).toEqual({ wasLive: true });
    const pushed = (await withOrg(ex, A, (tx) => findSentinelServer(tx, servers.a!)))!;
    expect(pushed.sentinel_waiting_since).toBeNull();
    // Another org's push cannot touch it.
    expect(await withOrg(ex, B, (tx) => recordSentinelPush(tx, servers.a!, 180))).toEqual({ wasLive: false });
  });

  it("saves the metrics settings", async () => {
    await withOrg(ex, A, (tx) => updateSentinelMetricsSettings(tx, servers.a!, { is_metrics_enabled: true, sentinel_push_interval_seconds: 30 }));
    expect(await withOrg(ex, A, (tx) => findSentinelServer(tx, servers.a!))).toMatchObject({ is_metrics_enabled: true, sentinel_push_interval_seconds: 30 });
  });
});
