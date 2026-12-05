// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{GetCurrentTeam,ListTeamMembers}.php (Apache-2.0), modified.
//
// freeploy-mcp-server: the two native tools whose rows are the team's own — Coolify's teams and team_user, which
// Freeploy keeps as membership-worker's organization and members and identity's users. api-edge runs them here
// (POST /v1/internal/mcp/{org}/tools/{tool}) once /mcp has resolved the token and checked the read ability; the
// actor is the token's user. Answers are what handle() hands to respond() (contracts' NativeToolResult).
import type { Env } from "../env.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { createApiTokenStore, type ApiUserRow } from "@saas/db/identity";
import { MCP_TOOL_INTERNAL_RE, paginationArgs, paginationMeta, scrubSensitive, type NativeToolRequest, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { coolifyRole, type CoolifyRole } from "../api-tokens/rules.js";
import { parseOrgPublicId, parseUserPublicId } from "../ids.js";

export { MCP_TOOL_INTERNAL_RE };

export interface McpTeamMember {
  /** The member's user public id ("usr_…"). */
  userId: string;
  /** team_user.role: the member's org-wide Freeploy roles as Coolify's (owner, admin, member), or null. */
  role: CoolifyRole | null;
}

export interface McpTeamDeps {
  /** The org's name as membership-worker shows it to the user, or null (Team::find() found none). */
  org(orgPublicId: string, userId: string, requestId: string): Promise<{ name: string } | null>;
  /** The org's active user members, in membership-worker's order, or null. */
  members(orgPublicId: string, userId: string, requestId: string): Promise<McpTeamMember[] | null>;
  users(userUuids: string[]): Promise<ApiUserRow[]>;
  /** teams.is_mcp_server_enabled */
  mcpEnabled(orgUuid: string): Promise<boolean>;
}

type Json = Record<string, unknown>;

async function fetchJson(env: Env, path: string, userId: string, requestId: string): Promise<Json | null> {
  const res = await env.MEMBERSHIP_WORKER!.fetch(`http://membership-worker${path}`, { headers: { "x-request-id": requestId, "x-actor-subject-id": userId, "x-actor-subject-type": "user" } });
  if (!res.ok) return null;
  return (await res.json()) as Json;
}

async function withDb<T>(env: Env, fn: (db: ReturnType<typeof createSqlExecutor>) => Promise<T>): Promise<T> {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await fn(db);
  } finally {
    await db.dispose();
  }
}

function defaultDeps(env: Env): McpTeamDeps {
  return {
    async org(orgPublicId, userId, requestId) {
      const body = await fetchJson(env, `/v1/organizations/${encodeURIComponent(orgPublicId)}`, userId, requestId);
      const org = (body?.data as { organization?: { name?: unknown } } | undefined)?.organization;
      return org && typeof org.name === "string" ? { name: org.name } : null;
    },
    async members(orgPublicId, userId, requestId) {
      const out: McpTeamMember[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 50; page++) {
        const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
        const body = await fetchJson(env, `/v1/organizations/${encodeURIComponent(orgPublicId)}/members?limit=100${q}`, userId, requestId);
        if (!body) return null;
        const members = (body.data as { members?: Array<{ subjectType: string; subjectId: string; status?: string; roles?: Array<{ role: string; scopeKind: string }> }> } | undefined)?.members ?? [];
        for (const m of members) {
          if (m.subjectType !== "user" || (m.status ?? "active") !== "active") continue;
          out.push({ userId: m.subjectId, role: coolifyRole((m.roles ?? []).filter((r) => r.scopeKind === "organization").map((r) => r.role)) });
        }
        cursor = (body.meta as { cursor?: string | null } | undefined)?.cursor ?? null;
        if (!cursor) break;
      }
      return out;
    },
    users: (uuids) => withDb(env, (db) => createApiTokenStore(db).users(uuids)),
    mcpEnabled: (orgUuid) => withDb(env, (db) => createApiTokenStore(db).teamMcpEnabled(orgUuid)),
  };
}

/** $team->members(): the members who are still active users, with their pivot role. */
async function teamMembers(d: McpTeamDeps, orgPublicId: string, userId: string, requestId: string): Promise<Array<{ user: ApiUserRow; role: CoolifyRole | null }> | null> {
  const members = await d.members(orgPublicId, userId, requestId);
  if (!members) return null;
  const withUuid = members.map((m) => ({ ...m, uuid: parseUserPublicId(m.userId) })).filter((m): m is McpTeamMember & { uuid: string } => m.uuid !== null);
  const byUuid = new Map((await d.users(withUuid.map((m) => m.uuid))).map((u) => [u.id, u]));
  return withUuid.flatMap((m) => {
    const user = byUuid.get(m.uuid);
    return user ? [{ user, role: m.role }] : [];
  });
}

/** GetCurrentTeam::handle() */
async function getCurrentTeam(d: McpTeamDeps, orgPublicId: string, orgUuid: string, userId: string, requestId: string): Promise<NativeToolResult> {
  const org = await d.org(orgPublicId, userId, requestId);
  if (!org) return { ok: false, error: "Team not found." };
  const members = await teamMembers(d, orgPublicId, userId, requestId);
  // Teams have no public UUID column; expose stable name + flags only (Freeploy orgs have no description and are
  // never a personal team).
  return {
    ok: true,
    data: scrubSensitive({ name: org.name, description: null, personal_team: false, member_count: members?.length ?? 0, is_mcp_server_enabled: await d.mcpEnabled(orgUuid) }),
  };
}

/** ORDER BY users.name: PostgreSQL puts NULLs last. */
const byName = (a: ApiUserRow, b: ApiUserRow): number => (a.name === b.name ? 0 : a.name === null ? 1 : b.name === null ? -1 : a.name < b.name ? -1 : 1);

/** ListTeamMembers::handle() */
async function listTeamMembers(d: McpTeamDeps, orgPublicId: string, userId: string, requestId: string, args: Record<string, unknown>): Promise<NativeToolResult> {
  const org = await d.org(orgPublicId, userId, requestId);
  if (!org) return { ok: false, error: "Team not found." };
  const page = paginationArgs(args);
  const members = ((await teamMembers(d, orgPublicId, userId, requestId)) ?? []).sort((a, b) => byName(a.user, b.user));
  // Users have no public UUID column; email is the stable public identifier.
  const data = members.slice(page.offset, page.offset + page.per_page).map((m) => scrubSensitive({ name: m.user.name, email: m.user.email, role: m.role }));
  return { ok: true, data, pagination: paginationMeta("list_team_members", page, members.length) };
}

export const IDENTITY_MCP_TOOLS = ["get_current_team", "list_team_members"] as const;

const json = (body: unknown, status = 200) => Response.json(body, { status });

export async function handleMcpTool(request: Request, env: Env, requestId: string, deps?: Partial<McpTeamDeps>): Promise<Response> {
  const m = new URL(request.url).pathname.match(MCP_TOOL_INTERNAL_RE);
  if (!m) return json({ message: "Not Found" }, 404);
  if (request.method !== "POST") return json({ message: "Method Not Allowed" }, 405);
  const [, orgPublicId, tool] = m as unknown as [string, string, string];
  const orgUuid = parseOrgPublicId(orgPublicId);
  const userId = request.headers.get("x-actor-subject-id");
  if (!orgUuid || !userId || !parseUserPublicId(userId)) return json({ message: "Unauthenticated." }, 401);
  if (!(IDENTITY_MCP_TOOLS as readonly string[]).includes(tool)) return json({ message: `Tool [${tool}] not found.` }, 404);
  let body: NativeToolRequest;
  try {
    body = (await request.json()) as NativeToolRequest;
  } catch {
    return json({ message: "Invalid JSON." }, 422);
  }
  const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};
  const d: McpTeamDeps = { ...defaultDeps(env), ...deps };
  try {
    return json(tool === "get_current_team" ? await getCurrentTeam(d, orgPublicId, orgUuid, userId, requestId) : await listTeamMembers(d, orgPublicId, userId, requestId, args));
  } catch (e) {
    console.error(JSON.stringify({ msg: "mcp native tool failed", tool, error: e instanceof Error ? e.message : String(e) }));
    return json({ message: "Something went wrong." }, 500);
  }
}
