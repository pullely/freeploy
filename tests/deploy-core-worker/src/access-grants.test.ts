// DP-264: a member's access grants through deploy-core-worker's route families. The request runs in its actor's access
// scope (access-scope.ts, as route() opens it), membership-worker answers the actor's role and access_grants facts,
// policy-worker decides with the real policy engine, and the handlers run on the API goldens' fixture in PGlite (each
// case rolled back) — so the restriction tested is the one production applies: row-level security on every query.
//
// Security: a member limited to some projects cannot read, change or delete an ungranted project or resource through
// the console (GET, PATCH, DELETE) or /api/v1 (GET, PATCH, DELETE), even when policy-worker would let it write (the
// rows are invisible to its transaction), and is refused the console's team-level pages with Coolify's 403.
// Webhooks, Sentinel and the deployment jobs have no actor and are not limited (Coolify's queue workers are not).
import { authorize, POLICY_VERSION } from "@saas/policy-engine";
import { accessGrantsFact, type AccessGrant } from "@saas/contracts/policy";
import type { Env } from "@deploy-core-worker/env";
import { route } from "@deploy-core-worker/router";
import { withRequestAccess, isTeamWideDeployPath, TEAM_WIDE_ACCESS_MESSAGE } from "@deploy-core-worker/access-scope";
import { handleProjects, runInOrgOn } from "@deploy-core-worker/handlers/projects";
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import { apiRows, withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const ALPHA = "p1alphaprojectuuid000001";
const BETA = "p2betaprojectuuid0000002";
const ALPHA_PROD = "e1alphaproduction0000001";
const APP_IMAGE = "a1parityimageapp00000001";
const APP_GIT = "a2paritygitapp0000000002";
const POSTGRES = "b1paritypostgres00000001";
const MEMBER = { subjectId: "usr_" + "0".repeat(31) + "2", subjectType: "user" };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetcher = (handler: (req: Request) => Promise<Response> | Response): Fetcher =>
  ({ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) }) as unknown as Fetcher;

/**
 * The workers around deploy-core: membership-worker's facts for a subject with `role` and `grants` (null: an owner's
 * or admin's — no limits), and policy-worker deciding with the policy engine, or allowing every write (`writeAll`,
 * a policy that would let the member change anything: what stops it then is the database).
 */
function workers(role: string, grants: AccessGrant[] | null, opts: { writeAll?: boolean } = {}) {
  const calls = { membership: 0, policy: [] as string[] };
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    // Present for the handlers' binding check; the queries run on the fixture's database (the runners below).
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: fetcher(async (req) => {
      calls.membership++;
      const { orgId } = (await req.json()) as { orgId: string };
      return json({ data: { memberships: [{ kind: "role_assignment", role, scope: { kind: "organization", orgId } }, accessGrantsFact(orgId, grants)] } });
    }),
    POLICY_WORKER: fetcher(async (req) => {
      const body = (await req.json()) as Parameters<typeof authorize>[0];
      calls.policy.push(body.action);
      const decision = opts.writeAll && body.action.startsWith("deploy.resource.") ? { allow: true, reason: "test", policyVersion: POLICY_VERSION, derivedScope: { orgId: ORG } } : authorize(body);
      return json({ data: decision });
    }),
  } as unknown as Env;
  return { env, calls };
}

const ONLY_ALPHA: AccessGrant[] = [{ scope: "project", uuid: ALPHA, levels: ["read"] }];
const ONLY_POSTGRES: AccessGrant[] = [{ scope: "resource", uuid: POSTGRES, levels: ["root"] }];
const TEAM_READ: AccessGrant[] = [{ scope: "team", uuid: null, levels: ["read"] }];

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

/** The console's /deploy/projects…, as route() runs it: inside the actor's access scope. */
async function consoleProjects(db: TransactionalSqlExecutor, env: Env, method: string, path: string, body?: unknown) {
  const url = `https://deploy-core.internal/v1/organizations/${ORG_PUBLIC}/deploy/projects${path}`;
  const request = new Request(url, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const res = await withRequestAccess(request, env, "req_t", MEMBER, ORG, () => handleProjects(env, "req_t", MEMBER, ORG, path.split("/").filter(Boolean), request, runInOrgOn(db)));
  return { status: res.status, body: (await res.json()) as { data?: Json; error?: Json } };
}

/** Coolify's /api/v1 as api-edge forwards it for the member's token, inside the access scope. */
async function api(db: TransactionalSqlExecutor, env: Env, method: string, path: string, body?: unknown) {
  const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: MEMBER.subjectId, [API_V1_HEADERS.abilities]: "root", [API_V1_HEADERS.canReadSensitive]: "0" });
  if (body !== undefined) headers.set("content-type", "application/json");
  const request = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const runners: Partial<ApiV1Runners> = {
    sql: (_e, _o, fn) => withOrg(db, ORG, fn),
    rows: (_e, _o, fn) => withOrg(db, ORG, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
  };
  const res = await withRequestAccess(request, env, "req_t", MEMBER, ORG, () => handleApiV1(request, env, "req_t", MEMBER, ORG, ORG_PUBLIC, path, runners));
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

const names = (rows: Json[]) => rows.map((r: Json) => r.uuid).sort();

/**
 * A check of the rows as they are, outside any request. The case's transactions are savepoints of one outer
 * transaction, so a setting made in an earlier one (deploy.access) would still hold here: it is cleared first. In
 * production every withOrg() is a transaction of its own and its settings end with it.
 */
const unlimited = (db: TransactionalSqlExecutor, fn: (tx: Parameters<Parameters<typeof withOrg>[2]>[0]) => Promise<{ rows: unknown[] }>) =>
  withOrg(db, ORG, async (tx) => {
    await tx.execute("SELECT set_config('deploy.access', '', true)");
    return (await fn(tx)).rows;
  });

describe("the console's project pages (GET, PATCH, DELETE)", () => {
  it("an owner sees every project; a member limited to Alpha sees Alpha alone", () =>
    fixture.inCase(async (db) => {
      const owner = workers("owner", null);
      expect(names((await consoleProjects(db, owner.env, "GET", "")).body.data.projects)).toEqual([ALPHA, BETA]);
      const limited = workers("builder", ONLY_ALPHA);
      const r = await consoleProjects(db, limited.env, "GET", "");
      expect(r.status).toBe(200);
      expect(names(r.body.data.projects)).toEqual([ALPHA]);
      // One read of the member's context for the whole request (the scope's, reused by the handler).
      expect(limited.calls.membership).toBe(1);
      expect((await consoleProjects(db, limited.env, "GET", `/${ALPHA}`)).status).toBe(200);
      expect((await consoleProjects(db, limited.env, "GET", `/${BETA}`)).status).toBe(404);
      expect((await consoleProjects(db, limited.env, "GET", `/${BETA}/environments`)).status).toBe(404);
    }));

  it("a limited member cannot change or delete an ungranted project, even when the policy would let it write", () =>
    fixture.inCase(async (db) => {
      const limited = workers("builder", ONLY_ALPHA, { writeAll: true });
      expect((await consoleProjects(db, limited.env, "PATCH", `/${BETA}`, { name: "Owned", description: null })).status).toBe(404);
      expect((await consoleProjects(db, limited.env, "DELETE", `/${BETA}`)).status).toBe(404);
      const beta = await unlimited(db, (tx) => tx.execute("SELECT name FROM deploy.projects WHERE uuid = $1", [BETA]));
      expect(beta).toEqual([{ name: "Beta" }]);
      // The granted project itself is the policy's to decide: with that policy, the write goes through.
      expect((await consoleProjects(db, limited.env, "PATCH", `/${ALPHA}`, { name: "Alpha 2", description: null })).status).toBe(200);
    }));

  it("without the policy's write, a member changes nothing anyway (Coolify's member reads only)", () =>
    fixture.inCase(async (db) => {
      const limited = workers("builder", ONLY_ALPHA);
      expect((await consoleProjects(db, limited.env, "PATCH", `/${ALPHA}`, { name: "x", description: null })).status).toBe(404);
    }));
});

describe("/api/v1 (GET, PATCH, DELETE)", () => {
  it("lists only what the grants reach: projects, applications, databases, resources", () =>
    fixture.inCase(async (db) => {
      const owner = workers("owner", null);
      expect((await api(db, owner.env, "GET", "/applications")).body.map((a: Json) => a.uuid).sort()).toEqual([APP_IMAGE, APP_GIT]);
      const byResource = workers("builder", ONLY_POSTGRES);
      expect((await api(db, byResource.env, "GET", "/applications")).body).toEqual([]);
      expect((await api(db, byResource.env, "GET", "/databases")).body.map((d: Json) => d.uuid)).toEqual([POSTGRES]);
      expect((await api(db, byResource.env, "GET", "/projects")).body.map((p: Json) => p.uuid)).toEqual([ALPHA]);
      expect((await api(db, byResource.env, "GET", "/resources")).body.map((r: Json) => r.uuid)).toEqual([POSTGRES]);
      const byBeta = workers("builder", [{ scope: "project", uuid: BETA, levels: ["read"] }]);
      expect((await api(db, byBeta.env, "GET", "/applications")).body).toEqual([]);
      expect((await api(db, byBeta.env, "GET", "/projects")).body.map((p: Json) => p.uuid)).toEqual([BETA]);
    }));

  it("an ungranted application does not exist for the member: GET, PATCH and DELETE answer 404 and change nothing", () =>
    fixture.inCase(async (db) => {
      const limited = workers("builder", ONLY_POSTGRES, { writeAll: true });
      for (const [method, body] of [["GET", undefined], ["PATCH", { name: "taken" }], ["DELETE", undefined]] as const) {
        const r = await api(db, limited.env, method, `/applications/${APP_GIT}`, body);
        expect([method, r.status]).toEqual([method, 404]);
      }
      expect((await api(db, limited.env, "GET", `/projects/${BETA}`)).status).toBe(404);
      expect((await api(db, limited.env, "GET", `/projects/${ALPHA}/${ALPHA_PROD}`)).status).toBe(200);
      const app = await unlimited(db, (tx) => tx.execute("SELECT name, deleted_at FROM deploy.applications WHERE uuid = $1", [APP_GIT]));
      expect(app).toHaveLength(1);
      expect((app[0] as Json).deleted_at).toBeNull();
      expect((app[0] as Json).name).not.toBe("taken");
    }));

  it("a team-wide member and an owner see the whole team, as before", () =>
    fixture.inCase(async (db) => {
      for (const w of [workers("builder", TEAM_READ), workers("viewer", null), workers("admin", null)]) {
        expect((await api(db, w.env, "GET", "/applications")).body.map((a: Json) => a.uuid).sort()).toEqual([APP_IMAGE, APP_GIT]);
      }
    }));
});

describe("EnsureTeamWideAccess: the console's team-level pages", () => {
  it("names the team-level families as Coolify's access.team-wide routes", () => {
    for (const p of ["servers", "servers/s1/proxy", "private-keys", "cloud-tokens", "integration-tokens", "cloud-init-scripts", "destinations", "registries", "storages/x", "notifications/email", "sources", "tags", "terminal", "team/image-scanning", "shared-variables", "shared-variables/team", "shared-variables/server/s1", "shared-variables/servers", "canvas", "canvas/options/servers", "canvas/api/tags/canvas", "canvas/api/shared-variables/team/canvas"]) {
      expect([p, isTeamWideDeployPath(p)]).toEqual([p, true]);
    }
    for (const p of ["projects", "applications/a1", "databases", "services/s", "dashboard", "vulnerabilities", "shared-variables/projects", "shared-variables/project/p1", "shared-variables/environment/e1", "canvas/options/projects", "canvas/api/projects/p1/canvas", "canvas/api/shared-variables/project/p1/canvas", "team"]) {
      expect([p, isTeamWideDeployPath(p)]).toEqual([p, false]);
    }
  });

  it("answers Coolify's 403 to a member limited to some projects, through route(), before any handler", async () => {
    const limited = workers("builder", ONLY_ALPHA);
    for (const path of ["servers", "private-keys", "storages", "notifications", "sources", "tags", "shared-variables/team", "terminal"]) {
      const res = await route(new Request(`https://deploy-core.internal/v1/organizations/${ORG_PUBLIC}/deploy/${path}`, { headers: { "x-actor-subject-id": MEMBER.subjectId, "x-actor-subject-type": "user" } }), limited.env);
      expect([path, res.status, ((await res.json()) as Json).error?.message]).toEqual([path, 403, TEAM_WIDE_ACCESS_MESSAGE]);
    }
    expect(limited.calls.policy.every((a) => a === "deploy.team.read")).toBe(true);
  });

  it("lets a team-wide member and an owner through to the page", async () => {
    for (const w of [workers("builder", TEAM_READ), workers("owner", null)]) {
      const res = await route(new Request(`https://deploy-core.internal/v1/organizations/${ORG_PUBLIC}/deploy/servers`, { headers: { "x-actor-subject-id": MEMBER.subjectId, "x-actor-subject-type": "user" } }), w.env);
      // The handler's own answer (no database binding here), not the 403.
      expect(res.status).not.toBe(403);
      expect(w.calls.policy).not.toContain("deploy.team.read");
    }
  });
});
