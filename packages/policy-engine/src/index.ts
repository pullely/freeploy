import type {
  AuthorizationRequest,
  AuthorizationResponse,
  EffectivePermissionsRequest,
  EffectivePermissionsResponse,
  EffectivePermission,
  RoleAssignmentValidationRequest,
  RoleAssignmentValidationResponse,
  MembershipFact,
  OrganizationRole,
  ProjectRole,
} from "@saas/contracts/policy";

export { POLICY_VERSION } from "@saas/contracts/policy";
import { POLICY_VERSION, contextAccessGrants, grantsAllowTeamWide } from "@saas/contracts/policy";

// The deploy console's roles follow Coolify's (coollabsio/coolify@91b7e3e:app/Policies/**, App\Enums\Role):
// Coolify's owner and admin are Freeploy's owner and admin, and Coolify's member is Freeploy's builder.
// A Coolify member has the default grants (team-wide Read): it reads and changes nothing (DP-69). The
// ability-by-ability comparison with Coolify's own policies is tests/policy-engine/src/role-matrix.test.ts.
const ORG_ROLE_PERMISSIONS: Record<OrganizationRole, readonly string[]> = {
  owner: [
    "deploy.resource.read",
    "deploy.resource.write",
    "deploy.team.read",
    // TeamPolicy::delete: the owner's alone (DP-75, the team's Danger Zone).
    "organization.delete",
    "organization.read",
    "organization.settings.update",
    "organization.invitation.create",
    "organization.invitation.list",
    "organization.invitation.revoke",
    "organization.member.list",
    "organization.member.remove",
    "organization.member.update_role",
    "organization.service_principal.binding.create",
    "organization.service_principal.binding.list",
    "organization.service_principal.binding.revoke",
    "organization.api_key.create",
    "organization.api_key.list",
    "organization.api_key.revoke",
    "project.create",
    "project.list",
    "project.read",
    "project.update",
    "project.delete",
    "environment.create",
    "environment.read",
    "environment.update",
    "environment.delete",
    "audit.read",
    "billing.read",
    "billing.manage",
    "organization.config.read",
    "organization.config.write",
    "organization.webhook.read",
    "organization.webhook.write",
    "project.config.read",
    "project.config.write",
    "project.webhook.read",
    "project.webhook.write",
    "organization.metering.read",
    "organization.metering.write",
    "organization.integration.read",
    "organization.integration.connect",
    "organization.integration.manage",
    "organization.integration.token.issue",
    "project.repo_link.write",
  ],
  admin: [
    "deploy.resource.read",
    "deploy.resource.write",
    "deploy.team.read",
    "organization.read",
    "organization.settings.update",
    "organization.invitation.create",
    "organization.invitation.list",
    "organization.invitation.revoke",
    "organization.member.list",
    "organization.member.remove",
    "organization.member.update_role",
    "organization.service_principal.binding.create",
    "organization.service_principal.binding.list",
    "organization.service_principal.binding.revoke",
    "organization.api_key.create",
    "organization.api_key.list",
    "organization.api_key.revoke",
    "project.create",
    "project.list",
    "project.read",
    "project.update",
    "project.delete",
    "environment.create",
    "environment.read",
    "environment.update",
    "environment.delete",
    "audit.read",
    "organization.config.read",
    "organization.config.write",
    "organization.webhook.read",
    "organization.webhook.write",
    "project.config.read",
    "project.config.write",
    "project.webhook.read",
    "project.webhook.write",
    "organization.metering.read",
    "organization.metering.write",
    "organization.integration.read",
    "organization.integration.connect",
    "organization.integration.manage",
    "organization.integration.token.issue",
    "project.repo_link.write",
  ],
  builder: [
    // Coolify's member: it reads the deploy console and changes nothing (no deploy.resource.write, DP-69).
    "deploy.resource.read",
    "deploy.team.read",
    "organization.read",
    "project.create",
    "project.list",
    "project.read",
    "project.update",
    "environment.create",
    "environment.read",
    "environment.update",
    "organization.config.read",
    "organization.webhook.read",
    "project.config.read",
    "project.webhook.read",
    "organization.metering.read",
    "organization.integration.read",
  ],
  viewer: [
    "deploy.resource.read",
    "deploy.team.read",
    "organization.read",
    "project.list",
    "project.read",
    "environment.read",
    "organization.config.read",
    "organization.webhook.read",
    "project.config.read",
    "project.webhook.read",
    "organization.metering.read",
    "organization.integration.read",
  ],
  billing_admin: [
    "organization.read",
    "billing.read",
    "billing.manage",
  ],
};

const PROJECT_ROLE_PERMISSIONS: Record<ProjectRole, readonly string[]> = {
  project_admin: [
    "project.repo_link.write",
    "project.read",
    "project.update",
    "project.delete",
    "environment.create",
    "environment.read",
    "environment.update",
    "environment.delete",
    "organization.api_key.create",
    "organization.api_key.list",
    "organization.api_key.revoke",
    "project.config.read",
    "project.config.write",
    "project.webhook.read",
    "project.webhook.write",
  ],
  project_builder: [
    "project.read",
    "project.update",
    "environment.create",
    "environment.read",
    "environment.update",
    "project.config.read",
    "project.webhook.read",
  ],
  project_viewer: [
    "project.read",
    "environment.read",
    "project.config.read",
    "project.webhook.read",
  ],
};

const VALID_ORG_ROLES: ReadonlySet<string> = new Set([
  "owner",
  "admin",
  "builder",
  "viewer",
  "billing_admin",
]);

const VALID_PROJECT_ROLES: ReadonlySet<string> = new Set([
  "project_admin",
  "project_builder",
  "project_viewer",
]);

const PROJECT_SCOPED_ACTIONS: ReadonlySet<string> = new Set([
  "project.repo_link.write",
  "project.read",
  "project.update",
  "project.delete",
  "environment.create",
  "environment.read",
  "environment.update",
  "environment.delete",
  "project.config.read",
  "project.config.write",
]);

// Actions that project roles can authorize when a projectId narrows the request.
// Unlike PROJECT_SCOPED_ACTIONS, these do NOT require projectId — they are org-level
// actions that project-admin can perform only when explicitly scoped to their project.
const PROJECT_GRANTABLE_ACTIONS: ReadonlySet<string> = new Set([
  "organization.api_key.create",
  "organization.api_key.list",
  "organization.api_key.revoke",
]);

const ALL_KNOWN_ACTIONS: ReadonlySet<string> = new Set([
  "organization.read",
  "organization.settings.update",
  "organization.invitation.create",
  "organization.invitation.list",
  "organization.invitation.revoke",
  "organization.member.list",
  "organization.member.remove",
  "organization.member.update_role",
  "organization.service_principal.binding.create",
  "organization.service_principal.binding.list",
  "organization.service_principal.binding.revoke",
  "organization.api_key.create",
  "organization.api_key.list",
  "organization.api_key.revoke",
  "project.create",
  "project.list",
  "project.read",
  "project.update",
  "project.delete",
  "environment.create",
  "environment.read",
  "environment.update",
  "environment.delete",
  "audit.read",
  "billing.read",
  "billing.manage",
  "organization.config.read",
  "organization.config.write",
  "organization.webhook.read",
  "organization.webhook.write",
  "project.config.read",
  "project.config.write",
  "project.webhook.read",
  "project.webhook.write",
  "organization.metering.read",
  "organization.metering.write",
  "organization.integration.read",
  "organization.integration.connect",
  "organization.integration.manage",
  "organization.integration.token.issue",
  "project.repo_link.write",
  // Freeploy's deploy console (freeploy-coolify-parity DP2). Granted to roles
  // above; an action missing here is denied as unknown_action before any
  // role is consulted (DP-40).
  "deploy.resource.read",
  "deploy.resource.write",
  // The team pages (DP-69): the team, its members and its pending invitations as every member of the
  // team sees them (Coolify's TeamPolicy::view). Changing them asks organization.settings.update,
  // organization.member.update_role / remove and organization.invitation.*, Coolify's team admins.
  "deploy.team.read",
  // Deleting the team (DP-75, Coolify's TeamPolicy::delete and Team\DangerZone): its owners only.
  "organization.delete",
]);

// DP-264: a member's access grants (coollabsio/coolify@91b7e3e:app/Services/Access/AccessResolver.php). Owners and
// admins have no limits; Freeploy's member roles — builder (Coolify's member) and viewer, ranked as one — have the
// grants of their access_grants fact (the default, team-wide Read, when the context carries none). The actions
// below need the grants to cover the whole team with Read: TeamPolicy::view's allowsTeamWide(Read), which the
// team pages ask, and EnsureTeamWideAccess, which deploy-core-worker asks with the same action before a team-level
// page (servers, keys, sources, notifications, storages, …). What a member sees inside projects is not decided
// here: deploy-core-worker confines its queries to the granted projects, environments and resources (row-level
// security, packages/db/src/deploy/access-grants.ts). A grant never gives a member more than its role.
const GRANT_LIMITED_ROLES: ReadonlySet<string> = new Set(["builder", "viewer"]);
const TEAM_WIDE_READ_ACTIONS: ReadonlySet<string> = new Set(["deploy.team.read"]);

function isOrgRole(role: string): role is OrganizationRole {
  return VALID_ORG_ROLES.has(role);
}

function isProjectRole(role: string): role is ProjectRole {
  return VALID_PROJECT_ROLES.has(role);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object";
}

function isRoleAssignmentFact(fact: unknown): fact is MembershipFact {
  if (!isRecord(fact)) return false;
  if (fact.kind !== "role_assignment" || typeof fact.role !== "string") return false;
  if (!isRecord(fact.scope)) return false;
  return typeof fact.scope.kind === "string" && typeof fact.scope.orgId === "string";
}

function buildScope(orgId: string, projectId?: string): { orgId: string; projectId?: string } {
  if (typeof projectId === "string" && projectId.length > 0) return { orgId, projectId };
  return { orgId };
}

function deny(reason: string, orgId: string, projectId?: string): AuthorizationResponse {
  return { allow: false, reason, policyVersion: POLICY_VERSION, derivedScope: buildScope(orgId, projectId) };
}

function allow(reason: string, orgId: string, projectId?: string): AuthorizationResponse {
  return { allow: true, reason, policyVersion: POLICY_VERSION, derivedScope: buildScope(orgId, projectId) };
}

// ── The platform operator (freeploy-coolify-parity DP12) ─────────────────────
//
// Coolify's instance-level pages (/settings/*, /admin, Team → Admin View) belong to its instance admin
// (isInstanceAdmin(): a member of the root team) and, for /admin, to the root user. In a hosted,
// multi-tenant Freeploy no customer org is that: these actions are the platform operator's alone. No
// org or project role grants them, and no fact a caller sends does either — a request's memberships
// are ignored for them. The operators are named by the deployment (policy-worker's PLATFORM_OPERATORS,
// user ids `usr_…`), never by data a tenant can write; an API key or any other non-user subject is never
// one. An organization owner — and so a Coolify API token with the `root` ability, which acts as its
// user's owner role — is denied like every other member (tests/policy-engine/src/platform.test.ts).
export const PLATFORM_ACTIONS: ReadonlySet<string> = new Set([
  // /settings and /settings/advanced (Settings\Index, Settings\Advanced): read the platform settings.
  "platform.settings.read",
  // Their instantSave() and submit().
  "platform.settings.update",
  // /admin (Admin\Index) and /team/admin (Team\AdminView): every user and team, read only.
  "platform.admin.read",
]);

/** The resource every platform action names: the platform, not an org. */
export const PLATFORM_RESOURCE = { kind: "platform", orgId: "platform" } as const;

/** PLATFORM_OPERATORS as policy-worker holds it: user ids (`usr_` and 32 hex digits) separated by commas or white space. */
export function parsePlatformOperators(value: string | undefined | null): ReadonlySet<string> {
  return new Set(
    (value ?? "")
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter((s) => /^usr_[0-9a-f]{32}$/.test(s)),
  );
}

/**
 * A platform action: allowed only for a user subject the deployment names as an operator.
 * `operators` is policy-worker's PLATFORM_OPERATORS; empty (unset) means nobody is an operator.
 */
export function authorizePlatform(
  input: Pick<AuthorizationRequest, "subject" | "action" | "resource">,
  operators: ReadonlySet<string>,
): AuthorizationResponse {
  const derivedScope = { orgId: PLATFORM_RESOURCE.orgId };
  const no = (reason: string): AuthorizationResponse => ({ allow: false, reason, policyVersion: POLICY_VERSION, derivedScope });
  if (!PLATFORM_ACTIONS.has(input.action)) return no("unknown_action");
  if (input.resource.kind !== PLATFORM_RESOURCE.kind || input.resource.orgId !== PLATFORM_RESOURCE.orgId) return no("invalid_scope");
  if (input.subject.type !== "user" || !operators.has(input.subject.id)) return no("platform_operator_required");
  return { allow: true, reason: "platform_operator", policyVersion: POLICY_VERSION, derivedScope };
}

export function authorize(input: AuthorizationRequest): AuthorizationResponse {
  const { action, resource, context } = input;
  const orgId = resource.orgId;
  const projectId = typeof resource.projectId === "string" ? resource.projectId : undefined;

  if (!orgId) {
    return deny("invalid_scope", "");
  }

  // A platform action is never decided by roles: authorizePlatform decides it, from the operators.
  if (PLATFORM_ACTIONS.has(action)) {
    return deny("platform_operator_required", orgId, projectId);
  }

  if (!ALL_KNOWN_ACTIONS.has(action)) {
    return deny("unknown_action", orgId, projectId);
  }

  if (PROJECT_SCOPED_ACTIONS.has(action) && !projectId) {
    return deny("invalid_scope", orgId);
  }

  const relevantFacts = context.memberships.filter(isRoleAssignmentFact).filter(
    (f) => f.scope.orgId === orgId,
  );

  if (relevantFacts.length === 0) {
    return deny("no_matching_role", orgId, projectId);
  }

  // DP-264: a member whose grants do not cover the whole team (an owner's or admin's role is never limited).
  if (
    TEAM_WIDE_READ_ACTIONS.has(action) &&
    !relevantFacts.some((f) => f.scope.kind === "organization" && (f.role === "owner" || f.role === "admin")) &&
    relevantFacts.some((f) => f.scope.kind === "organization" && GRANT_LIMITED_ROLES.has(f.role)) &&
    !grantsAllowTeamWide(contextAccessGrants(context.memberships, orgId), "read")
  ) {
    return deny("access_limited", orgId, projectId);
  }

  for (const fact of relevantFacts) {
    if (fact.scope.kind === "organization" && isOrgRole(fact.role)) {
      const permissions = ORG_ROLE_PERMISSIONS[fact.role];
      if (permissions.includes(action)) {
        if (PROJECT_SCOPED_ACTIONS.has(action) && projectId) {
          return allow(`org_${fact.role}`, orgId, projectId);
        }
        if (!PROJECT_SCOPED_ACTIONS.has(action) || !projectId) {
          return allow(`org_${fact.role}`, orgId, projectId);
        }
      }
    }

    if (
      fact.scope.kind === "project" &&
      isProjectRole(fact.role) &&
      (PROJECT_SCOPED_ACTIONS.has(action) || PROJECT_GRANTABLE_ACTIONS.has(action))
    ) {
      if (!projectId || fact.scope.projectId !== projectId) {
        continue;
      }
      const permissions = PROJECT_ROLE_PERMISSIONS[fact.role];
      if (permissions.includes(action)) {
        return allow(fact.role, orgId, projectId);
      }
    }
  }

  return deny("no_matching_role", orgId, projectId);
}

export function listEffectivePermissions(
  input: EffectivePermissionsRequest,
): EffectivePermissionsResponse {
  const { resource, context } = input;
  const orgId = resource.orgId;
  const projectId = resource.projectId;

  const permissions: EffectivePermission[] = [];
  const seen = new Set<string>();

  for (const action of ALL_KNOWN_ACTIONS) {
    if (seen.has(action)) continue;

    const result = authorize({
      subject: input.subject,
      action,
      resource,
      context,
    });

    seen.add(action);
    permissions.push({
      action,
      allow: result.allow,
      reason: result.reason,
    });
  }

  return {
    permissions,
    policyVersion: POLICY_VERSION,
    derivedScope: buildScope(orgId, projectId),
  };
}

export function validateRoleAssignment(
  input: RoleAssignmentValidationRequest,
): RoleAssignmentValidationResponse {
  const { role, scope } = input;

  if (typeof scope.orgId !== "string" || scope.orgId.length === 0) {
    return { valid: false, reason: "missing_org_id", policyVersion: POLICY_VERSION };
  }

  if (scope.kind === "organization") {
    if (!VALID_ORG_ROLES.has(role)) {
      return { valid: false, reason: "invalid_role_for_scope", policyVersion: POLICY_VERSION };
    }
    return { valid: true, reason: "valid_org_role", policyVersion: POLICY_VERSION };
  }

  if (scope.kind === "project") {
    if (typeof scope.projectId !== "string" || scope.projectId.length === 0) {
      return { valid: false, reason: "missing_project_id", policyVersion: POLICY_VERSION };
    }
    if (!VALID_PROJECT_ROLES.has(role)) {
      return { valid: false, reason: "invalid_role_for_scope", policyVersion: POLICY_VERSION };
    }
    return { valid: true, reason: "valid_project_role", policyVersion: POLICY_VERSION };
  }

  return { valid: false, reason: "unknown_scope_kind", policyVersion: POLICY_VERSION };
}
