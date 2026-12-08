// freeploy-mcp-oauth (migration 994): the MCP OAuth store on the identity migrations — a client, a code, a connection
// backed by an API token, its rotation, revocation (with the token), and the user's list.
import { PGlite } from "@electric-sql/pglite";
import { manifest } from "@saas/db";
import { createApiTokenStore, createMcpOauthStore } from "@saas/db/identity";
import { executor, migrationSql } from "./deploy-schema.js";

const USER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const ORG = "00000000-0000-4000-8000-00000000000a";
const NOW = new Date("2026-01-01T00:00:00Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);

async function identityDatabase(): Promise<PGlite> {
  const db = new PGlite();
  for (const m of manifest.migrations.filter((x) => x.context === "identity")) await db.exec(migrationSql(m.id));
  for (const [id, email] of [[USER, "a@b.c"], [OTHER, "o@b.c"]]) {
    await db.query(`INSERT INTO identity.users (id, email, email_lower, display_name, status, created_at, updated_at) VALUES ($1, $2, $2, 'A', 'active', now(), now())`, [id, email]);
  }
  return db;
}

describe("identity MCP OAuth store (994)", () => {
  let db: PGlite;
  beforeEach(async () => {
    db = await identityDatabase();
  });
  afterEach(async () => {
    await db.close();
  });

  async function connect() {
    const oauth = createMcpOauthStore(executor(db));
    const tokens = createApiTokenStore(executor(db));
    await oauth.createClient({ clientId: "dcr_1", clientName: "Claude", redirectUris: ["https://claude.ai/cb"], createdAt: NOW, expiresAt: later(86_400_000) });
    const key = await tokens.create({ id: "00000000-0000-4000-8000-0000000000b1", servicePrincipalId: "00000000-0000-4000-8000-0000000000c1", orgId: ORG, userId: USER, name: "MCP: Claude", abilities: ["read", "deploy"], keyPrefix: "abcdefgh", keyHash: "k1", expiresAt: null, createdAt: NOW });
    await oauth.createGrant({ id: "00000000-0000-4000-8000-0000000000d1", apiKeyId: key.id, clientId: "dcr_1", clientName: "Claude", userId: USER, orgId: ORG, accessHash: "a1", accessExpiresAt: later(3_600_000), refreshHash: "r1", refreshExpiresAt: later(86_400_000), createdAt: NOW });
    return { oauth, tokens, key };
  }

  it("rejects a client id without the dcr_ prefix", async () => {
    const oauth = createMcpOauthStore(executor(db));
    await expect(oauth.createClient({ clientId: "claude", clientName: "x", redirectUris: [], createdAt: NOW, expiresAt: NOW })).rejects.toThrow();
  });

  it("stores a client and a code; a code is used once", async () => {
    const oauth = createMcpOauthStore(executor(db));
    await oauth.createClient({ clientId: "dcr_1", clientName: "Claude", redirectUris: ["https://claude.ai/cb", "http://localhost/cb"], createdAt: NOW, expiresAt: later(1000) });
    expect(await oauth.findClient("dcr_1")).toMatchObject({ clientName: "Claude", redirectUris: ["https://claude.ai/cb", "http://localhost/cb"] });
    await oauth.createCode({ codeHash: "c1", clientId: "dcr_1", clientName: "Claude", redirectUri: "https://claude.ai/cb", codeChallenge: "x".repeat(43), userId: USER, orgId: ORG, abilities: ["read"], expiresAt: later(1000) });
    expect(await oauth.findCode("c1")).toMatchObject({ abilities: ["read"], usedAt: null, grantId: null });
    await oauth.markCodeUsed("c1", NOW, null);
    expect((await oauth.findCode("c1"))!.usedAt).toEqual(NOW);
    await oauth.collectExpired(later(2000), 25);
    expect(await oauth.findClient("dcr_1")).toBeNull();
  });

  it("a connection reads its token's number and abilities; rotation keeps the previous refresh hash", async () => {
    const { oauth, key } = await connect();
    expect(await oauth.findGrantByAccess("a1")).toMatchObject({ tokenNumber: key.tokenNumber, abilities: ["read", "deploy"], tokenActive: true, clientName: "Claude" });
    await oauth.rotateGrant("00000000-0000-4000-8000-0000000000d1", { accessHash: "a2", accessExpiresAt: later(7_200_000), refreshHash: "r2", previousRefreshHash: "r1", refreshExpiresAt: later(86_400_000), at: NOW });
    expect(await oauth.findGrantByAccess("a1")).toBeNull();
    expect((await oauth.findGrantByRefresh("r2"))!.current).toBe(true);
    expect((await oauth.findGrantByRefresh("r1"))!.current).toBe(false);
    expect(await oauth.findGrantByRefresh("r0")).toBeNull();
  });

  it("revoking ends the connection and its API token; only the owner may, except a replay (null)", async () => {
    const { oauth, tokens, key } = await connect();
    expect((await oauth.listGrants(USER, NOW)).map((g) => g.clientName)).toEqual(["Claude"]);
    expect(await oauth.revokeGrant("00000000-0000-4000-8000-0000000000d1", OTHER, NOW)).toBeNull();
    const revoked = await oauth.revokeGrant("00000000-0000-4000-8000-0000000000d1", USER, NOW);
    expect(revoked).toMatchObject({ tokenActive: false });
    expect(revoked!.revokedAt).toEqual(NOW);
    expect((await tokens.findByNumber(key.tokenNumber))!.status).toBe("revoked");
    expect(await oauth.listGrants(USER, NOW)).toEqual([]);
    expect(await oauth.revokeGrant("00000000-0000-4000-8000-0000000000d1", null, NOW)).toBeNull();
  });

  it("revoking the API token from the API Tokens page drops the connection from the list", async () => {
    const { oauth, tokens, key } = await connect();
    await tokens.revoke(ORG, USER, key.tokenNumber, NOW);
    expect(await oauth.listGrants(USER, NOW)).toEqual([]);
    expect((await oauth.findGrantByAccess("a1"))!.tokenActive).toBe(false);
  });
});
