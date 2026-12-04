// DP-274: the SQL executor records its connect, transactions and queries in the request's timing sink — names and
// durations only, never a statement's text — and records nothing outside a sink.
import { createSqlExecutor, runWithTimingSink, prefixedSink, recordTiming, timed, currentTimingSink } from "@saas/db/hyperdrive";
import { withOrg } from "@saas/db/deploy";

function fakeSql(queries: string[]) {
  return Object.assign(
    () => {
      throw new Error("tagged template not supported");
    },
    {
      unsafe: (text: string) => {
        queries.push(text);
        return Promise.resolve([{ ok: true }]);
      },
      begin: async (fn: (txSql: unknown) => Promise<unknown>) => {
        const txSql = {
          unsafe: (text: string) => {
            queries.push(`TX:${text}`);
            const result = Promise.resolve([{ id: "row-1" }]);
            return Object.assign(result, { execute: () => result });
          },
        };
        return fn(txSql);
      },
      end: () => Promise.resolve(),
    },
  );
}

function sink() {
  const entries: Array<[string, number]> = [];
  return { entries, add: (name: string, ms: number) => void entries.push([name, ms]) };
}

describe("SQL executor timing (DP-274)", () => {
  it("records the connect, then each query, the transaction's begin, queries and whole", async () => {
    const queries: string[] = [];
    const db = createSqlExecutor({ connectionString: "postgres://fake:fake@localhost/test" }, () => fakeSql(queries) as never);
    const s = sink();
    await runWithTimingSink(s, async () => {
      await db.execute("SELECT 1");
      await db.execute("SELECT 2");
      await withOrg(db, "0b0b0b0b-0000-4000-8000-00000000000a", async (tx) => {
        await tx.execute("SELECT 3");
        await tx.execute("SELECT 4");
      });
    });
    expect(s.entries.map(([n]) => n)).toEqual(["db_connect", "db_q", "db_begin", "db_tx_q", "db_tx_q", "db_tx"]);
    for (const [, ms] of s.entries) expect(ms).toBeGreaterThanOrEqual(0);
    // Nothing of a statement reaches a name.
    expect(s.entries.some(([n]) => /select|org|0b0b/i.test(n))).toBe(false);
    await db.dispose();
  });

  it("a transaction first on a client is its connect", async () => {
    const db = createSqlExecutor({ connectionString: "postgres://fake:fake@localhost/test" }, () => fakeSql([]) as never);
    const s = sink();
    await runWithTimingSink(s, () => db.transaction((tx) => tx.execute("SELECT 1")));
    expect(s.entries.map(([n]) => n)).toEqual(["db_connect", "db_tx_q", "db_tx"]);
  });

  it("records nothing outside a sink, and the helpers are no-ops there", async () => {
    const db = createSqlExecutor({ connectionString: "postgres://fake:fake@localhost/test" }, () => fakeSql([]) as never);
    expect(currentTimingSink()).toBeUndefined();
    recordTiming("x", 1);
    await expect(timed("y", async () => 42)).resolves.toBe(42);
    await expect(db.execute("SELECT 1")).resolves.toEqual({ rows: [{ ok: true }], rowCount: 1 });
  });

  it("timed() records a failure's duration too; prefixedSink() prefixes every name", async () => {
    const s = sink();
    await runWithTimingSink(prefixedSink(s, "dc_"), async () => {
      await expect(timed("mbr_call", async () => Promise.reject(new Error("down")))).rejects.toThrow("down");
      recordTiming("pol_hit", 0);
    });
    expect(s.entries.map(([n]) => n)).toEqual(["dc_mbr_call", "dc_pol_hit"]);
  });
});
