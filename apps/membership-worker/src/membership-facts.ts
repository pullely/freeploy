import type { MembershipFact, TenancyRole, RoleScopeKind, AccessGrant } from "@saas/contracts/policy";
import { accessGrantsFact, effectiveMemberGrants, type AccessGrantsFact } from "@saas/contracts/policy";
import type { RoleAssignment } from "@saas/db/membership";

export function mapRoleAssignmentsToFacts(orgId: string, assignments: RoleAssignment[]): MembershipFact[] {
  return assignments.map((ra) => {
    const scope: MembershipFact["scope"] =
      ra.scopeKind === "project"
        ? { kind: "project" as RoleScopeKind, orgId, ...(ra.scopeRef ? { projectId: ra.scopeRef } : {}) }
        : { kind: "organization" as RoleScopeKind, orgId };
    return { kind: "role_assignment" as const, role: ra.role as TenancyRole, scope };
  });
}

/**
 * DP-264: AccessResolver::memberGrants() — the grants that limit a subject in an org: null for an owner or admin (no
 * limits), the stored grants of a member, or the default (team-wide Read) when none are stored. Undefined when the
 * subject has no org role there (no fact is added: nothing is granted anyway).
 */
export function memberAccessGrants(assignments: readonly RoleAssignment[], storedAccess: unknown): AccessGrant[] | null | undefined {
  const orgRoles = assignments.filter((ra) => ra.scopeKind === "organization").map((ra) => ra.role);
  if (orgRoles.length === 0) return undefined;
  if (orgRoles.includes("owner") || orgRoles.includes("admin")) return null;
  return effectiveMemberGrants(storedAccess);
}

/** The role facts, then the access_grants fact when the subject has an org role. */
export function authorizationFacts(orgId: string, assignments: RoleAssignment[], storedAccess: unknown): Array<MembershipFact | AccessGrantsFact> {
  const facts: Array<MembershipFact | AccessGrantsFact> = mapRoleAssignmentsToFacts(orgId, assignments);
  const grants = memberAccessGrants(assignments, storedAccess);
  if (grants !== undefined) facts.push(accessGrantsFact(orgId, grants));
  return facts;
}
