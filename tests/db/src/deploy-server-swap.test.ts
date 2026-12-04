// DP-333: a server's swap settings (deploy.server_swap_settings, migration 993) against a real Postgres with the deploy
// schema at head: the defaults without a row, a save and its update, each confined to the org.
import type { PGlite } from "@electric-sql/pglite";
import { withOrg, insertPrivateKey, insertServer, findServerSwapSettings, saveServerSwapSettings, DEFAULT_SERVER_SWAP_SETTINGS } from "@saas/db/deploy";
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

describe("a server's swap settings (DP-333)", () => {
  it("reads the defaults without a row: swap on install, the size from the server's memory", async () => {
    expect(DEFAULT_SERVER_SWAP_SETTINGS).toEqual({ swapOnInstall: true, swapSizeMb: null });
    expect(await withOrg(ex, A, (tx) => findServerSwapSettings(tx, servers.a!))).toEqual({ swapOnInstall: true, swapSizeMb: null });
  });

  it("saves and updates one row per server, which only its org sees", async () => {
    await withOrg(ex, A, (tx) => saveServerSwapSettings(tx, A, servers.a!, { swapOnInstall: false, swapSizeMb: 1024 }));
    expect(await withOrg(ex, A, (tx) => findServerSwapSettings(tx, servers.a!))).toEqual({ swapOnInstall: false, swapSizeMb: 1024 });
    await withOrg(ex, A, (tx) => saveServerSwapSettings(tx, A, servers.a!, { swapOnInstall: true, swapSizeMb: null }));
    expect(await withOrg(ex, A, (tx) => findServerSwapSettings(tx, servers.a!))).toEqual({ swapOnInstall: true, swapSizeMb: null });
    await withOrg(ex, A, (tx) => saveServerSwapSettings(tx, A, servers.a!, { swapOnInstall: false, swapSizeMb: 512 }));
    // Org B does not see org A's row (it reads the defaults), and cannot write a row for org A.
    expect(await withOrg(ex, B, (tx) => findServerSwapSettings(tx, servers.a!))).toEqual({ swapOnInstall: true, swapSizeMb: null });
    await expect(withOrg(ex, B, (tx) => saveServerSwapSettings(tx, A, servers.a!, { swapOnInstall: true, swapSizeMb: null }))).rejects.toThrow();
    expect(await withOrg(ex, A, (tx) => findServerSwapSettings(tx, servers.a!))).toEqual({ swapOnInstall: false, swapSizeMb: 512 });
  });
});
