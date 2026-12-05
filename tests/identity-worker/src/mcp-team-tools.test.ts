/// <reference types="@cloudflare/workers-types" />
// freeploy-mcp-server MC2: get_current_team and list_team_members, the two native tools identity-worker runs for
// api-edge's /mcp (POST /v1/internal/mcp/{org}/tools/{tool}). Ported from coollabsio/coolify@91b7e3e's
// McpReadToolsTest ("list_tags and get_current_team and list_team_members are team scoped" — list_tags runs in
// deploy-core: mcp-read-projects.test.ts) with membership-worker and the users table faked.
import type { Env } from "../../../apps/identity-worker/src/env";
import { handleMcpTool, type McpTeamDeps, type McpTeamMember } from "../../../apps/identity-worker/src/handlers/mcp-tools";
import { userPublicId } from "../../../apps/identity-worker/src/ids";
import type { ApiUserRow } from "@saas/db/identity";

const ORG_UUID = "0190a5a0-0000-7000-8000-000000000001";
const ORG = `org_${ORG_UUID.replace(/-/g, "")}`;
const uuid = (n: number) => `0190a5a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const ME = userPublicId(uuid(10));

const user = (n: number, name: string | null, email: string): ApiUserRow => ({
  id: uuid(n),
  name,
  email,
  emailVerifiedAt: null,
  twoFactorConfirmedAt: null,
  pendingEmail: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
});
const USERS = [user(10, "Zed", "zed@example.com"), user(11, "Ada", "ada@example.com"), user(12, null, "anon@example.com"), user(13, "Bob", "bob@example.com")];

function deps(over: Partial<McpTeamDeps> = {}): Partial<McpTeamDeps> & { calls: string[] } {
  const calls: string[] = [];
  const members: McpTeamMember[] = [
    { userId: userPublicId(uuid(10)), role: "owner" },
    { userId: userPublicId(uuid(11)), role: "admin" },
    { userId: userPublicId(uuid(12)), role: "member" },
    { userId: userPublicId(uuid(13)), role: null },
    { userId: userPublicId(uuid(99)), role: "member" }, // no users row: not a member
  ];
  return {
    calls,
    org: async (org, actor) => (calls.push(`org ${org} ${actor}`), org === ORG ? { name: "Acme" } : null),
    members: async (org) => (calls.push(`members ${org}`), org === ORG ? members : null),
    users: async (ids) => USERS.filter((u) => ids.includes(u.id)),
    mcpEnabled: async (o) => o === ORG_UUID,
    ...over,
  };
}

const call = (tool: string, args: Record<string, unknown> = {}, d: Partial<McpTeamDeps> = deps(), opts: { org?: string; actor?: string | null; method?: string } = {}) => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.actor !== null) headers["x-actor-subject-id"] = opts.actor ?? ME;
  const init: RequestInit = { method: opts.method ?? "POST", headers };
  if ((opts.method ?? "POST") === "POST") init.body = JSON.stringify({ args, can_read_sensitive: false, abilities: ["read"] });
  return handleMcpTool(new Request(`https://identity.internal/v1/internal/mcp/${opts.org ?? ORG}/tools/${tool}`, init), {} as Env, "req_test", d);
};
const json = async (r: Response) => (await r.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("McpReadToolsTest: get_current_team and list_team_members are team scoped", () => {
  it("get_current_team answers the token's team: name and flags only", async () => {
    const d = deps();
    const r = await call("get_current_team", {}, d);
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ ok: true, data: { name: "Acme", description: null, personal_team: false, member_count: 4, is_mcp_server_enabled: true } });
    expect(d.calls).toEqual([`org ${ORG} ${ME}`, `members ${ORG}`]);
  });

  it("get_current_team reports is_mcp_server_enabled off", async () => {
    const b = await json(await call("get_current_team", {}, deps({ mcpEnabled: async () => false })));
    expect(b.data.is_mcp_server_enabled).toBe(false);
  });

  it("an org the actor cannot see is Team not found.", async () => {
    expect(await json(await call("get_current_team", {}, deps({ org: async () => null })))).toEqual({ ok: false, error: "Team not found." });
    expect(await json(await call("list_team_members", {}, deps({ org: async () => null })))).toEqual({ ok: false, error: "Team not found." });
  });

  it("list_team_members orders by name (NULL last) and pages with paginationMeta", async () => {
    const b = await json(await call("list_team_members"));
    expect(b).toEqual({
      ok: true,
      data: [
        { name: "Ada", email: "ada@example.com", role: "admin" },
        { name: "Bob", email: "bob@example.com", role: null },
        { name: "Zed", email: "zed@example.com", role: "owner" },
        { name: null, email: "anon@example.com", role: "member" },
      ],
      pagination: { page: 1, per_page: 50, total: 4, total_pages: 1 },
    });
    const page2 = await json(await call("list_team_members", { page: 2, per_page: 3 }));
    expect(page2.data.map((m: { email: string }) => m.email)).toEqual(["anon@example.com"]);
    expect(page2.pagination).toMatchObject({ page: 2, per_page: 3, total: 4, total_pages: 2 });
  });

  it("refuses an unknown tool, a non-POST, a missing actor and bad JSON", async () => {
    expect((await call("list_projects")).status).toBe(404);
    expect((await call("get_current_team", {}, deps(), { method: "GET" })).status).toBe(405);
    expect((await call("get_current_team", {}, deps(), { actor: null })).status).toBe(401);
    const bad = await handleMcpTool(new Request(`https://identity.internal/v1/internal/mcp/${ORG}/tools/get_current_team`, { method: "POST", headers: { "x-actor-subject-id": ME }, body: "{" }), {} as Env, "r", deps());
    expect(bad.status).toBe(422);
  });

  it("a failing dependency is a 500 (the edge's generic tool error)", async () => {
    const r = await call("get_current_team", {}, deps({ members: async () => { throw new Error("down"); } }));
    expect(r.status).toBe(500);
  });
});
