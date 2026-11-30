// DP-127: migration 750 and the SQL of the SSH validation rate limit on the schema at head — Laravel's fixed window per
// org and key (hit, tooManyAttempts / availableIn, decrement), applied a second time without change, and row-level
// security keeping each org's counters to it.
import type { PGlite } from "@electric-sql/pglite";
import { withOrg, hitServerValidationLimits, refundServerValidationLimits, serverValidationLimitReached, type ServerValidationLimit } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { deployDatabase, executor, migrationSql, sqlState } from "./deploy-schema.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const T0 = new Date("2026-11-30T10:00:00.000Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const LIMITS: ServerValidationLimit[] = [
  { key: "ip:203.0.113.10", maxAttempts: 2, decaySeconds: 600 },
  { key: "team", maxAttempts: 3, decaySeconds: 3600 },
];

let db: PGlite;
let ex: TransactionalSqlExecutor;

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
}, 120_000);

afterAll(async () => db?.close());

const reached = (org: string, now: Date, limits = LIMITS) => withOrg(ex, org, (tx) => serverValidationLimitReached(tx, limits, now));
const hit = (org: string, now: Date, limits = LIMITS) => withOrg(ex, org, (tx) => hitServerValidationLimits(tx, limits, now));
const refund = (org: string, now: Date) => withOrg(ex, org, (tx) => refundServerValidationLimits(tx, LIMITS.map((l) => l.key), now));
const counters = (org: string) => withOrg(ex, org, async (tx) => (await tx.execute(`SELECT "key", attempts FROM deploy.server_validation_limits ORDER BY "key"`)).rows);

describe("migration 750", () => {
  it("applies a second time", async () => {
    await db.exec(migrationSql("750_deploy_server_validation_limits"));
    expect(await counters(A)).toEqual([]);
  });
});

describe("the SSH validation rate limit's counters", () => {
  it("counts hits in a fixed window, reports the seconds left once a limit is reached, and starts a new window after it", async () => {
    expect(await reached(A, T0)).toBeNull();
    await hit(A, T0);
    await hit(A, at(10));
    // The per-address limit (2) is reached: available when its window, started by the first hit, ends.
    expect(await reached(A, at(100))).toBe(500);
    expect(await counters(A)).toEqual([
      { key: "ip:203.0.113.10", attempts: 2 },
      { key: "team", attempts: 2 },
    ]);
    // After the window the address counts again from one; the team's hour still runs.
    expect(await reached(A, at(600))).toBeNull();
    await hit(A, at(600));
    expect(await counters(A)).toEqual([
      { key: "ip:203.0.113.10", attempts: 1 },
      { key: "team", attempts: 3 },
    ]);
    expect(await reached(A, at(601))).toBe(2999);
  });

  it("a refund takes one attempt back, never below zero, and not from an ended window", async () => {
    await refund(A, at(700));
    expect(await counters(A)).toEqual([
      { key: "ip:203.0.113.10", attempts: 0 },
      { key: "team", attempts: 2 },
    ]);
    await refund(A, at(700));
    expect(await counters(A)).toEqual([
      { key: "ip:203.0.113.10", attempts: 0 },
      { key: "team", attempts: 1 },
    ]);
    // Both windows have ended: nothing to give back.
    await refund(A, at(5000));
    expect((await counters(A))[1]).toEqual({ key: "team", attempts: 1 });
  });

  it("keeps each org's counters to it", async () => {
    expect(await counters(B)).toEqual([]);
    expect(await reached(B, at(100))).toBeNull();
    await hit(B, at(100));
    expect(await counters(B)).toEqual([
      { key: "ip:203.0.113.10", attempts: 1 },
      { key: "team", attempts: 1 },
    ]);
    // Another org's row cannot be written.
    expect(await sqlState(() => withOrg(ex, B, (tx) => tx.execute(`INSERT INTO deploy.server_validation_limits (org_id, "key", attempts, available_at) VALUES ($1, 'x', 1, now())`, [A])))).toBe("42501");
  });
});
