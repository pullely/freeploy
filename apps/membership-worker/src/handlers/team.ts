// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Team/{Index,Member,Invitations,InviteLink,DangerZone}.php,
// app/Actions/Team/DeleteTeam.php, resources/views/livewire/team/danger-zone.blade.php,
// app/Livewire/Team/Member/Index.php, app/Http/Controllers/Controller.php (showInvitation,
// acceptInvitation), app/Models/{Team,TeamInvitation,User}.php, app/Enums/Role.php and
// app/Policies/TeamPolicy.php (Apache-2.0), modified.
//
// The deploy console's team pages (freeploy-coolify-parity DP10). Coolify's team is the organization, its
// team_user rows are the organization's members with their organization role, and its team_invitations
// are the organization's invitations. Coolify's roles are owner, admin and member; Freeploy stores them as
// owner, admin and builder (packages/policy-engine), and shows Freeploy's other org roles (viewer,
// billing_admin) by their own names, ranked as members.
//
//   GET    /v1/organizations/{org}/team                     Team\Index::mount: { team, canUpdate }
//   PATCH  /v1/organizations/{org}/team                     Team\Index::submit { name, description } and (DP-214) the
//                                                           listboxes { isMcpServerEnabled, isBuildServerFallbackEnabled,
//                                                           isTwoFactorRequired }
//   POST   /v1/organizations/{org}/team/avatar              Team\Index::uploadAvatar { contentType, data (base64) } (DP-214)
//   DELETE /v1/organizations/{org}/team/avatar              Team\Index::removeAvatar (DP-214)
//   PATCH  /v1/organizations/{org}/team/settings            TeamController::update_current_team (DP-107): the two
//                                                           settings of PATCH /api/v1/team, validated by identity-worker
//   DELETE /v1/organizations/{org}/team                     Team\DangerZone::delete (DP-75, see team-danger.ts)
//   GET    /v1/organizations/{org}/team/danger              Team\DangerZone: the state of danger-zone.blade.php
//   GET    /v1/organizations/{org}/team/members             Member\Index: the members, the actor's role and abilities
//   PATCH  /v1/organizations/{org}/team/members/{member}    Member::makeOwner | makeAdmin | makeReadonly { action }
//   DELETE /v1/organizations/{org}/team/members/{member}    Member::remove
//   GET    /v1/organizations/{org}/team/members/{member}/access   Member\Access::openFor (DP-264): the editor's rows,
//                                                           scope options, levels and presets
//   PATCH  /v1/organizations/{org}/team/members/{member}/access   Member\Access::save { grants: [{ targets, levels }] }
//   GET    /v1/organizations/{org}/team/invitations         Invitations: the pending invitations
//   POST   /v1/organizations/{org}/team/invitations         InviteLink::viaLink | viaEmail { email, role, via } (DP-200: viaEmail
//                                                           sends emails.invitation-link through notifications-worker)
//   DELETE /v1/organizations/{org}/team/invitations/{inv}   Invitations::deleteInvitation
//   GET    /v1/team-invitations/{inv}                       Controller::showInvitation
//   POST   /v1/team-invitations/{inv}                       Controller::acceptInvitation
//
// Policy (TeamPolicy, every ability a team admin's but view): view = deploy.team.read, update =
// organization.settings.update, manageMembers = organization.member.update_role (a role change) and
// organization.member.remove (a removal), manageInvitations = organization.invitation.create / list /
// revoke, delete = organization.delete (the owner's alone). A denied ability answers 404, as every
// membership route does.
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import type { RoleAssignment } from "@saas/db/membership";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { asUuid } from "@saas/db/ids";
import {
  createMembershipRepository,
  setTeamMemberAccess,
  teamAccessTargets,
  type TeamAccessTarget,
  findTeam,
  updateTeam,
  findTeamAvatar,
  putTeamAvatar,
  deleteTeamAvatar,
  updateTeamSettings,
  listTeamMembers,
  findTeamMember,
  findTeamMemberBySubject,
  countTeamOwners,
  setTeamMemberRole,
  removeTeamMember,
  listTeamInvitations,
  findTeamInvitation,
  findTeamInvitationByEmail,
  createTeamInvitation,
  closeTeamInvitation,
  addTeamMember,
  teamDeployResources,
  countSubjectTeams,
  deleteTeam,
  type TeamDeployResources,
  type TeamRecord,
  type TeamSettingsChanges,
  type TeamPageChanges,
  type TeamSettingsRecord,
  type TeamMemberRecord,
  type TeamInvitationRecord,
  type NewTeamInvitation,
} from "@saas/db/membership";
import { createEventsRepository } from "@saas/db/events";
import { authorizeViaPolicy } from "../policy-client.js";
import { checkBillingEntitlement, decideMembersLimit } from "../billing-client.js";
import { successResponse, errorResponse, validationError, methodNotAllowed } from "../http.js";
import { parseOrgPublicId, orgPublicId, memberPublicId, parseMemberPublicId, invitationPublicId, parseInvitationPublicId, generateInvitationToken } from "../ids.js";
import { validateInvite, validateTeam, validateTeamAvatar, validateTeamSettings, type CoolifyRole } from "../team-validation.js";
import { enqueueNotification, buildIdempotencyKey } from "@saas/notifications-client";
import {
  ACCESS_LEVEL_DESCRIPTIONS,
  ACCESS_LEVEL_LABELS,
  accessLevelIncludes,
  accessSummary,
  effectiveMemberGrants,
  presetAccessGrants,
  type AccessGrant,
  type AccessLevel,
} from "@saas/contracts/policy";
import { memberAccessGrants } from "../membership-facts.js";

/** config('constants.invitation.link.expiration_days'). */
export const INVITATION_EXPIRATION_DAYS = 3;

/** The messages of the team pages, word for word. */
export const TEAM_TEXT = {
  updated: "Team updated.",
  notAuthorized: "You are not authorized to perform this action.",
  membersCannotInvite: "Members cannot invite admins or owners.",
  adminsCannotInviteOwners: "Admins cannot invite owners.",
  alreadyMember: (email: string, team: string) => `${email} is already a member of ${team}.`,
  pendingExists: (email: string) => `Pending invitation already exists for ${email}.`,
  linkGenerated: "Invitation link generated.",
  /** InviteLink::generateInviteLink(sendEmail: true)'s success (DP-200). */
  sentViaEmail: "Invitation sent via email.",
  /** Freeploy's answer when the hosted email service did not take the invitation's email (Coolify shows the mailer's exception). */
  emailFailed: "The invitation email could not be sent.",
  revoked: "Invitation revoked.",
  invitationNotFound: "Invitation not found.",
  notAllowedToAccept: "You are not allowed to accept this invitation.",
  expired: "Invitation expired.",
  /** invite-link.blade.php's callout title: Coolify hides "Send email" while transactional email is off. */
  emailNotConfigured: "Email delivery is not configured",
  /** Freeploy keeps an organization's last owner (membership-worker's own rule; Coolify has none). */
  lastOwnerRole: "Cannot change role of the last active owner",
  lastOwnerRemove: "Cannot remove the last active owner",
  // ── The Danger Zone (DP-75): danger-zone.blade.php and DeleteTeam::handle(), word for word ──
  onlyOwnersCanDelete: "Only team owners can delete this team.",
  /** Team\Index::submit(), uploadAvatar(), removeAvatar() (DP-214) */
  twoFactorFirst: "Enable two-factor authentication on your profile before you require it for the team.",
  avatarUpdated: "Team avatar updated.",
  avatarRemoved: "Team avatar removed.",
  lastOrPersonal: "Your last or personal team cannot be deleted.",
  /** DeleteTeam: the servers first, then every other resource (Team::isEmpty()). */
  deleteServersFirst: "Delete all team servers before deleting this team.",
  deleteResourcesFirst: "Delete all team resources before deleting this team.",
  // ── A member's access (DP-264): Team\Member\Access, word for word ──
  accessSaved: "Access saved.",
  chooseScope: "Choose at least one scope in this team.",
  chooseLevel: "Choose at least one level.",
} as const;

/** AccessLevel::cases() by name, as the editor's rows key their levels (Access::validatedGrants()). */
export const ACCESS_LEVEL_NAMES: ReadonlyArray<[string, AccessLevel]> = [
  ["Read", "read"],
  ["ReadSensitive", "read:sensitive"],
  ["Deploy", "deploy"],
  ["Write", "write"],
  ["Delete", "delete"],
  ["Root", "root"],
];

/** Freeploy's member roles whose access the editor sets (Coolify's Role::MEMBER; viewer ranks as one). */
function hasMemberRole(roles: readonly string[]): boolean {
  return !roles.includes("owner") && !roles.includes("admin") && (roles.includes("builder") || roles.includes("viewer"));
}

/** Access::rowsFrom(): editor rows of grants, the grants with the same levels sharing one row. */
export function accessRows(grants: readonly AccessGrant[]): Array<{ targets: string[]; levels: Record<string, boolean> }> {
  const groups = new Map<string, { targets: string[]; levels: AccessLevel[] }>();
  for (const g of grants) {
    const key = ACCESS_LEVEL_NAMES.filter(([, l]) => g.levels.includes(l)).map(([n]) => n).join(",");
    const target = g.scope === "team" ? "team" : `${g.scope}:${g.uuid}`;
    const group = groups.get(key) ?? { targets: [], levels: g.levels };
    if (!group.targets.includes(target)) group.targets.push(target);
    groups.set(key, group);
  }
  return [...groups.values()].map((g) => ({ targets: g.targets, levels: Object.fromEntries(ACCESS_LEVEL_NAMES.map(([n, l]) => [n, g.levels.includes(l)])) }));
}

/**
 * Access::validatedGrants(): each row's targets (`team` or `<scope>:<uuid>` of the team) and checked levels; one
 * grant per target. Errors are keyed `grants.<i>.targets` / `grants.<i>.levels`.
 */
export function validateAccessRows(body: Record<string, unknown>, validTargets: readonly string[]): { ok: true; grants: AccessGrant[] } | { ok: false; errors: Record<string, string[]> } {
  const rows = Array.isArray(body.grants) ? body.grants : [];
  const grants: AccessGrant[] = [];
  const errors: Record<string, string[]> = {};
  rows.forEach((raw, index) => {
    const row = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const targets = [...new Set((Array.isArray(row.targets) ? row.targets : row.targets === undefined ? [] : [row.targets]).map(String))];
    const levelsIn = row.levels && typeof row.levels === "object" ? (row.levels as Record<string, unknown>) : {};
    const levels = ACCESS_LEVEL_NAMES.filter(([n]) => Boolean(levelsIn[n])).map(([, l]) => l);
    if (targets.length === 0 || targets.some((t) => !validTargets.includes(t))) errors[`grants.${index}.targets`] = [TEAM_TEXT.chooseScope];
    if (levels.length === 0) errors[`grants.${index}.levels`] = [TEAM_TEXT.chooseLevel];
    if (errors[`grants.${index}.targets`] || errors[`grants.${index}.levels`]) return;
    for (const target of targets) {
      if (target === "team") grants.push({ scope: "team", uuid: null, levels });
      else {
        const at = target.indexOf(":");
        grants.push({ scope: target.slice(0, at) as AccessGrant["scope"], uuid: target.slice(at + 1), levels });
      }
    }
  });
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, grants };
}

/**
 * identity-worker's solo-mode.ts names every user's personal organization `personal-<user id>`; Coolify's
 * `personal_team`. Freeploy has no other marker, so an organization whose slug has that shape is a
 * personal team (refused, never deleted by mistake).
 */
export function isPersonalTeam(team: TeamRecord): boolean {
  return team.slug.startsWith("personal-");
}

/** danger-zone.blade.php's branches, in its order (the root team, id 0, and a Cloud subscription do not exist in Freeploy). */
export type DangerState = "not-owner" | "last-or-personal" | "blocked" | "deletable";

export function dangerState(input: { role: string; teams: number; personal: boolean; resources: TeamDeployResources }): DangerState {
  if (input.role !== "owner") return "not-owner";
  if (input.teams <= 1 || input.personal) return "last-or-personal";
  if (Object.keys(input.resources.blockers).length || Object.keys(input.resources.owned).length) return "blocked";
  return "deletable";
}

const RANK: Record<string, number> = { member: 1, admin: 2, owner: 3 };

/** The Coolify role of a member's organization roles (Role::rank decides between several). */
export function coolifyRole(roles: readonly string[]): string {
  if (roles.includes("owner")) return "owner";
  if (roles.includes("admin")) return "admin";
  if (roles.includes("builder")) return "member";
  return roles[0] ?? "member";
}

/** Role::rank(); Freeploy's own roles (viewer, billing_admin) rank as members. */
export function rank(role: string): number {
  return RANK[role] ?? 1;
}

/** The role Freeploy stores for a Coolify role. */
export function storedRole(role: CoolifyRole): string {
  return role === "member" ? "builder" : role;
}

/** TeamInvitation::hasExpired(): more than expiration_days since it was created (Carbon's float diffInDays). */
export function invitationExpired(createdAt: Date, now: Date): boolean {
  return now.getTime() - createdAt.getTime() > INVITATION_EXPIRATION_DAYS * 86_400_000;
}

export interface TeamEvent {
  type: string;
  subjectKind: string;
  subjectId: string;
  payload: Record<string, unknown>;
  description: string;
}

/** What one request may read and write, inside one transaction. */
export interface TeamStore {
  roleAssignments(orgId: string, subjectId: string): Promise<RoleAssignment[] | null>;
  team(orgId: string): Promise<TeamRecord | null>;
  updateTeam(orgId: string, name: string, description: string | null, now: Date, settings?: TeamPageChanges | null): Promise<TeamRecord | null>;
  /** DP-214: the team avatar (TeamAvatarStorageService). */
  avatar(orgId: string): Promise<{ contentType: string; data: string } | null>;
  putAvatar(orgId: string, contentType: string, data: string, now: Date): Promise<void>;
  deleteAvatar(orgId: string): Promise<boolean>;
  /** DP-107: PATCH /api/v1/team's two settings. */
  updateTeamSettings(orgId: string, changes: TeamSettingsChanges, now: Date): Promise<TeamSettingsRecord | null>;
  members(orgId: string): Promise<TeamMemberRecord[]>;
  member(orgId: string, memberId: string): Promise<TeamMemberRecord | null>;
  memberBySubject(orgId: string, subjectId: string): Promise<TeamMemberRecord | null>;
  countOwners(orgId: string): Promise<number>;
  setRole(input: { orgId: string; subjectId: string; subjectType: string; role: string; assignmentId: string; now: Date }): Promise<void>;
  removeMember(orgId: string, memberId: string, subjectId: string, now: Date): Promise<boolean>;
  /** DP-264: Access::save() — the member's grants (team_user.access). */
  setMemberAccess(orgId: string, memberId: string, grants: AccessGrant[], now: Date): Promise<boolean>;
  addMember(input: { orgId: string; subjectId: string; subjectType: string; role: string; memberId: string; assignmentId: string; now: Date }): Promise<string>;
  invitations(orgId: string): Promise<TeamInvitationRecord[]>;
  invitation(id: string): Promise<TeamInvitationRecord | null>;
  invitationByEmail(orgId: string, emailLower: string): Promise<TeamInvitationRecord | null>;
  createInvitation(input: NewTeamInvitation): Promise<TeamInvitationRecord>;
  closeInvitation(orgId: string, id: string, status: "revoked" | "expired" | "accepted", now: Date): Promise<boolean>;
  /** active members + pending invitations: the seats `limit.members` counts. */
  billableMembers(orgId: string, now: Date): Promise<number | null>;
  event(orgId: string, e: TeamEvent): Promise<void>;
  /** The active teams the subject is a member of (DP-75: "Your last … team cannot be deleted."). */
  countTeams(subjectId: string): Promise<number>;
  /** DeleteTeam: the org locked, marked deleted, its members, roles and pending invitations ended. */
  deleteTeam(orgId: string, now: Date): Promise<boolean>;
}

export interface TeamDeps {
  run<T>(fn: (store: TeamStore) => Promise<T>): Promise<T>;
  /** The team's deploy records, read only (DP-75, packages/db/src/membership/team-danger.ts). */
  deployResources(orgId: string): Promise<TeamDeployResources>;
  /** DP-264: the team's projects, environments and resources for the access editor (team-access.ts), read only. */
  accessTargets(orgId: string): Promise<TeamAccessTarget[]>;
  /** `grants`: the actor's access grants (memberAccessGrants()), sent to policy-worker as the access_grants fact. */
  authorize(action: string, orgId: string, roles: RoleAssignment[], grants?: AccessGrant[] | null): Promise<boolean>;
  /** The billing gate on a new invitation (Task 0080): null when allowed, else the denial's message. */
  membersLimit(orgId: string, billable: () => Promise<number | null>): Promise<{ deny: string; reason?: string } | { error: true } | null>;
  now(): Date;
  id(): string;
  /**
   * DP-200: is_transactional_emails_enabled() and send_user_an_email() — the hosted email service
   * (notifications-worker's `team.invitation_link`). Absent: email delivery is not configured, the team page
   * hides "Send email" and viaEmail answers 501.
   */
  invitationEmail?: InvitationEmail;
}

export interface InvitationEmail {
  /** The invitation's link as Coolify builds it: base_url() (the console) + route('team.invitation.show'). */
  link(invitationPublicId: string): string;
  /** Sends the email; false when the hosted email service did not take it. */
  send(input: { orgId: string; invitationId: string; team: string; email: string; link: string }): Promise<boolean>;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sqlStore(tx: SqlExecutor, actor: ActorContext, requestId: string): TeamStore {
  const repo = createMembershipRepository(tx);
  const events = createEventsRepository(tx);
  return {
    roleAssignments: async (orgId, subjectId) => {
      const r = await repo.listRoleAssignments(asUuid(orgId), subjectId);
      return r.ok ? r.value : null;
    },
    team: (orgId) => findTeam(tx, orgId),
    updateTeam: (orgId, name, description, now, settings) => updateTeam(tx, orgId, name, description, now, settings ?? null),
    avatar: (orgId) => findTeamAvatar(tx, orgId),
    putAvatar: (orgId, contentType, data, now) => putTeamAvatar(tx, orgId, contentType, data, now),
    deleteAvatar: (orgId) => deleteTeamAvatar(tx, orgId),
    updateTeamSettings: (orgId, changes, now) => updateTeamSettings(tx, orgId, changes, now),
    members: (orgId) => listTeamMembers(tx, orgId),
    member: (orgId, memberId) => findTeamMember(tx, orgId, memberId),
    memberBySubject: (orgId, subjectId) => findTeamMemberBySubject(tx, orgId, subjectId),
    countOwners: (orgId) => countTeamOwners(tx, orgId),
    setRole: (input) => setTeamMemberRole(tx, input),
    removeMember: (orgId, memberId, subjectId, now) => removeTeamMember(tx, orgId, memberId, subjectId, now),
    setMemberAccess: (orgId, memberId, grants, now) => setTeamMemberAccess(tx, orgId, memberId, grants, now),
    addMember: (input) => addTeamMember(tx, input),
    invitations: (orgId) => listTeamInvitations(tx, orgId),
    invitation: (id) => findTeamInvitation(tx, id),
    invitationByEmail: (orgId, emailLower) => findTeamInvitationByEmail(tx, orgId, emailLower),
    createInvitation: (input) => createTeamInvitation(tx, input),
    closeInvitation: (orgId, id, status, now) => closeTeamInvitation(tx, orgId, id, status, now),
    billableMembers: async (orgId, now) => {
      const r = await repo.countBillableMembers(asUuid(orgId), now);
      return r.ok ? r.value : null;
    },
    event: async (orgId, e) => {
      const now = new Date();
      const r = await events.appendEventWithAudit({
        event: {
          id: randomHex(16),
          type: e.type,
          version: 1,
          source: "membership-worker",
          occurredAt: now,
          actorType: actor.subjectType,
          actorId: actor.subjectId,
          orgId,
          subjectKind: e.subjectKind,
          subjectId: e.subjectId,
          requestId,
          payload: e.payload,
        },
        audit: { id: randomHex(16), category: "membership", description: e.description },
      });
      if (!r.ok) throw new Error("event_append_failed");
    },
    countTeams: (subjectId) => countSubjectTeams(tx, subjectId),
    deleteTeam: (orgId, now) => deleteTeam(tx, orgId, now),
  };
}

function liveDeps(env: Env, actor: ActorContext, requestId: string): TeamDeps | null {
  if (!env.PLATFORM_DB || !env.POLICY_WORKER) return null;
  const policy = env.POLICY_WORKER;
  return {
    async run(fn) {
      const executor = createSqlExecutor(env.PLATFORM_DB!);
      try {
        if (!("transaction" in executor)) return await fn(sqlStore(executor, actor, requestId));
        return await executor.transaction((tx) => fn(sqlStore(tx, actor, requestId)));
      } finally {
        await executor.dispose();
      }
    },
    async deployResources(orgId) {
      // A transaction of its own (withOrg: as deploy_app, confined to the org by row-level security).
      const executor = createSqlExecutor(env.PLATFORM_DB!);
      try {
        if (!("transaction" in executor)) throw new Error("transactions unavailable");
        return await teamDeployResources(executor, orgId);
      } finally {
        await executor.dispose();
      }
    },
    async accessTargets(orgId) {
      const executor = createSqlExecutor(env.PLATFORM_DB!);
      try {
        if (!("transaction" in executor)) throw new Error("transactions unavailable");
        return await teamAccessTargets(executor, orgId);
      } finally {
        await executor.dispose();
      }
    },
    authorize: async (action, orgId, roles, grants) =>
      (
        await authorizeViaPolicy(policy, {
          actor,
          action,
          resource: { kind: "organization", id: orgId, orgId },
          orgId,
          roleAssignments: roles,
          requestId,
          ...(grants !== undefined ? { accessGrants: grants } : {}),
        })
      ).allow,
    async membersLimit(orgId, billable) {
      if (!env.BILLING_WORKER) return { error: true };
      const entitlement = await checkBillingEntitlement(env.BILLING_WORKER, orgPublicId(orgId), "limit.members", requestId);
      if (entitlement.kind === "service_error") return { error: true };
      const count = await billable();
      if (count === null) return { error: true };
      const gate = decideMembersLimit(entitlement.decision, count);
      if (gate.kind === "service_error") return { error: true };
      return gate.kind === "deny" ? { deny: gate.message, reason: gate.reason } : null;
    },
    now: () => new Date(),
    id: () => crypto.randomUUID(),
    ...(env.NOTIFICATIONS_WORKER && env.DEPLOY_CONSOLE_URL ? { invitationEmail: hostedInvitationEmail(env, env.DEPLOY_CONSOLE_URL, actor, requestId) } : {}),
  };
}

/** DP-200: the invitation email on notifications-worker's hosted email service (from no-reply@mail.freeploy.io). */
export function hostedInvitationEmail(
  env: { NOTIFICATIONS_WORKER?: Fetcher },
  consoleUrl: string,
  actor: ActorContext,
  requestId: string,
  enqueue: typeof enqueueNotification = enqueueNotification,
): InvitationEmail {
  return {
    link: (id) => `${consoleUrl.replace(/\/+$/, "")}/invitations/${id}`,
    async send({ orgId, invitationId, team, email, link }) {
      const r = await enqueue(
        env,
        { internalActor: "membership-worker", actorSubjectType: actor.subjectType, actorSubjectId: actor.subjectId, requestId },
        {
          orgId,
          category: "invitation",
          templateKey: "team.invitation_link",
          templateData: { team, invitation_link: link },
          recipient: { channel: "email", address: email },
          idempotencyKey: buildIdempotencyKey("team.invitation_link", invitationId),
          correlationId: requestId,
        },
      );
      return r.ok && r.status !== "failed";
    },
  };
}

class Answer {
  constructor(readonly response: Response) {}
}

function publicTeam(team: TeamRecord) {
  return { id: orgPublicId(team.id), name: team.name, slug: team.slug, description: team.description };
}

/** DP-214: Team\Index's page — the team with its listboxes, and the avatar as a data URL (null without one). */
function teamPage(team: TeamRecord, avatar: { contentType: string; data: string } | null) {
  return {
    ...publicTeam(team),
    isMcpServerEnabled: team.isMcpServerEnabled,
    isBuildServerFallbackEnabled: team.isBuildServerFallbackEnabled,
    isTwoFactorRequired: team.isTwoFactorRequired,
    avatar: avatar ? `data:${avatar.contentType};base64,${avatar.data}` : null,
  };
}

function publicInvitation(inv: TeamInvitationRecord, now: Date) {
  const id = invitationPublicId(inv.id);
  return {
    id,
    email: inv.email,
    role: coolifyRole([inv.role]),
    // InviteLink::viaLink writes "link", viaEmail "email" (migration 800, DP-200).
    via: inv.via ?? "link",
    // routes/web.php team.invitation.show; the console puts its own origin in front (Coolify: base_url()).
    path: `/invitations/${id}`,
    createdAt: inv.createdAt.toISOString(),
    expired: invitationExpired(inv.createdAt, now),
  };
}

async function readBody(request: Request, requestId: string): Promise<Record<string, unknown>> {
  try {
    const body = (await request.json()) as unknown;
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    /* answered below */
  }
  throw new Answer(validationError(requestId, { body: ["Request body must be a JSON object"] }));
}

/**
 * /v1/organizations/{org}/team[/members[/{member}]|/invitations[/{inv}]]. `segments` is what follows
 * /team, split on "/".
 */
export async function handleTeam(
  request: Request,
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgIdParam: string,
  segments: string[],
  injected?: TeamDeps,
): Promise<Response> {
  const orgId = parseOrgPublicId(orgIdParam);
  const notFound = () => errorResponse("not_found", "Organization not found", 404, requestId);
  if (!orgId) return notFound();
  const deps = injected ?? liveDeps(env, actor, requestId);
  if (!deps) return errorResponse("internal_error", "Service unavailable", 503, requestId);
  const [section, id, ...rest] = segments;
  const method = request.method;
  // …/team/members/{member}/access (DP-264) is the only route three segments deep.
  const accessRoute = section === "members" && id !== undefined && rest.length === 1 && rest[0] === "access";
  if (rest.length && !accessRoute) return notFound();
  const fail = (message: string, status = 422) => new Answer(errorResponse("precondition_failed", message, status, requestId));

  // DP-200: the invitation email, sent once the invitation is committed (send_user_an_email after firstOrCreate).
  let afterCommit: (() => Promise<Response | null>) | null = null;
  try {
    const body = method === "PATCH" || method === "POST" ? await readBody(request, requestId) : {};
    const response = await deps.run(async (store) => {
      const roles = await store.roleAssignments(orgId, actor.subjectId);
      if (!roles || !roles.some((r) => r.scopeKind === "organization")) throw new Answer(notFound());
      // DP-264: the actor's grants go with every policy question (TeamPolicy::view needs them team-wide).
      const actorGrants = memberAccessGrants(roles, (await store.memberBySubject(orgId, actor.subjectId))?.access ?? null);
      const can = (action: string) => deps.authorize(action, orgId, roles, actorGrants);
      const need = async (action: string) => {
        if (!(await can(action))) throw new Answer(notFound());
      };
      const team = await store.team(orgId);
      if (!team) throw new Answer(notFound());
      const actorRole = coolifyRole(roles.filter((r) => r.scopeKind === "organization").map((r) => r.role));
      const now = deps.now();

      // ── Team\Index ────────────────────────────────────────────────────
      if (section === undefined) {
        if (method === "GET") {
          await need("deploy.team.read");
          return successResponse({ team: teamPage(team, await store.avatar(orgId)), canUpdate: await can("organization.settings.update") }, requestId);
        }
        if (method === "DELETE") {
          // Team\DangerZone::delete(): authorize('delete'), then DeleteTeam::handle(). Freeploy also refuses the
          // last or personal team here (Coolify only hides the button), and what membership cannot delete.
          await need("organization.delete");
          if (actorRole !== "owner") throw fail(TEAM_TEXT.onlyOwnersCanDelete, 403);
          if (isPersonalTeam(team) || (await store.countTeams(actor.subjectId)) <= 1) throw fail(TEAM_TEXT.lastOrPersonal);
          const resources = await deps.deployResources(orgId);
          if (resources.blockers.servers) throw fail(TEAM_TEXT.deleteServersFirst);
          if (Object.keys(resources.blockers).length || Object.keys(resources.owned).length) throw fail(TEAM_TEXT.deleteResourcesFirst);
          if (!(await store.deleteTeam(orgId, now))) throw new Answer(notFound());
          await store.event(orgId, {
            type: "organization.deleted",
            subjectKind: "organization",
            subjectId: orgId,
            payload: { name: team.name, slug: team.slug },
            description: `Team ${orgPublicId(orgId)} deleted`,
          });
          return successResponse({ deleted: orgPublicId(orgId) }, requestId);
        }
        if (method !== "PATCH") return methodNotAllowed(requestId);
        await need("organization.settings.update");
        const v = validateTeam(body);
        if (!v.ok) return validationError(requestId, v.errors);
        // DP-214: the three listboxes ('boolean'); each left out keeps its value.
        const flags = validateTeamSettings(body, team);
        if (!flags.ok) return validationError(requestId, flags.errors);
        // submit(): requiring two-factor authentication needs it on the actor's own profile first.
        if (flags.settings.isTwoFactorRequired && !team.isTwoFactorRequired && !(await store.memberBySubject(orgId, actor.subjectId))?.twoFactorConfirmed) {
          throw fail(TEAM_TEXT.twoFactorFirst);
        }
        const updated = await store.updateTeam(orgId, v.name, v.description, now, flags.settings);
        if (!updated) throw new Answer(notFound());
        await store.event(orgId, {
          type: "organization.updated",
          subjectKind: "organization",
          subjectId: orgId,
          payload: { name: updated.name, description: updated.description, ...flags.settings },
          description: `Team ${orgPublicId(orgId)} updated`,
        });
        return successResponse({ team: teamPage(updated, await store.avatar(orgId)), canUpdate: true, message: TEAM_TEXT.updated }, requestId);
      }

      // ── Team\Index::uploadAvatar / removeAvatar (DP-214) ─────────────────
      if (section === "avatar") {
        if (id !== undefined) throw new Answer(notFound());
        if (method !== "POST" && method !== "DELETE") return methodNotAllowed(requestId);
        await need("organization.settings.update");
        if (method === "DELETE") {
          await store.deleteAvatar(orgId);
          return successResponse({ team: teamPage(team, null), message: TEAM_TEXT.avatarRemoved }, requestId);
        }
        const image = validateTeamAvatar(body);
        if (!image.ok) return validationError(requestId, { avatar: image.errors });
        await store.putAvatar(orgId, image.contentType, image.data, now);
        return successResponse({ team: teamPage(team, { contentType: image.contentType, data: image.data }), message: TEAM_TEXT.avatarUpdated }, requestId);
      }

      // ── PATCH /api/v1/team (DP-107): TeamPolicy::update, then the two settings ──
      if (section === "settings") {
        if (id !== undefined) throw new Answer(notFound());
        if (method !== "PATCH") return methodNotAllowed(requestId);
        await need("organization.settings.update");
        const changes: TeamSettingsChanges = {};
        const errors: Record<string, string[]> = {};
        for (const key of ["isBuildServerFallbackEnabled", "scanImagesOnNewServers"] as const) {
          if (!(key in body)) continue;
          if (typeof body[key] !== "boolean") errors[key] = ["Must be a boolean"];
          else changes[key] = body[key] as boolean;
        }
        if (Object.keys(errors).length) return validationError(requestId, errors);
        if (!Object.keys(changes).length) return validationError(requestId, { body: ["Nothing to update"] });
        const updated = await store.updateTeamSettings(orgId, changes, now);
        if (!updated) throw new Answer(notFound());
        await store.event(orgId, {
          type: "organization.updated",
          subjectKind: "organization",
          subjectId: orgId,
          payload: { name: updated.name, isBuildServerFallbackEnabled: updated.isBuildServerFallbackEnabled, scanImagesOnNewServers: updated.scanImagesOnNewServers },
          description: `Team ${orgPublicId(orgId)} updated`,
        });
        return successResponse(
          {
            organization: {
              id: orgPublicId(orgId),
              name: updated.name,
              createdAt: updated.createdAt.toISOString(),
              updatedAt: updated.updatedAt.toISOString(),
              isBuildServerFallbackEnabled: updated.isBuildServerFallbackEnabled,
              scanImagesOnNewServers: updated.scanImagesOnNewServers,
            },
          },
          requestId,
        );
      }

      // ── Team\DangerZone (DP-75) ───────────────────────────────────────
      if (section === "danger") {
        if (id !== undefined) throw new Answer(notFound());
        if (method !== "GET") return methodNotAllowed(requestId);
        // mount(): authorize('delete', $team) — the owner's page.
        await need("organization.delete");
        const [teams, resources] = await Promise.all([store.countTeams(actor.subjectId), deps.deployResources(orgId)]);
        const personal = isPersonalTeam(team);
        return successResponse(
          {
            team: publicTeam(team),
            role: actorRole,
            personal,
            state: dangerState({ role: actorRole, teams, personal, resources }),
            blockers: resources.blockers,
            owned: resources.owned,
            projects: resources.projects,
            servers: resources.servers,
          },
          requestId,
        );
      }

      // ── Member\Index and Member ───────────────────────────────────────
      if (section === "members") {
        if (id === undefined) {
          if (method !== "GET") return methodNotAllowed(requestId);
          await need("deploy.team.read");
          const [manageMembers, manageInvitations] = await Promise.all([can("organization.member.update_role"), can("organization.invitation.list")]);
          const members = await store.members(orgId);
          return successResponse(
            {
              team: publicTeam(team),
              role: actorRole,
              canManageMembers: manageMembers,
              canManageInvitations: manageInvitations,
              // is_transactional_emails_enabled() (DP-200): invite-link.blade.php shows "Send email" only then.
              emailEnabled: deps.invitationEmail !== undefined,
              members: members.map((m) => ({
                id: memberPublicId(m.memberId),
                name: m.displayName?.trim() || m.email || m.subjectId,
                email: m.email,
                role: coolifyRole(m.roles),
                you: m.subjectId === actor.subjectId,
                // The 2FA column and count are for who can manage members (member/index.blade.php).
                twoFactor: manageMembers ? m.twoFactorConfirmed : null,
                // DP-264: member.blade.php's "Access: …" line and "Edit access", for a member, to who manages members.
                access: manageMembers && hasMemberRole(m.roles) ? accessSummary(m.access) : null,
                canEditAccess: manageMembers && hasMemberRole(m.roles),
              })),
              membersWithoutTwoFactorCount: manageMembers ? members.filter((m) => !m.twoFactorConfirmed).length : null,
            },
            requestId,
          );
        }
        const memberId = parseMemberPublicId(id);
        if (!memberId) throw new Answer(errorResponse("not_found", "Member not found", 404, requestId));

        // ── Member\Access (DP-264): a member's access grants ─────────────
        if (accessRoute) {
          if (method !== "GET" && method !== "PATCH") return methodNotAllowed(requestId);
          // mount() and save(): authorize('manageMembers', $team).
          await need("organization.member.update_role");
          const member = await store.member(orgId, memberId);
          // member(): abort_if($member === null || $member->pivot->role !== Role::MEMBER->value, 404).
          if (!member || !hasMemberRole(member.roles)) throw new Answer(errorResponse("not_found", "Member not found", 404, requestId));
          const options = await deps.accessTargets(orgId);
          const name = member.displayName?.trim() || member.email || member.subjectId;
          if (method === "GET") {
            return successResponse(
              {
                member: { id: memberPublicId(member.memberId), name },
                title: `Access for ${name}`,
                currentSummary: accessSummary(member.access),
                grants: accessRows(effectiveMemberGrants(member.access)),
                scopeOptions: options,
                levels: ACCESS_LEVEL_NAMES.map(([n, l]) => ({
                  name: n,
                  label: ACCESS_LEVEL_LABELS[l],
                  description: ACCESS_LEVEL_DESCRIPTIONS[l],
                  includes: accessLevelIncludes(l).map((i) => ACCESS_LEVEL_NAMES.find(([, x]) => x === i)![0]),
                })),
                presets: Object.fromEntries(["viewer", "developer", "operator", "full"].map((p) => [p, accessRows(presetAccessGrants(p, "__project__")!)[0]])),
                projectOptions: options.filter((o) => o.value.startsWith("project:")),
              },
              requestId,
            );
          }
          const v = validateAccessRows(body, options.filter((o) => !o.header).map((o) => o.value));
          if (!v.ok) return validationError(requestId, v.errors);
          if (!(await store.setMemberAccess(orgId, member.memberId, v.grants, now))) throw new Answer(errorResponse("not_found", "Member not found", 404, requestId));
          // auditLog('ui.team_member.access_updated', …): the member and the grants saved.
          await store.event(orgId, {
            type: "membership.access_updated",
            subjectKind: "member",
            subjectId: member.memberId,
            payload: { memberId: memberPublicId(member.memberId), memberName: name, access: v.grants },
            description: `Member ${memberPublicId(member.memberId)} access updated`,
          });
          return successResponse({ member: { id: memberPublicId(member.memberId), access: accessSummary(v.grants) }, message: TEAM_TEXT.accessSaved }, requestId);
        }

        if (method !== "PATCH" && method !== "DELETE") return methodNotAllowed(requestId);
        await need(method === "PATCH" ? "organization.member.update_role" : "organization.member.remove");
        const member = await store.member(orgId, memberId);
        if (!member) throw new Answer(errorResponse("not_found", "Member not found", 404, requestId));
        const memberRole = coolifyRole(member.roles);
        const isOwner = member.roles.includes("owner");

        if (method === "DELETE") {
          // Member::remove(): an admin or owner, on a member who does not outrank them.
          if (rank(actorRole) < RANK.admin! || rank(memberRole) > rank(actorRole)) throw fail(TEAM_TEXT.notAuthorized);
          if (isOwner && (await store.countOwners(orgId)) <= 1) throw fail(TEAM_TEXT.lastOwnerRemove);
          if (!(await store.removeMember(orgId, member.memberId, member.subjectId, now))) throw new Answer(errorResponse("not_found", "Member not found", 404, requestId));
          await store.event(orgId, {
            type: "membership.removed",
            subjectKind: "member",
            subjectId: member.memberId,
            payload: { memberId: memberPublicId(member.memberId), previousRoles: member.roles },
            description: `Member ${memberPublicId(member.memberId)} removed from organization`,
          });
          return successResponse({ removed: memberPublicId(member.memberId) }, requestId);
        }

        // makeOwner (an owner), makeAdmin and makeReadonly (an admin or owner), on a member who does not outrank them.
        const target = ({ makeOwner: "owner", makeAdmin: "admin", makeReadonly: "member" } as const)[String(body.action) as "makeOwner"];
        if (!target) return validationError(requestId, { action: ["The action must be makeOwner, makeAdmin or makeReadonly."] });
        const needed = target === "owner" ? RANK.owner! : RANK.admin!;
        if (rank(actorRole) < needed || rank(memberRole) > rank(actorRole)) throw fail(TEAM_TEXT.notAuthorized);
        if (isOwner && target !== "owner" && (await store.countOwners(orgId)) <= 1) throw fail(TEAM_TEXT.lastOwnerRole);
        await store.setRole({ orgId, subjectId: member.subjectId, subjectType: member.subjectType, role: storedRole(target), assignmentId: deps.id(), now });
        await store.event(orgId, {
          type: "membership.updated",
          subjectKind: "member",
          subjectId: member.memberId,
          payload: { memberId: memberPublicId(member.memberId), previousRoles: member.roles, role: storedRole(target) },
          description: `Member ${memberPublicId(member.memberId)} role updated to ${storedRole(target)}`,
        });
        return successResponse({ member: { id: memberPublicId(member.memberId), role: target } }, requestId);
      }

      // ── Invitations and InviteLink ────────────────────────────────────
      if (section === "invitations") {
        if (id === undefined && method === "GET") {
          await need("organization.invitation.list");
          return successResponse({ invitations: (await store.invitations(orgId)).map((i) => publicInvitation(i, now)) }, requestId);
        }
        if (id === undefined && method === "POST") {
          await need("organization.invitation.create");
          const v = validateInvite(body);
          if (!v.ok) return validationError(requestId, v.errors);
          if (body.via !== undefined && body.via !== "link" && body.via !== "email") return validationError(requestId, { via: ["The selected via is invalid."] });
          const viaEmail = body.via === "email";
          // viaEmail() without email delivery: Coolify hides its button while transactional email is off.
          if (viaEmail && !deps.invitationEmail) throw fail(TEAM_TEXT.emailNotConfigured, 501);
          // Prevent privilege escalation: users cannot invite someone with higher privileges.
          // Role::tryFrom() is null for Freeploy's own roles, which Coolify answers as it answers a member.
          if (!(actorRole in RANK) || (actorRole === "member" && rank(v.role) > RANK.member!)) throw fail(TEAM_TEXT.membersCannotInvite);
          if (actorRole === "admin" && v.role === "owner") throw fail(TEAM_TEXT.adminsCannotInviteOwners);
          const email = v.email.toLowerCase();
          const members = await store.members(orgId);
          if (members.some((m) => m.email?.toLowerCase() === email)) throw fail(TEAM_TEXT.alreadyMember(email, team.name));
          const existing = await store.invitationByEmail(orgId, email);
          if (existing) {
            if (!invitationExpired(existing.createdAt, now)) throw fail(TEAM_TEXT.pendingExists(email));
            await store.closeInvitation(orgId, existing.id, "expired", now);
          }
          const limit = await deps.membersLimit(orgId, () => store.billableMembers(orgId, now));
          if (limit && "error" in limit) throw new Answer(errorResponse("internal_error", "Service unavailable", 503, requestId));
          if (limit) throw new Answer(errorResponse("precondition_failed", limit.deny, 412, requestId, limit.reason ? { reason: limit.reason } : undefined));
          const token = await generateInvitationToken();
          const invitation = await store.createInvitation({
            id: deps.id(),
            orgId,
            email,
            role: storedRole(v.role),
            tokenHash: token.hash,
            invitedBy: actor.subjectId,
            via: viaEmail ? "email" : "link",
            createdAt: now,
            expiresAt: new Date(now.getTime() + INVITATION_EXPIRATION_DAYS * 86_400_000),
          });
          await store.event(orgId, {
            type: "invite.created",
            subjectKind: "invitation",
            subjectId: invitation.id,
            payload: { invitationId: invitationPublicId(invitation.id), role: invitation.role, via: viaEmail ? "email" : "link" },
            description: `Invitation ${invitationPublicId(invitation.id)} created`,
          });
          if (viaEmail) {
            const mailer = deps.invitationEmail!;
            const publicId = invitationPublicId(invitation.id);
            afterCommit = async () =>
              (await mailer.send({ orgId, invitationId: publicId, team: team.name, email, link: mailer.link(publicId) }))
                ? null
                : errorResponse("internal_error", TEAM_TEXT.emailFailed, 502, requestId);
            return successResponse({ invitation: publicInvitation(invitation, now), message: TEAM_TEXT.sentViaEmail }, requestId, 201);
          }
          return successResponse({ invitation: publicInvitation(invitation, now), message: TEAM_TEXT.linkGenerated }, requestId, 201);
        }
        if (id !== undefined && method === "DELETE") {
          await need("organization.invitation.revoke");
          const invId = parseInvitationPublicId(id);
          const inv = invId ? await store.invitation(invId) : null;
          if (!inv || inv.orgId !== orgId || !(await store.closeInvitation(orgId, inv.id, "revoked", now))) throw fail(TEAM_TEXT.invitationNotFound, 404);
          await store.event(orgId, {
            type: "invite.revoked",
            subjectKind: "invitation",
            subjectId: inv.id,
            payload: { invitationId: invitationPublicId(inv.id) },
            description: `Invitation ${invitationPublicId(inv.id)} revoked`,
          });
          return successResponse({ message: TEAM_TEXT.revoked }, requestId);
        }
        return methodNotAllowed(requestId);
      }
      throw new Answer(notFound());
    });
    const sent = afterCommit as (() => Promise<Response | null>) | null;
    return (sent && response.ok ? await sent() : null) ?? response;
  } catch (e) {
    if (e instanceof Answer) return e.response;
    return errorResponse("internal_error", "An unexpected error occurred", 500, requestId);
  }
}

/** /v1/team-invitations/{inv}: Controller::showInvitation (GET) and acceptInvitation (POST), for the signed-in user. */
export async function handleTeamInvitation(
  request: Request,
  env: Env,
  requestId: string,
  actor: ActorContext & { email: string },
  invitationParam: string,
  injected?: TeamDeps,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed(requestId);
  const notFound = () => errorResponse("not_found", "Invitation not found", 404, requestId);
  const invId = parseInvitationPublicId(invitationParam);
  if (!invId) return notFound();
  const deps = injected ?? liveDeps(env, actor, requestId);
  if (!deps) return errorResponse("internal_error", "Service unavailable", 503, requestId);
  try {
    return await deps.run(async (store) => {
      const inv = await store.invitation(invId);
      if (!inv) throw new Answer(notFound());
      const team = await store.team(inv.orgId);
      if (!team) throw new Answer(notFound());
      // abort(400, …): the invitation is for the user whose email it names.
      if (inv.email.toLowerCase() !== actor.email.toLowerCase()) throw new Answer(errorResponse("bad_request", TEAM_TEXT.notAllowedToAccept, 400, requestId));
      const now = deps.now();
      // TeamInvitation::isValid(): an expired invitation is deleted, and says so.
      if (invitationExpired(inv.createdAt, now)) {
        await store.closeInvitation(inv.orgId, inv.id, "expired", now);
        return { expired: true } as const;
      }
      const alreadyMember = (await store.memberBySubject(inv.orgId, actor.subjectId)) !== null;
      const shown = { team: { id: orgPublicId(team.id), name: team.name, slug: team.slug }, role: coolifyRole([inv.role]), alreadyMember };
      if (request.method === "GET") return successResponse(shown, requestId);
      if (!alreadyMember) {
        const memberId = await store.addMember({ orgId: inv.orgId, subjectId: actor.subjectId, subjectType: actor.subjectType, role: inv.role, memberId: deps.id(), assignmentId: deps.id(), now });
        await store.event(inv.orgId, {
          type: "membership.added",
          subjectKind: "member",
          subjectId: memberId,
          payload: { memberId: memberPublicId(memberId), role: inv.role, invitationId: invitationPublicId(inv.id) },
          description: `Member ${memberPublicId(memberId)} joined through invitation ${invitationPublicId(inv.id)}`,
        });
      }
      await store.closeInvitation(inv.orgId, inv.id, "accepted", now);
      await store.event(inv.orgId, {
        type: "invite.accepted",
        subjectKind: "invitation",
        subjectId: inv.id,
        payload: { invitationId: invitationPublicId(inv.id), alreadyMember },
        description: `Invitation ${invitationPublicId(inv.id)} accepted`,
      });
      return successResponse({ ...shown, accepted: true }, requestId);
    }).then((r) => (r instanceof Response ? r : errorResponse("bad_request", TEAM_TEXT.expired, 400, requestId)));
  } catch (e) {
    if (e instanceof Answer) return e.response;
    return errorResponse("internal_error", "An unexpected error occurred", 500, requestId);
  }
}
