// Derived from coollabsio/coolify@91b7e3e:app/Enums/{AccessLevel,AccessScope}.php,
// app/Services/Access/{Grant,AccessGrants,AccessResolver}.php and app/Livewire/Team/Member/Access.php
// (presetGrants, summary) (Apache-2.0), modified.
//
// A member's access grants (DP-264): a scope (the whole team, a project, an environment or one resource) and
// the levels it gives there. Stored as JSON on membership.organization_members.access (Coolify's
// team_user.access); a member without stored grants has the default, team-wide Read. Owners and admins have no
// grants: nothing limits them. The grants travel to policy-worker and deploy-core-worker as one membership fact
// (`access_grants`) of membership-worker's authorization context.

export const ACCESS_LEVELS = ["read", "read:sensitive", "deploy", "write", "delete", "root"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

export const ACCESS_SCOPES = ["team", "project", "environment", "resource"] as const;
export type AccessScope = (typeof ACCESS_SCOPES)[number];

/** One grant. `uuid` is null for the team scope (Grant::fromArray). */
export interface AccessGrant {
  scope: AccessScope;
  uuid: string | null;
  levels: AccessLevel[];
}

/**
 * The membership fact that carries a subject's grants in one org. `grants` null: the subject is not limited
 * (an owner or admin, Coolify's memberGrants() null). Absent from a context: the default grants apply.
 */
export interface AccessGrantsFact {
  kind: "access_grants";
  /** Not a role scope ("access"): readers of role facts that filter on scope.kind pass over it. */
  scope: { kind: "access"; orgId: string };
  grants: AccessGrant[] | null;
}

/** AccessLevel::includes(): the levels a grant of this level also gives. */
export function accessLevelIncludes(level: AccessLevel): AccessLevel[] {
  switch (level) {
    case "root":
      return [...ACCESS_LEVELS];
    case "write":
      return ["write", "deploy", "read:sensitive", "read"];
    case "delete":
      return ["delete", "read"];
    case "deploy":
      return ["deploy", "read"];
    case "read:sensitive":
      return ["read:sensitive", "read"];
    case "read":
      return ["read"];
  }
}

/** AccessLevel::label(). */
export const ACCESS_LEVEL_LABELS: Record<AccessLevel, string> = {
  read: "Read",
  "read:sensitive": "Read secrets",
  deploy: "Deploy",
  write: "Write",
  delete: "Delete",
  root: "Full access",
};

/** AccessLevel::description(). */
export const ACCESS_LEVEL_DESCRIPTIONS: Record<AccessLevel, string> = {
  read: "See resources, logs, and settings. Secrets stay hidden.",
  "read:sensitive": "Also see environment variables and other secrets.",
  deploy: "Deploy, start, stop, and restart.",
  write: "Change settings and create resources.",
  delete: "Delete resources.",
  root: "Every level, with no limits.",
};

/** AccessLevel::parseMany(): known levels, in order of first appearance, without repeats. */
export function parseAccessLevels(values: unknown): AccessLevel[] {
  if (!Array.isArray(values)) return [];
  const levels: AccessLevel[] = [];
  for (const value of values) {
    const level = String(value) as AccessLevel;
    if ((ACCESS_LEVELS as readonly string[]).includes(level) && !levels.includes(level)) levels.push(level);
  }
  return levels;
}

/** Grant::fromArray(): null for an unknown scope, or a scope below the team without a uuid. */
export function parseAccessGrant(data: unknown): AccessGrant | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  const scope = String(d.scope ?? "") as AccessScope;
  if (!(ACCESS_SCOPES as readonly string[]).includes(scope)) return null;
  const uuid = scope === "team" ? null : d.uuid ?? null;
  if (scope !== "team" && (typeof uuid !== "string" || uuid === "")) return null;
  return { scope, uuid: uuid as string | null, levels: parseAccessLevels(d.levels) };
}

/** Grant::listFrom(): the valid grants of a stored value (a JSON string or an array); others are dropped. */
export function parseAccessGrants(stored: unknown): AccessGrant[] {
  let value = stored;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const grants: AccessGrant[] = [];
  for (const item of value) {
    const grant = parseAccessGrant(item);
    if (grant) grants.push(grant);
  }
  return grants;
}

/** AccessResolver::defaultMemberGrants(): a member without stored grants reads the whole team. */
export function defaultMemberGrants(): AccessGrant[] {
  return [{ scope: "team", uuid: null, levels: ["read"] }];
}

/** A member's grants as they apply: the stored ones, or the default when none are stored (null). */
export function effectiveMemberGrants(stored: unknown): AccessGrant[] {
  return stored === null || stored === undefined ? defaultMemberGrants() : parseAccessGrants(stored);
}

/** AccessGrants::coversWholeTeam(): a team-wide grant with at least one level. Null grants: not limited. */
export function grantsCoverWholeTeam(grants: readonly AccessGrant[] | null): boolean {
  if (grants === null) return true;
  return grants.some((g) => g.scope === "team" && g.levels.length > 0);
}

/** AccessGrants::allows($level) without a target: the level on the whole team (allowsTeamWide()). */
export function grantsAllowTeamWide(grants: readonly AccessGrant[] | null, level: AccessLevel): boolean {
  if (grants === null) return true;
  return grants.some((g) => g.scope === "team" && g.levels.some((l) => accessLevelIncludes(l).includes(level)));
}

/** The access_grants fact of an org among a context's memberships, or undefined when there is none. */
export function findAccessGrantsFact(memberships: readonly unknown[], orgId: string): AccessGrantsFact | undefined {
  for (const fact of memberships) {
    if (!fact || typeof fact !== "object") continue;
    const f = fact as Record<string, unknown>;
    if (f.kind !== "access_grants") continue;
    const scope = f.scope as Record<string, unknown> | undefined;
    if (!scope || scope.orgId !== orgId) continue;
    return { kind: "access_grants", scope: { kind: "access", orgId }, grants: f.grants === null ? null : parseAccessGrants(f.grants) };
  }
  return undefined;
}

/** The grants that apply to a context in an org: the fact's, or the default grants when it carries none. */
export function contextAccessGrants(memberships: readonly unknown[], orgId: string): AccessGrant[] | null {
  const fact = findAccessGrantsFact(memberships, orgId);
  return fact ? fact.grants : defaultMemberGrants();
}

/** Access::presetGrants(): the editor's presets; the developer preset needs a project uuid. */
export function presetAccessGrants(preset: string, projectUuid?: string | null): AccessGrant[] | null {
  switch (preset) {
    case "viewer":
      return [{ scope: "team", uuid: null, levels: ["read"] }];
    case "developer":
      return projectUuid ? [{ scope: "project", uuid: projectUuid, levels: ["write", "deploy"] }] : null;
    case "operator":
      return [{ scope: "team", uuid: null, levels: ["write", "deploy", "delete"] }];
    case "full":
      return [{ scope: "team", uuid: null, levels: ["root"] }];
    default:
      return null;
  }
}

/** Access::summary(): the members list's short description of a member's stored access. */
export function accessSummary(stored: unknown): string {
  if (stored === null || stored === undefined) return "Team-wide read (default)";
  const grants = parseAccessGrants(stored).filter((g) => g.levels.length > 0);
  if (grants.length === 0) return "No access";
  const parts: string[] = [];
  for (const g of grants) {
    if (g.scope === "team") parts.push("Team: " + g.levels.map((l) => ACCESS_LEVEL_LABELS[l].toLowerCase()).join(", "));
  }
  for (const scope of ["project", "environment", "resource"] as const) {
    const n = grants.filter((g) => g.scope === scope).length;
    if (n > 0) parts.push(`${n} ${n === 1 ? scope : `${scope}s`}`);
  }
  return parts.join(" + ");
}

/** The fact membership-worker adds to an authorization context (after the role facts). */
export function accessGrantsFact(orgId: string, grants: AccessGrant[] | null): AccessGrantsFact {
  return { kind: "access_grants", scope: { kind: "access", orgId }, grants };
}
