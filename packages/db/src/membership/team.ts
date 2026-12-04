// The deploy console's team pages (freeploy-coolify-parity DP10, DP-69): Coolify's team, its members and
// its invitations (app/Models/{Team,TeamInvitation}.php, team_user) are Freeploy's organization, its members
// with their organization roles, and its invitations. These are the queries membership-worker's team
// handler runs, inside one transaction per request. Nothing here decides who may do what: the handler
// does, with policy-worker.
//
// A member's name, email and two-factor state are identity's. They are read here, narrowly (display name,
// email, whether two-factor is confirmed), joined on the member's subject id (`usr_<hex>` of the user's
// id), as the support repository reads identity.users; nothing here writes outside membership.
import type { SqlExecutor } from "../hyperdrive/executor.js";

export interface TeamRecord {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  /** DP-214 (migration 840): Team\Index's listboxes, and the avatar's last change (null without one). */
  isMcpServerEnabled: boolean;
  isBuildServerFallbackEnabled: boolean;
  isTwoFactorRequired: boolean;
  avatarUpdatedAt: Date | null;
}

/** DP-214: Team\Index::submit()'s three settings, saved with the name and description. */
export interface TeamPageChanges {
  isMcpServerEnabled: boolean;
  isBuildServerFallbackEnabled: boolean;
  isTwoFactorRequired: boolean;
}

const TEAM_COLUMNS = `o.id, o.name, o.slug, o.description, o.is_mcp_server_enabled, o.is_build_server_fallback_enabled, o.is_two_factor_required,
       (SELECT a.updated_at FROM membership.team_avatars a WHERE a.org_id = o.id) AS avatar_updated_at`;

function mapTeam(row: Record<string, unknown>): TeamRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    description: (row.description as string | null) ?? null,
    isMcpServerEnabled: row.is_mcp_server_enabled !== false,
    isBuildServerFallbackEnabled: row.is_build_server_fallback_enabled !== false,
    isTwoFactorRequired: row.is_two_factor_required === true,
    avatarUpdatedAt: row.avatar_updated_at ? new Date(row.avatar_updated_at as string) : null,
  };
}

export interface TeamMemberRecord {
  memberId: string;
  subjectId: string;
  subjectType: string;
  /** The member's active organization-scoped roles. */
  roles: string[];
  /** identity.users.display_name, null when the user has none (or is not a user). */
  displayName: string | null;
  email: string | null;
  /** Coolify's two_factor_confirmed_at is filled. */
  twoFactorConfirmed: boolean;
  /** DP-264: team_user.access — the stored grants (JSON), null for the default grants. */
  access: unknown;
  createdAt: Date;
}

export interface TeamInvitationRecord {
  id: string;
  orgId: string;
  email: string;
  role: string;
  status: string;
  /** team_invitations.via (migration 800, DP-200): "link" or "email". */
  via: "link" | "email";
  createdAt: Date;
  expiresAt: Date;
}

export interface NewTeamInvitation {
  id: string;
  orgId: string;
  email: string;
  role: string;
  /** SHA-256 of a random token nobody is given: the team pages' links name the invitation, not a token. */
  tokenHash: string;
  invitedBy: string;
  /** InviteLink::viaLink writes "link", viaEmail "email"; "link" when absent. */
  via?: "link" | "email";
  createdAt: Date;
  expiresAt: Date;
}

const USER_OF_SUBJECT = `LEFT JOIN identity.users u ON 'usr_' || replace(u.id::text, '-', '') = m.subject_id
  LEFT JOIN identity.two_factor tf ON tf.user_id = u.id AND tf.confirmed_at IS NOT NULL`;

const MEMBER_COLUMNS = `m.id AS member_id, m.subject_id, m.subject_type, m.created_at, m.access,
  u.display_name, u.email, (tf.user_id IS NOT NULL) AS two_factor_confirmed,
  COALESCE((SELECT array_agg(ra.role ORDER BY ra.role) FROM membership.role_assignments ra
    WHERE ra.org_id = m.org_id AND ra.subject_id = m.subject_id AND ra.scope_kind = 'organization' AND ra.revoked_at IS NULL), '{}') AS roles`;

function rolesOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  // node-postgres answers a text[] as an array; a driver that does not answers '{a,b}'.
  if (typeof value === "string") return value.replace(/^\{|\}$/g, "").split(",").filter(Boolean);
  return [];
}

function mapMember(row: Record<string, unknown>): TeamMemberRecord {
  return {
    memberId: String(row.member_id),
    subjectId: String(row.subject_id),
    subjectType: String(row.subject_type),
    roles: rolesOf(row.roles),
    displayName: (row.display_name as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    twoFactorConfirmed: row.two_factor_confirmed === true,
    access: jsonValue(row.access),
    createdAt: new Date(row.created_at as string),
  };
}

/** A jsonb value as the driver answers it: parsed already, or JSON text. */
function jsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function mapInvitation(row: Record<string, unknown>): TeamInvitationRecord {
  return {
    id: String(row.id),
    orgId: String(row.org_id),
    email: String(row.email),
    role: String(row.role),
    status: String(row.status),
    via: row.via === "email" ? "email" : "link",
    createdAt: new Date(row.created_at as string),
    expiresAt: new Date(row.expires_at as string),
  };
}

const INVITATION_COLUMNS = "id, org_id, email, role, status, via, created_at, expires_at";

export async function findTeam(ex: SqlExecutor, orgId: string): Promise<TeamRecord | null> {
  const r = await ex.execute<Record<string, unknown>>(`SELECT ${TEAM_COLUMNS} FROM membership.organizations o WHERE o.id = $1 AND o.status = 'active'`, [orgId]);
  const row = r.rows[0];
  return row ? mapTeam(row) : null;
}

/**
 * Team\Index::submit(): the name and description, and (DP-214) the MCP server, build server fallback and two-factor
 * listboxes when given. The slug (the org's URL name) is kept.
 */
export async function updateTeam(ex: SqlExecutor, orgId: string, name: string, description: string | null, now: Date, settings: TeamPageChanges | null = null): Promise<TeamRecord | null> {
  const r = await ex.execute<Record<string, unknown>>(
    `UPDATE membership.organizations o SET name = $2, description = $3, updated_at = $4,
            is_mcp_server_enabled = COALESCE($5, o.is_mcp_server_enabled),
            is_build_server_fallback_enabled = COALESCE($6, o.is_build_server_fallback_enabled),
            is_two_factor_required = COALESCE($7, o.is_two_factor_required)
      WHERE o.id = $1 AND o.status = 'active' RETURNING ${TEAM_COLUMNS}`,
    [orgId, name, description, now.toISOString(), settings?.isMcpServerEnabled ?? null, settings?.isBuildServerFallbackEnabled ?? null, settings?.isTwoFactorRequired ?? null],
  );
  const row = r.rows[0];
  return row ? mapTeam(row) : null;
}

/** DP-214: the team avatar (TeamAvatarStorageService): its image, base64, or null. */
export async function findTeamAvatar(ex: SqlExecutor, orgId: string): Promise<{ contentType: string; data: string; updatedAt: Date } | null> {
  const r = await ex.execute<{ content_type: string; data: string; updated_at: string }>("SELECT content_type, data, updated_at FROM membership.team_avatars WHERE org_id = $1", [orgId]);
  const x = r.rows[0];
  return x ? { contentType: x.content_type, data: x.data, updatedAt: new Date(x.updated_at) } : null;
}

/** DP-214: storeTeam(): the team avatar replaced. */
export async function putTeamAvatar(ex: SqlExecutor, orgId: string, contentType: string, data: string, now: Date): Promise<void> {
  await ex.execute(
    `INSERT INTO membership.team_avatars (org_id, content_type, data, updated_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id) DO UPDATE SET content_type = EXCLUDED.content_type, data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
    [orgId, contentType, data, now.toISOString()],
  );
}

/** DP-214: deleteTeam(): the team avatar removed. */
export async function deleteTeamAvatar(ex: SqlExecutor, orgId: string): Promise<boolean> {
  const r = await ex.execute<{ org_id: string }>("DELETE FROM membership.team_avatars WHERE org_id = $1 RETURNING org_id", [orgId]);
  return r.rows.length > 0;
}

/** DP-107: the team's two settings PATCH /api/v1/team writes, with the org's name and dates (migration 730). */
export interface TeamSettingsRecord {
  id: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
  isBuildServerFallbackEnabled: boolean;
  scanImagesOnNewServers: boolean;
}

export interface TeamSettingsChanges {
  isBuildServerFallbackEnabled?: boolean;
  scanImagesOnNewServers?: boolean;
}

const TEAM_SETTINGS_COLUMNS = "id, name, created_at, updated_at, is_build_server_fallback_enabled, scan_images_on_new_servers";

function mapTeamSettings(row: Record<string, unknown>): TeamSettingsRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    createdAt: new Date(row.created_at as string),
    updatedAt: new Date(row.updated_at as string),
    isBuildServerFallbackEnabled: row.is_build_server_fallback_enabled === true,
    scanImagesOnNewServers: row.scan_images_on_new_servers === true,
  };
}

/**
 * TeamController::update_current_team(): `$team->update($validator->validated())` of the two settings; updated_at moves
 * only when a value changes (Eloquent saves a dirty model only).
 */
export async function updateTeamSettings(ex: SqlExecutor, orgId: string, changes: TeamSettingsChanges, now: Date): Promise<TeamSettingsRecord | null> {
  const fallback = changes.isBuildServerFallbackEnabled ?? null;
  const scan = changes.scanImagesOnNewServers ?? null;
  const r = await ex.execute<Record<string, unknown>>(
    `UPDATE membership.organizations SET
       is_build_server_fallback_enabled = COALESCE($2, is_build_server_fallback_enabled),
       scan_images_on_new_servers = COALESCE($3, scan_images_on_new_servers),
       updated_at = CASE WHEN COALESCE($2, is_build_server_fallback_enabled) IS DISTINCT FROM is_build_server_fallback_enabled
                           OR COALESCE($3, scan_images_on_new_servers) IS DISTINCT FROM scan_images_on_new_servers THEN $4 ELSE updated_at END
     WHERE id = $1 AND status = 'active' RETURNING ${TEAM_SETTINGS_COLUMNS}`,
    [orgId, fallback, scan, now.toISOString()],
  );
  const row = r.rows[0];
  return row ? mapTeamSettings(row) : null;
}

/** DP-156: the team's settings (is_build_server_fallback_enabled, scan_images_on_new_servers); null when the org is not active. */
export async function findTeamSettings(ex: SqlExecutor, orgId: string): Promise<TeamSettingsRecord | null> {
  const r = await ex.execute<Record<string, unknown>>(`SELECT ${TEAM_SETTINGS_COLUMNS} FROM membership.organizations WHERE id = $1 AND status = 'active'`, [orgId]);
  const row = r.rows[0];
  return row ? mapTeamSettings(row) : null;
}

/** Team::members: the active members, oldest first. */
export async function listTeamMembers(ex: SqlExecutor, orgId: string): Promise<TeamMemberRecord[]> {
  const r = await ex.execute<Record<string, unknown>>(
    `SELECT ${MEMBER_COLUMNS} FROM membership.organization_members m ${USER_OF_SUBJECT}
     WHERE m.org_id = $1 AND m.status = 'active' ORDER BY m.created_at, m.id`,
    [orgId],
  );
  return r.rows.map(mapMember);
}

export async function findTeamMember(ex: SqlExecutor, orgId: string, memberId: string): Promise<TeamMemberRecord | null> {
  const r = await ex.execute<Record<string, unknown>>(
    `SELECT ${MEMBER_COLUMNS} FROM membership.organization_members m ${USER_OF_SUBJECT}
     WHERE m.org_id = $1 AND m.id = $2 AND m.status = 'active'`,
    [orgId, memberId],
  );
  return r.rows[0] ? mapMember(r.rows[0]) : null;
}

export async function findTeamMemberBySubject(ex: SqlExecutor, orgId: string, subjectId: string): Promise<TeamMemberRecord | null> {
  const r = await ex.execute<Record<string, unknown>>(
    `SELECT ${MEMBER_COLUMNS} FROM membership.organization_members m ${USER_OF_SUBJECT}
     WHERE m.org_id = $1 AND m.subject_id = $2 AND m.status = 'active'`,
    [orgId, subjectId],
  );
  return r.rows[0] ? mapMember(r.rows[0]) : null;
}

/** The active members holding the organization's owner role. */
export async function countTeamOwners(ex: SqlExecutor, orgId: string): Promise<number> {
  const r = await ex.execute<Record<string, unknown>>(
    `SELECT COUNT(DISTINCT m.id) AS n FROM membership.organization_members m
     JOIN membership.role_assignments ra ON ra.org_id = m.org_id AND ra.subject_id = m.subject_id
     WHERE m.org_id = $1 AND m.status = 'active' AND ra.role = 'owner' AND ra.scope_kind = 'organization' AND ra.revoked_at IS NULL`,
    [orgId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/** Member::updateRole(): the member's organization roles become this one role; a member gets the default grants again. */
export async function setTeamMemberRole(
  ex: SqlExecutor,
  input: { orgId: string; subjectId: string; subjectType: string; role: string; assignmentId: string; now: Date },
): Promise<void> {
  if (input.role === "builder") {
    await ex.execute(`UPDATE membership.organization_members SET access = NULL WHERE org_id = $1 AND subject_id = $2`, [input.orgId, input.subjectId]);
  }
  await ex.execute(
    `UPDATE membership.role_assignments SET revoked_at = $3
     WHERE org_id = $1 AND subject_id = $2 AND scope_kind = 'organization' AND revoked_at IS NULL`,
    [input.orgId, input.subjectId, input.now.toISOString()],
  );
  await ex.execute(
    `INSERT INTO membership.role_assignments (id, org_id, subject_id, subject_type, role, scope_kind, scope_ref, created_at)
     VALUES ($1, $2, $3, $4, $5, 'organization', NULL, $6)`,
    [input.assignmentId, input.orgId, input.subjectId, input.subjectType, input.role, input.now.toISOString()],
  );
}

/** Member::remove(): the membership ends and every role in the organization is revoked. */
export async function removeTeamMember(ex: SqlExecutor, orgId: string, memberId: string, subjectId: string, now: Date): Promise<boolean> {
  const r = await ex.execute(
    `UPDATE membership.organization_members SET status = 'removed', updated_at = $3 WHERE org_id = $1 AND id = $2 AND status = 'active' RETURNING id`,
    [orgId, memberId, now.toISOString()],
  );
  // rowCount is the number of rows returned (executor.ts), hence RETURNING.
  if (r.rows.length === 0) return false;
  await ex.execute(
    `UPDATE membership.role_assignments SET revoked_at = $3 WHERE org_id = $1 AND subject_id = $2 AND revoked_at IS NULL`,
    [orgId, subjectId, now.toISOString()],
  );
  return true;
}

/** TeamInvitation::ownedByCurrentTeam(): the pending ones (accepted and revoked rows are history), oldest first. */
export async function listTeamInvitations(ex: SqlExecutor, orgId: string): Promise<TeamInvitationRecord[]> {
  const r = await ex.execute<Record<string, unknown>>(
    `SELECT ${INVITATION_COLUMNS} FROM membership.organization_invitations
     WHERE org_id = $1 AND status = 'pending' ORDER BY created_at, id`,
    [orgId],
  );
  return r.rows.map(mapInvitation);
}

export async function findTeamInvitation(ex: SqlExecutor, id: string): Promise<TeamInvitationRecord | null> {
  const r = await ex.execute<Record<string, unknown>>(
    `SELECT ${INVITATION_COLUMNS} FROM membership.organization_invitations WHERE id = $1 AND status = 'pending'`,
    [id],
  );
  return r.rows[0] ? mapInvitation(r.rows[0]) : null;
}

export async function findTeamInvitationByEmail(ex: SqlExecutor, orgId: string, emailLower: string): Promise<TeamInvitationRecord | null> {
  const r = await ex.execute<Record<string, unknown>>(
    `SELECT ${INVITATION_COLUMNS} FROM membership.organization_invitations
     WHERE org_id = $1 AND email_lower = $2 AND status = 'pending' ORDER BY created_at DESC LIMIT 1`,
    [orgId, emailLower],
  );
  return r.rows[0] ? mapInvitation(r.rows[0]) : null;
}

export async function createTeamInvitation(ex: SqlExecutor, input: NewTeamInvitation): Promise<TeamInvitationRecord> {
  const r = await ex.execute<Record<string, unknown>>(
    `INSERT INTO membership.organization_invitations (id, org_id, email, email_lower, role, token_hash, invited_by, expires_at, created_at, via)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${INVITATION_COLUMNS}`,
    [input.id, input.orgId, input.email, input.email.toLowerCase(), input.role, input.tokenHash, input.invitedBy, input.expiresAt.toISOString(), input.createdAt.toISOString(), input.via ?? "link"],
  );
  return mapInvitation(r.rows[0]!);
}

/**
 * The end of a pending invitation, which Coolify deletes: `revoked` (Invitations::deleteInvitation),
 * `expired` (TeamInvitation::isValid() on an expired one) or `accepted`.
 */
export async function closeTeamInvitation(ex: SqlExecutor, orgId: string, id: string, status: "revoked" | "expired" | "accepted", now: Date): Promise<boolean> {
  const at = status === "accepted" ? "accepted_at" : "revoked_at";
  const r = await ex.execute(
    `UPDATE membership.organization_invitations SET status = $3, ${at} = $4 WHERE org_id = $1 AND id = $2 AND status = 'pending' RETURNING id`,
    [orgId, id, status, now.toISOString()],
  );
  return r.rows.length > 0;
}

/**
 * `$user->teams()->attach($team, ['role' => …])`: the subject becomes an active member with the role. A
 * subject that was removed before gets its membership back (one row per org and subject).
 */
export async function addTeamMember(
  ex: SqlExecutor,
  input: { orgId: string; subjectId: string; subjectType: string; role: string; memberId: string; assignmentId: string; now: Date },
): Promise<string> {
  const at = input.now.toISOString();
  const r = await ex.execute<Record<string, unknown>>(
    `INSERT INTO membership.organization_members (id, org_id, subject_id, subject_type, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'active', $5, $5)
     ON CONFLICT (org_id, subject_id) DO UPDATE SET status = 'active', updated_at = EXCLUDED.updated_at, access = NULL
     RETURNING id`,
    [input.memberId, input.orgId, input.subjectId, input.subjectType, at],
  );
  await setTeamMemberRole(ex, { orgId: input.orgId, subjectId: input.subjectId, subjectType: input.subjectType, role: input.role, assignmentId: input.assignmentId, now: input.now });
  return String(r.rows[0]!.id);
}

/**
 * DP-264: Access::save() — the member's grants (team_user.access), stored as given (validated by the caller).
 * Answers whether an active member was updated.
 */
export async function setTeamMemberAccess(ex: SqlExecutor, orgId: string, memberId: string, access: unknown[], now: Date): Promise<boolean> {
  const r = await ex.execute(
    `UPDATE membership.organization_members SET access = $3::jsonb, updated_at = $4 WHERE org_id = $1 AND id = $2 AND status = 'active' RETURNING id`,
    [orgId, memberId, JSON.stringify(access), now.toISOString()],
  );
  return r.rows.length > 0;
}

/**
 * DP-264: the stored grants of an active member (AccessResolver::membership()->access) for the authorization
 * context: `found` false when the subject is no active member of the org; `access` null for the default grants.
 */
export async function findMemberAccess(ex: SqlExecutor, orgId: string, subjectId: string): Promise<{ found: boolean; access: unknown }> {
  const r = await ex.execute<Record<string, unknown>>(
    `SELECT access FROM membership.organization_members WHERE org_id = $1 AND subject_id = $2 AND status = 'active'`,
    [orgId, subjectId],
  );
  return r.rows[0] ? { found: true, access: jsonValue(r.rows[0].access) } : { found: false, access: null };
}
