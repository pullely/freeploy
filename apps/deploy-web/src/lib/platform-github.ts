// The Freeploy GitHub App in the console (freeploy-coolify-parity DP6, DP-248) — Freeploy's own, no Coolify origin.
//
// One GitHub App, registered by Freeploy, installable on any account or organization; an org connects it once and the
// connection appears as a GitHub source. Connecting is integrations-worker's flow through api-edge: POST
// /v1/organizations/{org}/integrations/github/connect answers the App's install URL (a signed, single-use state in it),
// which opens in a popup where the person picks the account and the repositories and confirms on GitHub; when the popup
// closes, the Sources list is read again (deploy-core-worker mirrors the new connection as a source on that read).
// Disconnecting is DELETE /v1/organizations/{org}/integrations/{int_…}. Coolify's per-team GitHub App stays available
// as the alternative ("Your own GitHub App").

export interface PlatformSourceLike {
  kind: string;
  platform?: boolean;
  registered: boolean;
}

export const PLATFORM_GITHUB = {
  name: "Freeploy GitHub App",
  menuLabel: "GitHub (Freeploy GitHub App)",
  ownAppLabel: "Your own GitHub App",
  description: "Install the Freeploy GitHub App on your GitHub account or organization and choose its repositories. No App to register.",
  connectLabel: "Connect GitHub",
  managedNote: "This source is your organization's connection to the Freeploy GitHub App. Its installation, repositories and permissions are managed on GitHub.",
  disconnectConfirm: "Disconnect the Freeploy GitHub App from this organization? Applications using this source stop deploying until GitHub is connected again.",
  popupBlocked: "Allow pop-ups for this site to connect GitHub, then try again.",
} as const;

/** The connect endpoint of an org (integrations-worker through api-edge). */
export const platformConnectApi = (orgId: string | undefined): string => `/v1/organizations/${orgId ?? ""}/integrations/github/connect`;

/** The connection's own endpoint (disconnect). */
export const platformConnectionApi = (orgId: string | undefined, connectionId: string): string => `/v1/organizations/${orgId ?? ""}/integrations/${encodeURIComponent(connectionId)}`;

/** What a refused connect means to the person. */
export function connectErrorMessage(error: { status: number; messages: string[]; details?: Record<string, unknown> }): string {
  const reason = error.details?.reason;
  if (error.status === 412 && reason === "not_configured") return "The Freeploy GitHub App is not available in this environment yet.";
  if (error.status === 412) return "Your plan does not include the GitHub integration.";
  if (error.status === 409) return "This GitHub account is already connected to your organization.";
  if (error.status === 404) return "You don't have permission to connect GitHub for this organization.";
  return error.messages[0] ?? "Could not start connecting GitHub.";
}

/**
 * The sources the repository picker offers (GithubPrivateRepository::mount(): registered, private GitHub Apps), the
 * Freeploy GitHub App's first — the default.
 */
export function pickerSources<T extends PlatformSourceLike>(sources: readonly T[]): T[] {
  const github = sources.filter((s) => s.kind === "github" && s.registered);
  return [...github.filter((s) => s.platform), ...github.filter((s) => !s.platform)];
}

/** The source the picker opens with: the only one, or the only Freeploy GitHub App source; otherwise the person chooses. */
export function defaultPickerSource<T extends PlatformSourceLike>(sources: readonly T[]): T | null {
  const offered = pickerSources(sources);
  if (offered.length === 1) return offered[0]!;
  const platform = offered.filter((s) => s.platform);
  return platform.length === 1 && offered.length === platform.length ? platform[0]! : null;
}

/** The popup's features: a centred window the size of GitHub's install page. */
export function popupFeatures(screen: { width: number; height: number }, width = 1020, height = 760): string {
  const left = Math.max(0, Math.round((screen.width - width) / 2));
  const top = Math.max(0, Math.round((screen.height - height) / 2));
  return `popup=yes,width=${width},height=${height},left=${left},top=${top}`;
}
