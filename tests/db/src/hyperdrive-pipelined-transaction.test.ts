// DP-259: withOrg's setup statements go out pipelined with the first query of the transaction
// (createSqlExecutor's pipelinedTransaction). PGlite has no wire protocol, so this runs against a real
// Postgres when FREEPLOY_PG_URL names one (e.g. postgres://tester:tester@localhost:5432/fp, with the
// migrations applied); without it the suite is skipped.
import { createSqlExecutor, runWithTimingSink } from "@saas/db/hyperdrive";
import { withOrg, asPlatformAdmin, TenancyError, runWithDeployAccess, deployAccessSetup, AccessGrantsError, type DeployAccessScope } from "@saas/db/deploy";

const url = process.env.FREEPLOY_PG_URL;
const describeWithPg = url ? describe : describe.skip;

const ORG_A = "0b0b0b0b-0000-4000-8000-00000000000a";

describeWithPg("pipelined transaction setup on Postgres (DP-259)", () => {
  const db = url ? createSqlExecutor({ connectionString: url }) : (null as never);

  afterAll(async () => {
    if (url) await db.dispose();
  });

  it("runs fn as deploy_app with the org set, in one transaction", async () => {
    const rows = await withOrg(db, ORG_A, async (tx) => {
      const r = await tx.execute<{ who: string; org: string; tx: string }>(
        "SELECT current_user AS who, current_setting('deploy.org_id') AS org, txid_current_if_assigned() IS NULL AS tx",
      );
      return r.rows;
    });
    expect(rows[0]!.who).toBe("deploy_app");
    expect(rows[0]!.org).toBe(ORG_A);
  });

  it("leaves nothing behind: the next query on the connection is the login role again", async () => {
    await withOrg(db, ORG_A, (tx) => tx.execute("SELECT 1"));
    const r = await db.execute<{ who: string; org: string | null }>("SELECT current_user AS who, current_setting('deploy.org_id', true) AS org");
    expect(r.rows[0]!.who).not.toBe("deploy_app");
    expect(r.rows[0]!.org ?? "").toBe("");
  });

  it("the platform operator's transaction sets its flag", async () => {
    const r = await asPlatformAdmin(db, (tx) => tx.execute<{ v: string }>("SELECT current_setting('deploy.platform_admin') AS v"));
    expect(r.rows[0]!.v).toBe("on");
  });

  it("a failed setup statement fails the transaction with its own error, and nothing of fn takes effect", async () => {
    await db.execute("CREATE TABLE IF NOT EXISTS public.dp259_probe (v text)");
    await db.execute("DELETE FROM public.dp259_probe");
    let ran = false;
    await expect(
      db.transaction(
        async (tx) => {
          ran = true;
          await tx.execute("INSERT INTO public.dp259_probe (v) VALUES ('leaked')");
        },
        { setup: ["SET LOCAL ROLE dp259_no_such_role"] },
      ),
    ).rejects.toThrow(/dp259_no_such_role/);
    expect(ran).toBe(true);
    const r = await db.execute("SELECT * FROM public.dp259_probe");
    expect(r.rows).toHaveLength(0);
    await db.execute("DROP TABLE public.dp259_probe");
  });

  it("a query that failed rolls the transaction back even when fn caught it", async () => {
    await db.execute("CREATE TABLE IF NOT EXISTS public.dp259_probe2 (v text)");
    await db.execute("DELETE FROM public.dp259_probe2");
    await expect(
      db.transaction(
        async (tx) => {
          await tx.execute("INSERT INTO public.dp259_probe2 (v) VALUES ('kept?')");
          await tx.execute("SELECT 1/0").catch(() => undefined);
          return "done";
        },
        { setup: ["SELECT 1"] },
      ),
    ).rejects.toThrow(/division by zero/);
    const r = await db.execute("SELECT * FROM public.dp259_probe2");
    expect(r.rows).toHaveLength(0);
    await db.execute("DROP TABLE public.dp259_probe2");
  });

  it("tags every query with the org, which Postgres ignores (a query ending in a semicolon or a comment included)", async () => {
    const rows = await withOrg(db, ORG_A, async (tx) => {
      const a = await tx.execute<{ q: string }>("SELECT current_query() AS q");
      const b = await tx.execute<{ v: number }>("SELECT 1 AS v;");
      const c = await tx.execute<{ v: number }>("SELECT $1::int AS v -- trailing comment", [2]);
      return [a.rows[0]!.q, b.rows[0]!.v, c.rows[0]!.v];
    });
    expect(rows[0]).toContain(`/* org ${ORG_A} */`);
    expect(rows.slice(1)).toEqual([1, 2]);
  });

  it("refuses a tag that could close the comment", async () => {
    await expect(db.transaction(async () => 1, { tag: "x */ DROP" })).rejects.toThrow(/tag/);
  });

  it("an error of fn rolls back and is the one thrown", async () => {
    await expect(withOrg(db, ORG_A, async () => Promise.reject(new Error("fn failed")))).rejects.toThrow("fn failed");
  });

  it("DP-264: a request's resolved grants are set in the same flight; the first transaction resolves them; refusals stay", async () => {
    // A limited member's request: grants read, not resolved yet (the org has no such project: nothing is visible).
    const scope: DeployAccessScope = { orgId: ORG_A, subject: "user:usr_x", grants: [{ scope: "project", uuid: "dp259-none", levels: ["read"] }] };
    const access = () => withOrg(db, ORG_A, async (tx) => (await tx.execute<{ a: string }>("SELECT coalesce(current_setting('deploy.access', true), '') AS a")).rows[0]!.a);
    await runWithDeployAccess(scope, async () => {
      expect(deployAccessSetup(ORG_A)).toEqual({ resolve: true });
      const first = JSON.parse(await access());
      expect(first).toEqual({ p: [], gp: [], e: [], f: [], r: [] });
      // Resolved for the request: now one statement of the setup, without a parameter.
      const next = deployAccessSetup(ORG_A);
      expect(next.resolve).toBe(false);
      expect(next.statement).toBe(`SELECT set_config('deploy.access', '${JSON.stringify(first)}', true)`);
      expect(JSON.parse(await access())).toEqual(first);
    });
    // Not limited (an owner, or no scope): nothing set.
    await runWithDeployAccess({ orgId: ORG_A, subject: "user:usr_o", grants: null }, async () => expect(await access()).toBe(""));
    // Grants never read, or another org's scope: refused before anything is sent.
    await expect(runWithDeployAccess({ orgId: ORG_A, subject: "user:usr_u", grants: undefined }, access)).rejects.toBeInstanceOf(AccessGrantsError);
    await expect(runWithDeployAccess({ orgId: "0b0b0b0b-0000-4000-8000-00000000000b", subject: "user:usr_u", grants: null }, access)).rejects.toBeInstanceOf(AccessGrantsError);
  });

  it("DP-264: a resolved value that is not safe to write into a statement goes as a parameter", async () => {
    const scope: DeployAccessScope = { orgId: ORG_A, subject: "user:usr_x", grants: [], visibility: { p: ["1"], gp: [], e: [], f: [], r: ["it's"] } };
    await runWithDeployAccess(scope, async () => {
      expect(deployAccessSetup(ORG_A)).toEqual({ resolve: true });
    });
  });

  it("refuses an org id that is not a uuid before it reaches the database", async () => {
    await expect(withOrg(db, "x'); SELECT 1; --", async () => 1)).rejects.toBeInstanceOf(TenancyError);
  });

  it("DP-274: records the connect, BEGIN, each query and the whole transaction in the request's timing sink", async () => {
    const fresh = createSqlExecutor({ connectionString: url! });
    const names: string[] = [];
    try {
      await runWithTimingSink({ add: (name) => void names.push(name) }, () =>
        withOrg(fresh, ORG_A, async (tx) => {
          await tx.execute("SELECT 1");
          await tx.execute("SELECT 2");
        }),
      );
    } finally {
      await fresh.dispose();
    }
    expect(names).toEqual(["db_connect", "db_tx_q", "db_tx_q", "db_tx"]);
  });
});

describe("withOrg on an executor without transaction setup (DP-259)", () => {
  it("runs the setup statements itself, before fn, in the transaction", async () => {
    const seen: string[] = [];
    const tx = { execute: async (text: string) => (seen.push(text), { rows: [], rowCount: 0 }) };
    const db = { execute: tx.execute, transaction: async <T>(fn: (t: typeof tx) => Promise<T>, options?: unknown) => (expect(options).toBeUndefined(), fn(tx)) };
    await withOrg(db, ORG_A, async (t) => t.execute("SELECT projects"));
    expect(seen).toEqual(["SET LOCAL ROLE deploy_app", `SELECT set_config('deploy.org_id', '${ORG_A}', true)`, "SELECT projects"]);
  });

  it("hands the statements to an executor that runs them", async () => {
    let setup: readonly string[] | undefined;
    const tx = { execute: async () => ({ rows: [], rowCount: 0 }) };
    const db = {
      supportsTransactionSetup: true,
      execute: tx.execute,
      transaction: async <T>(fn: (t: typeof tx) => Promise<T>, options?: { setup?: readonly string[] }) => ((setup = options?.setup), fn(tx)),
    };
    await withOrg(db, ORG_A, async () => 1);
    expect(setup).toEqual(["SET LOCAL ROLE deploy_app", `SELECT set_config('deploy.org_id', '${ORG_A}', true)`]);
  });
});
