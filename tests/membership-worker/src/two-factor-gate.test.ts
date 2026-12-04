// DP-265: membership-worker's /v1/internal/membership/two-factor-gate — RequireTeamTwoFactor's test for api-edge.
// The query itself is tests/db/src/membership-team.test.ts; here the answer for each set of facts and the inputs.
import { handleTwoFactorGate } from "@membership-worker/handlers/two-factor-gate";
import type { Env } from "@membership-worker/env";
import type { SqlExecutor } from "@saas/db/hyperdrive";

const ORG_UUID = "00000000-0000-4000-8000-0000000000aa";
const ORG_PUBLIC = "org_000000000000400080000000000000aa";
const USER = "usr_" + "1".repeat(32);
const env = { ENVIRONMENT: "test" } as Env;

function db(row: { required: boolean; member: boolean; confirmed: boolean } | null, fail = false) {
  const asked: unknown[][] = [];
  const ex: SqlExecutor = {
    async execute(_text, params) {
      asked.push(params ?? []);
      if (fail) throw new Error("down");
      return { rows: (row ? [row] : []) as never[], rowCount: row ? 1 : 0 };
    },
  };
  return { ex, asked };
}

async function gate(body: unknown, d: ReturnType<typeof db>, method = "POST") {
  const init: RequestInit = { method, headers: { "content-type": "application/json" } };
  if (method === "POST") init.body = JSON.stringify(body);
  const res = await handleTwoFactorGate(new Request("http://membership/v1/internal/membership/two-factor-gate", init), env, "req_t", { db: d.ex });
  return { status: res.status, data: ((await res.json()) as { data?: Record<string, unknown> }).data };
}

describe("two-factor-gate (DP-265)", () => {
  it("blocks only a member without confirmed two-factor of a team that requires it", async () => {
    const cases: Array<[{ required: boolean; member: boolean; confirmed: boolean }, boolean]> = [
      [{ required: true, member: true, confirmed: false }, true],
      [{ required: true, member: true, confirmed: true }, false],
      [{ required: false, member: true, confirmed: false }, false],
      [{ required: true, member: false, confirmed: false }, false],
    ];
    for (const [facts, blocked] of cases) {
      const r = await gate({ orgId: ORG_PUBLIC, subjectId: USER }, db(facts));
      expect([facts, r.status, r.data]).toEqual([facts, 200, { required: facts.required, confirmed: facts.confirmed, blocked }]);
    }
  });

  it("takes the org's public id or uuid, and reads the user's uuid for its two-factor row", async () => {
    for (const orgId of [ORG_PUBLIC, ORG_UUID, ORG_UUID.toUpperCase()]) {
      const d = db({ required: true, member: true, confirmed: false });
      await gate({ orgId, subjectId: USER }, d);
      expect(d.asked[0]).toEqual([ORG_UUID, USER, "11111111-1111-1111-1111-111111111111"]);
    }
  });

  it("enforces nothing for an unknown org, or ids of another shape (the answering worker refuses them)", async () => {
    expect((await gate({ orgId: ORG_PUBLIC, subjectId: USER }, db(null))).data).toEqual({ required: false, confirmed: false, blocked: false });
    for (const body of [{ orgId: "nope", subjectId: USER }, { orgId: ORG_PUBLIC, subjectId: "sp_" + "1".repeat(32) }, {}]) {
      const d = db({ required: true, member: true, confirmed: false });
      expect((await gate(body, d)).data).toEqual({ required: false, confirmed: false, blocked: false });
      expect(d.asked).toHaveLength(0);
    }
  });

  it("answers 503 when the database fails (api-edge then refuses the request), 405 to another method", async () => {
    expect((await gate({ orgId: ORG_PUBLIC, subjectId: USER }, db(null, true))).status).toBe(503);
    expect((await gate(null, db(null), "GET")).status).toBe(405);
  });
});
