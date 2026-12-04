// Derived from coollabsio/coolify@91b7e3e:resources/views/components/team/avatar.blade.php and
// resources/views/livewire/switch-team.blade.php (Apache-2.0), modified.
//
// DP-268: the team switcher's <x-team.avatar>: the team's avatar where it has one (`avatar_path`; in Freeploy the
// data URL membership-worker's GET /team answers, DP-214), else the first letter of its name.

/** What the layout reads: membership-worker's Team\Index (GET /v1/organizations/{org}/team). */
export interface TeamAvatarAnswer {
  team?: { avatar?: string | null };
}

export const teamAvatarPath = (orgId: string): string => `/v1/organizations/${orgId}/team`;

/** The avatar to show: a data URL of an image, or null for the initial. */
export function teamAvatarOf(answer: TeamAvatarAnswer | null | undefined): string | null {
  const avatar = answer?.team?.avatar;
  return typeof avatar === "string" && avatar.startsWith("data:image/") ? avatar : null;
}

/** A write that can change the avatar: Team\Index's uploadAvatar() / removeAvatar(). */
export function changesTeamAvatar(path: string, orgId: string): boolean {
  const p = path.split("?")[0] ?? "";
  return p === `${teamAvatarPath(orgId)}/avatar`;
}
