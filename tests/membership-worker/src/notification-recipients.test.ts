// DP-152: the members' addresses a team's email notifications go to (Team::getRecipients()), membership-worker's
// internal route for deploy-core-worker's email channel. The SQL is listTeamMembers() (the team page's).
import { handleNotificationRecipients, NOTIFICATION_RECIPIENTS_PATH } from "@membership-worker/handlers/notification-recipients";
import { route } from "@membership-worker/router";
import type { Env } from "@membership-worker/env";
import type { SqlExecutor } from "@saas/db/hyperdrive";

const env = { ENVIRONMENT: "test" } as Env;
const ORG_UUID = "00000000-0000-4000-8000-0000000000a1";

function fakeDb() {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const db: SqlExecutor = {
    async execute(text: string, params: unknown[] = []) {
      queries.push({ text, params });
      const member = (email: string | null, roles = ["owner"]) => ({ member_id: "m", subject_id: "usr_1", subject_type: "user", roles, display_name: null, email, two_factor_confirmed: false, created_at: "2026-01-01T00:00:00Z" });
      return { rows: [member("owner@example.com"), member(null), member("dev@example.com", ["builder"]), member("admin@example.com", ["admin"])], rowCount: 4 } as never;
    },
  };
  return { db, queries };
}

const post = (body: unknown, method = "POST") => new Request(`https://m${NOTIFICATION_RECIPIENTS_PATH}`, { method, headers: { "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });

describe("membership-worker: a team's notification recipients", () => {
  test("the active members' addresses, by the org's uuid or public id", async () => {
    for (const orgId of [ORG_UUID, `org_${ORG_UUID.replace(/-/g, "")}`]) {
      const { db, queries } = fakeDb();
      const res = await handleNotificationRecipients(post({ orgId }), env, "req_1", { db });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: unknown }).data).toEqual({ emails: ["owner@example.com", "dev@example.com", "admin@example.com"] });
      expect(queries[0]!.params).toEqual([ORG_UUID]);
      expect(queries[0]!.text).toContain("m.status = 'active'");
    }
  });

  test("DP-240: with roles, only the members holding one of them (the team's admins and owners)", async () => {
    const { db } = fakeDb();
    const res = await handleNotificationRecipients(post({ orgId: ORG_UUID, roles: ["admin", "owner"] }), env, "req_1", { db });
    expect(((await res.json()) as { data: unknown }).data).toEqual({ emails: ["owner@example.com", "admin@example.com"] });
    expect((await handleNotificationRecipients(post({ orgId: ORG_UUID, roles: "admin" }), env, "req_1", { db })).status).toBe(400);
  });

  test("an id that is not an org's: 404, nothing read; another method: 405", async () => {
    const { db, queries } = fakeDb();
    expect((await handleNotificationRecipients(post({ orgId: "usr_1" }), env, "req_1", { db })).status).toBe(404);
    expect((await handleNotificationRecipients(post(null, "GET"), env, "req_1", { db })).status).toBe(405);
    expect(queries).toEqual([]);
  });

  test("the router reaches it (and without a database answers 503)", async () => {
    expect((await route(post({ orgId: ORG_UUID }), env)).status).toBe(503);
  });
});
