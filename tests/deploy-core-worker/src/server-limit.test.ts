// Freeploy's server limit (servers/limit.ts): 20 servers per team by default, SERVER_LIMIT overrides it, and
// "0" or "unlimited" turns it off. The count leaves out deleted servers and those transferred to another team.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { DEFAULT_SERVER_LIMIT, countTeamServers, serverLimitError, serverLimitOf, serverLimitReached } from "@deploy-core-worker/servers/limit";
import { serverContext } from "@deploy-core-worker/handlers/servers";
import { ServerError } from "@deploy-core-worker/servers/service";

function countingTx(n: number, seen: Array<{ sql: string; params: unknown[] }> = []): SqlExecutor {
  return {
    execute: async (sql: string, params: unknown[] = []) => {
      seen.push({ sql, params });
      return { rows: [{ n: String(n) }], rowCount: 1 };
    },
  } as unknown as SqlExecutor;
}

describe("serverLimitOf", () => {
  it("is 20 when SERVER_LIMIT is unset or empty", () => {
    expect(DEFAULT_SERVER_LIMIT).toBe(20);
    expect(serverLimitOf({})).toBe(20);
    expect(serverLimitOf({ SERVER_LIMIT: "" })).toBe(20);
  });
  it("takes a whole number from SERVER_LIMIT", () => {
    expect(serverLimitOf({ SERVER_LIMIT: "50" })).toBe(50);
    expect(serverLimitOf({ SERVER_LIMIT: " 3 " })).toBe(3);
  });
  it("turns the limit off with 0 or unlimited", () => {
    expect(serverLimitOf({ SERVER_LIMIT: "0" })).toBeNull();
    expect(serverLimitOf({ SERVER_LIMIT: "Unlimited" })).toBeNull();
  });
  it("falls back to 20 for a value that is not a whole number", () => {
    expect(serverLimitOf({ SERVER_LIMIT: "lots" })).toBe(20);
    expect(serverLimitOf({ SERVER_LIMIT: "-4" })).toBe(20);
    expect(serverLimitOf({ SERVER_LIMIT: "2.5" })).toBe(20);
  });
});

describe("serverLimitReached", () => {
  it("allows up to the limit and stops at it", () => {
    expect(serverLimitReached(19, 20)).toBe(false);
    expect(serverLimitReached(20, 20)).toBe(true);
    expect(serverLimitReached(1000, null)).toBe(false);
  });
});

describe("countTeamServers", () => {
  it("counts the team's live servers, not deleted or transferred ones", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    expect(await countTeamServers(countingTx(7, seen), "org-uuid")).toBe(7);
    expect(seen[0]!.params).toEqual(["org-uuid"]);
    expect(seen[0]!.sql).toMatch(/deleted_at IS NULL/);
    expect(seen[0]!.sql).toMatch(/'transferred'/);
  });
});

describe("serverLimitError", () => {
  it("says the limit once the team has 20 servers", async () => {
    expect(await serverLimitError(countingTx(19), "o", {})).toBeNull();
    expect(await serverLimitError(countingTx(20), "o", {})).toMatch(/limit of 20 servers/);
    expect(await serverLimitError(countingTx(20), "o", { SERVER_LIMIT: "25" })).toBeNull();
    expect(await serverLimitError(countingTx(500), "o", { SERVER_LIMIT: "unlimited" })).toBeNull();
  });

  it("stops the server store from inserting a 21st server", async () => {
    const tx = countingTx(20);
    const ctx = serverContext(tx, "o", { DEPLOY_ENCRYPTION_KEY: "k" } as never);
    await expect(
      ctx.store.insert({
        uuid: "u",
        name: "n",
        description: null,
        ip: "1.2.3.4",
        user: "root",
        port: 22,
        privateKeyId: 1,
        proxy: {},
        serverRole: "both",
        imageScanEnabled: false,
        defaultDestinationUuid: "d",
      } as never),
    ).rejects.toBeInstanceOf(ServerError);
  });
});
