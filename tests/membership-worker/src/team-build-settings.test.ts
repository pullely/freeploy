// DP-156: a team's build server fallback (is_build_server_fallback_enabled), membership-worker's internal route for
// deploy-core-worker's deployment Workflow (ApplicationDeploymentJob::selectBuildServer()).
import { handleTeamBuildSettings, TEAM_BUILD_SETTINGS_PATH } from "@membership-worker/handlers/team-build-settings";
import { route } from "@membership-worker/router";
import type { Env } from "@membership-worker/env";
import type { SqlExecutor } from "@saas/db/hyperdrive";

const env = { ENVIRONMENT: "test" } as Env;
const ORG_UUID = "00000000-0000-4000-8000-0000000000a1";

function fakeDb(rows: Array<Record<string, unknown>>) {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const db: SqlExecutor = {
    async execute(text: string, params: unknown[] = []) {
      queries.push({ text, params });
      return { rows, rowCount: rows.length } as never;
    },
  };
  return { db, queries };
}

const team = (fallback: boolean) => ({ id: ORG_UUID, name: "Team", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", is_build_server_fallback_enabled: fallback, scan_images_on_new_servers: false });
const post = (body: unknown, method = "POST") => new Request(`https://m${TEAM_BUILD_SETTINGS_PATH}`, { method, headers: { "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });

describe("membership-worker: a team's build server fallback", () => {
  test("the active org's setting, by its uuid or public id", async () => {
    for (const [orgId, fallback] of [[ORG_UUID, true], [`org_${ORG_UUID.replace(/-/g, "")}`, false]] as const) {
      const { db, queries } = fakeDb([team(fallback)]);
      const res = await handleTeamBuildSettings(post({ orgId }), env, "req_1", { db });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: unknown }).data).toEqual({ isBuildServerFallbackEnabled: fallback });
      expect(queries[0]!.params).toEqual([ORG_UUID]);
      expect(queries[0]!.text).toContain("status = 'active'");
    }
  });

  test("an org that is gone or no org: 404; another method: 405", async () => {
    expect((await handleTeamBuildSettings(post({ orgId: ORG_UUID }), env, "req_1", fakeDb([]))).status).toBe(404);
    const { db, queries } = fakeDb([team(true)]);
    expect((await handleTeamBuildSettings(post({ orgId: "usr_1" }), env, "req_1", { db })).status).toBe(404);
    expect((await handleTeamBuildSettings(post(null, "GET"), env, "req_1", { db })).status).toBe(405);
    expect(queries).toHaveLength(0);
  });

  test("routed by the worker, never without a database", async () => {
    const res = await route(post({ orgId: ORG_UUID }), env);
    expect(res.status).toBe(503);
  });
});
