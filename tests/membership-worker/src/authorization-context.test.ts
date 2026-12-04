import { handleAuthorizationContext } from "@membership-worker/handlers/authorization-context";
import { mapRoleAssignmentsToFacts } from "@membership-worker/membership-facts";
import type { MembershipRepository, RoleAssignment } from "@saas/db/membership";
import type { Env } from "@membership-worker/env";

function createFakeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ENVIRONMENT: "test",
    PLATFORM_DB: { connectionString: "postgres://fake" } as unknown as Hyperdrive,
    ...overrides,
  };
}

function createFakeRepo(roleAssignments: RoleAssignment[] = []): MembershipRepository {
  return {
    async listRoleAssignments() {
      return { ok: true, value: roleAssignments };
    },
    async bootstrapOrganization() { return { ok: false, error: { kind: "internal" as const, message: "not implemented" } }; },
    async createOrganization() { return { ok: false, error: { kind: "internal" as const, message: "not implemented" } }; },
    async getOrganizationById() { return { ok: false, error: { kind: "not_found" as const } }; },
    async getOrganizationBySlug() { return { ok: false, error: { kind: "not_found" as const } }; },
    async listOrganizationsForSubject() { return { ok: true, value: [] }; },
    async listOrganizationsForSubjectPaged() { return { ok: true, value: { items: [], nextCursor: null } }; },
    async createMember() { return { ok: false, error: { kind: "internal" as const, message: "not implemented" } }; },
    async getMemberById() { return { ok: false, error: { kind: "not_found" as const } }; },
    async listMembers() { return { ok: true, value: [] }; },
    async listMembersPaged() { return { ok: true, value: { items: [], nextCursor: null } }; },
    async removeMember() { return { ok: false, error: { kind: "not_found" as const } }; },
    async createInvitation() { return { ok: false, error: { kind: "internal" as const, message: "not implemented" } }; },
    async getInvitationById() { return { ok: false, error: { kind: "not_found" as const } }; },
    async getInvitationByTokenHash() { return { ok: false, error: { kind: "not_found" as const } }; },
    async listInvitations() { return { ok: true, value: [] }; },
    async listInvitationsPaged() { return { ok: true, value: { items: [], nextCursor: null } }; },
    async revokeInvitation() { return { ok: false, error: { kind: "not_found" as const } }; },
    async acceptInvitation() { return { ok: false, error: { kind: "not_found" as const } }; },
    async createRoleAssignment() { return { ok: false, error: { kind: "internal" as const, message: "not implemented" } }; },
    async revokeRoleAssignment() { return { ok: false, error: { kind: "not_found" as const } }; },
    async revokeAllRoleAssignments() { return { ok: true, value: [] }; },
    async countActiveOwners() { return { ok: true, value: 0 }; },
    async countBillableMembers() { return { ok: true, value: 0 }; },
    async listChildOrganizations() { return { ok: true as const, value: [] }; },
    async setOrganizationStatus() { return { ok: false as const, error: { kind: "not_found" as const } }; },
  };
}

function makeRequest(body: unknown): Request {
  return new Request("http://membership-worker/v1/internal/membership/authorization-context", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makeInvalidJsonRequest(): Request {
  return new Request("http://membership-worker/v1/internal/membership/authorization-context", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "not json",
  });
}

const ORG_ID = "00000000-0000-0000-0000-000000000001";
const SUBJECT_ID = "usr_abc123";

describe("membership-worker: authorization-context internal route", () => {
  describe("successful requests", () => {
    it("returns organization-scoped membership facts", async () => {
      const roles: RoleAssignment[] = [
        {
          id: "ra-001",
          orgId: ORG_ID,
          subjectId: SUBJECT_ID,
          subjectType: "user",
          role: "admin",
          scopeKind: "organization",
          scopeRef: null,
          createdAt: new Date("2026-01-01"),
          revokedAt: null,
        },
      ];
      const repo = createFakeRepo(roles);
      const env = createFakeEnv();
      const req = makeRequest({ subject: { type: "user", id: SUBJECT_ID }, orgId: ORG_ID });

      const res = await handleAuthorizationContext(req, env, "req-1", { repo });
      expect(res.status).toBe(200);

      const json = await res.json() as { data: { memberships: unknown[] } };
      expect(json.data.memberships).toHaveLength(2);
      expect(json.data.memberships[0]).toEqual({
        kind: "role_assignment",
        role: "admin",
        scope: { kind: "organization", orgId: ORG_ID },
      });
      // DP-264: an admin is never limited by grants (AccessResolver::memberGrants() null).
      expect(json.data.memberships[1]).toEqual({ kind: "access_grants", scope: { kind: "access", orgId: ORG_ID }, grants: null });
    });

    describe("DP-264: the access_grants fact (AccessResolver::memberGrants())", () => {
      const member = (role: string): RoleAssignment[] => [
        { id: "ra-m", orgId: ORG_ID, subjectId: SUBJECT_ID, subjectType: "user", role, scopeKind: "organization", scopeRef: null, createdAt: new Date("2026-01-01"), revokedAt: null },
      ];
      async function facts(roles: RoleAssignment[], stored: unknown) {
        const asked: Array<[string, string]> = [];
        const res = await handleAuthorizationContext(makeRequest({ subject: { type: "user", id: SUBJECT_ID }, orgId: ORG_ID }), createFakeEnv(), "req-g", {
          repo: createFakeRepo(roles),
          memberAccess: async (orgId, subjectId) => {
            asked.push([orgId, subjectId]);
            return stored;
          },
        });
        return { asked, memberships: ((await res.json()) as { data: { memberships: Array<Record<string, unknown>> } }).data.memberships };
      }

      it("gives a member without stored grants the default: team-wide read", async () => {
        const { memberships, asked } = await facts(member("builder"), null);
        expect(asked).toEqual([[ORG_ID, SUBJECT_ID]]);
        expect(memberships[1]).toEqual({ kind: "access_grants", scope: { kind: "access", orgId: ORG_ID }, grants: [{ scope: "team", uuid: null, levels: ["read"] }] });
      });

      it("gives a member (builder or viewer) its stored grants, dropping invalid ones", async () => {
        const stored = [
          { scope: "project", uuid: "p-1", levels: ["read", "deploy"] },
          { scope: "environment", levels: ["read"] },
          { scope: "galaxy", uuid: "x", levels: ["read"] },
          { scope: "resource", uuid: "r-1", levels: ["write", "nope"] },
        ];
        for (const role of ["builder", "viewer"]) {
          const { memberships } = await facts(member(role), stored);
          expect(memberships[1]!.grants).toEqual([
            { scope: "project", uuid: "p-1", levels: ["read", "deploy"] },
            { scope: "resource", uuid: "r-1", levels: ["write"] },
          ]);
        }
      });

      it("gives an owner or admin no limits, whatever is stored", async () => {
        for (const role of ["owner", "admin"]) expect((await facts(member(role), [{ scope: "project", uuid: "p-1", levels: ["read"] }])).memberships[1]!.grants).toBeNull();
      });

      it("adds no fact for a subject without an org role", async () => {
        expect((await facts([], null)).memberships).toEqual([]);
      });
    });

    it("returns project-scoped membership facts with scopeRef as projectId", async () => {
      const projectRef = "prj-uuid-123";
      const roles: RoleAssignment[] = [
        {
          id: "ra-002",
          orgId: ORG_ID,
          subjectId: SUBJECT_ID,
          subjectType: "user",
          role: "project_builder",
          scopeKind: "project",
          scopeRef: projectRef,
          createdAt: new Date("2026-01-01"),
          revokedAt: null,
        },
      ];
      const repo = createFakeRepo(roles);
      const env = createFakeEnv();
      const req = makeRequest({ subject: { type: "user", id: SUBJECT_ID }, orgId: ORG_ID });

      const res = await handleAuthorizationContext(req, env, "req-2", { repo });
      expect(res.status).toBe(200);

      const json = await res.json() as { data: { memberships: unknown[] } };
      expect(json.data.memberships).toHaveLength(1);
      expect(json.data.memberships[0]).toEqual({
        kind: "role_assignment",
        role: "project_builder",
        scope: { kind: "project", orgId: ORG_ID, projectId: projectRef },
      });
    });

    it("returns empty memberships when no role assignments exist", async () => {
      const repo = createFakeRepo([]);
      const env = createFakeEnv();
      const req = makeRequest({ subject: { type: "user", id: SUBJECT_ID }, orgId: ORG_ID });

      const res = await handleAuthorizationContext(req, env, "req-3", { repo });
      expect(res.status).toBe(200);

      const json = await res.json() as { data: { memberships: unknown[] } };
      expect(json.data.memberships).toHaveLength(0);
    });

    it("response does not include raw role-assignment IDs or member IDs", async () => {
      const roles: RoleAssignment[] = [
        {
          id: "ra-secret-id",
          orgId: ORG_ID,
          subjectId: SUBJECT_ID,
          subjectType: "user",
          role: "owner",
          scopeKind: "organization",
          scopeRef: null,
          createdAt: new Date("2026-01-01"),
          revokedAt: null,
        },
      ];
      const repo = createFakeRepo(roles);
      const env = createFakeEnv();
      const req = makeRequest({ subject: { type: "user", id: SUBJECT_ID }, orgId: ORG_ID });

      const res = await handleAuthorizationContext(req, env, "req-4", { repo });
      const text = await res.text();
      expect(text).not.toContain("ra-secret-id");
      expect(text).not.toContain("subjectId");
    });
  });

  describe("validation failures", () => {
    it("returns 422 for invalid JSON body", async () => {
      const env = createFakeEnv();
      const repo = createFakeRepo();
      const req = makeInvalidJsonRequest();

      const res = await handleAuthorizationContext(req, env, "req-5", { repo });
      expect(res.status).toBe(422);

      const json = await res.json() as { error: { code: string } };
      expect(json.error.code).toBe("validation_failed");
    });

    it("returns 422 when subject is missing", async () => {
      const env = createFakeEnv();
      const repo = createFakeRepo();
      const req = makeRequest({ orgId: ORG_ID });

      const res = await handleAuthorizationContext(req, env, "req-6", { repo });
      expect(res.status).toBe(422);
    });

    it("returns 422 when subject.type is invalid", async () => {
      const env = createFakeEnv();
      const repo = createFakeRepo();
      const req = makeRequest({ subject: { type: "invalid", id: "x" }, orgId: ORG_ID });

      const res = await handleAuthorizationContext(req, env, "req-7", { repo });
      expect(res.status).toBe(422);
    });

    it("returns 422 when subject.id is empty", async () => {
      const env = createFakeEnv();
      const repo = createFakeRepo();
      const req = makeRequest({ subject: { type: "user", id: "" }, orgId: ORG_ID });

      const res = await handleAuthorizationContext(req, env, "req-8", { repo });
      expect(res.status).toBe(422);
    });

    it("returns 422 when orgId is missing", async () => {
      const env = createFakeEnv();
      const repo = createFakeRepo();
      const req = makeRequest({ subject: { type: "user", id: "usr_1" } });

      const res = await handleAuthorizationContext(req, env, "req-9", { repo });
      expect(res.status).toBe(422);
    });

    it("returns 422 when orgId is empty string", async () => {
      const env = createFakeEnv();
      const repo = createFakeRepo();
      const req = makeRequest({ subject: { type: "user", id: "usr_1" }, orgId: "" });

      const res = await handleAuthorizationContext(req, env, "req-10", { repo });
      expect(res.status).toBe(422);
    });
  });

  describe("unsupported method handling", () => {
    it("returns 405 for GET method on internal route", async () => {
      const { route } = await import("@membership-worker/router");
      const env = createFakeEnv();
      const req = new Request("http://membership-worker/v1/internal/membership/authorization-context", {
        method: "GET",
      });

      const res = await route(req, env);
      expect(res.status).toBe(405);

      const json = await res.json() as { error: { code: string } };
      expect(json.error.code).toBe("unsupported");
    });
  });

  describe("missing DB binding", () => {
    it("returns 503 when PLATFORM_DB is missing", async () => {
      const env: Env = { ENVIRONMENT: "test" };
      const req = makeRequest({ subject: { type: "user", id: "usr_1" }, orgId: ORG_ID });

      const res = await handleAuthorizationContext(req, env, "req-11");
      expect(res.status).toBe(503);

      const json = await res.json() as { error: { code: string } };
      expect(json.error.code).toBe("internal_error");
    });
  });

  describe("repository failure", () => {
    it("returns 500 when repository fails", async () => {
      const failRepo: MembershipRepository = {
        ...createFakeRepo(),
        async listRoleAssignments() {
          return { ok: false, error: { kind: "internal" as const, message: "db error" } };
        },
      };
      const env = createFakeEnv();
      const req = makeRequest({ subject: { type: "user", id: SUBJECT_ID }, orgId: ORG_ID });

      const res = await handleAuthorizationContext(req, env, "req-12", { repo: failRepo });
      expect(res.status).toBe(500);

      const json = await res.json() as { error: { code: string } };
      expect(json.error.code).toBe("internal_error");
    });
  });
});

describe("membership-facts: mapRoleAssignmentsToFacts", () => {
  it("maps organization-scoped assignments", () => {
    const assignments: RoleAssignment[] = [
      {
        id: "ra-1",
        orgId: "org-1",
        subjectId: "usr-1",
        subjectType: "user",
        role: "admin",
        scopeKind: "organization",
        scopeRef: null,
        createdAt: new Date(),
        revokedAt: null,
      },
    ];
    const facts = mapRoleAssignmentsToFacts("org-1", assignments);
    expect(facts).toEqual([
      { kind: "role_assignment", role: "admin", scope: { kind: "organization", orgId: "org-1" } },
    ]);
  });

  it("maps project-scoped assignments using scopeRef as projectId", () => {
    const assignments: RoleAssignment[] = [
      {
        id: "ra-2",
        orgId: "org-1",
        subjectId: "usr-1",
        subjectType: "user",
        role: "project_viewer",
        scopeKind: "project",
        scopeRef: "prj-uuid-1",
        createdAt: new Date(),
        revokedAt: null,
      },
    ];
    const facts = mapRoleAssignmentsToFacts("org-1", assignments);
    expect(facts).toEqual([
      { kind: "role_assignment", role: "project_viewer", scope: { kind: "project", orgId: "org-1", projectId: "prj-uuid-1" } },
    ]);
  });

  it("maps project scopeKind with null scopeRef as project-scoped without projectId", () => {
    const assignments: RoleAssignment[] = [
      {
        id: "ra-3",
        orgId: "org-1",
        subjectId: "usr-1",
        subjectType: "user",
        role: "builder",
        scopeKind: "project",
        scopeRef: null,
        createdAt: new Date(),
        revokedAt: null,
      },
    ];
    const facts = mapRoleAssignmentsToFacts("org-1", assignments);
    expect(facts[0]!.scope.kind).toBe("project");
    expect(facts[0]!.scope.projectId).toBeUndefined();
  });
});
