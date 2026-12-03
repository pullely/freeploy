// The Freeploy GitHub App's sources of an org, kept in step with the org's connections (DP-246) — Freeploy's own.
//
// integrations-worker owns the connection (one per installation of the platform App, made from the console's Sources
// page); deploy-core-worker mirrors each ACTIVE connection as a GitHub App source, so the source exists as soon as the
// install completes, with no manifest and no per-team App. Run whenever the org's sources are read (the Sources page,
// the new-resource repository picker, a source's page) and when a relayed webhook names a connection that has no source
// yet. Idempotent; it never deletes a source (applications point at it): a connection that is gone leaves its source
// without an installation ("Setup incomplete", nothing minted), and connecting the same GitHub account again relinks it.
import type { DeployGithubAppRow, PlatformGithubAppFacts, PlatformGithubSourceRow } from "@saas/db/deploy";
import { newPublicId } from "../helpers/names.js";
import type { PlatformGithubAppInfo, PlatformGithubConnection } from "./platform-github.js";

/** The org's rows the sync reads and writes (withOrg's transaction). */
export interface PlatformSourceStore {
  links(): Promise<PlatformGithubSourceRow[]>;
  app(id: string | number): Promise<DeployGithubAppRow | null>;
  insert(uuid: string, connectionId: string, facts: PlatformGithubAppFacts): Promise<DeployGithubAppRow>;
  link(githubAppId: string | number, connectionId: string): Promise<void>;
  update(githubAppId: string | number, facts: PlatformGithubAppFacts): Promise<void>;
  clear(githubAppId: string | number): Promise<void>;
}

/** The source's name: the account the App is installed on. */
export const platformSourceName = (accountLogin: string | null): string => (accountLogin ? `Freeploy GitHub App (${accountLogin})` : "Freeploy GitHub App");

const level = (permissions: Record<string, unknown> | null, key: string): string | null => {
  const value = permissions?.[key];
  return value === "read" || value === "write" || value === "admin" ? value : null;
};

/** What a source row holds of a connection. */
export function platformAppFacts(app: PlatformGithubAppInfo, c: PlatformGithubConnection): PlatformGithubAppFacts {
  const p = c.permissions;
  return {
    name: platformSourceName(c.accountLogin),
    // Organization runners register on the organization the App is installed on (GithubRunnerApi).
    organization: c.accountType === "Organization" ? c.accountLogin : null,
    apiUrl: app.apiUrl,
    htmlUrl: app.htmlUrl,
    appId: app.appId,
    installationId: c.installationId,
    installationAccount: c.accountLogin,
    contents: level(p, "contents"),
    metadata: level(p, "metadata"),
    pullRequests: level(p, "pull_requests"),
    administration: level(p, "administration"),
    deployments: level(p, "deployments"),
    organizationSelfHostedRunners: level(p, "organization_self_hosted_runners"),
    actions: level(p, "actions"),
  };
}

/** One pass; `listed` null (integrations-worker unreachable) changes nothing. Answers the sources it touched. */
export async function syncPlatformGithubSources(store: PlatformSourceStore, listed: { app: PlatformGithubAppInfo; connections: PlatformGithubConnection[] } | null): Promise<{ inserted: number; relinked: number; cleared: number }> {
  const out = { inserted: 0, relinked: 0, cleared: 0 };
  if (!listed) return out;
  const live = listed.connections.filter((c) => c.status === "active" && c.installationId !== null && !c.suspendedAt);
  const liveIds = new Set(live.map((c) => c.id));
  const links = await store.links();
  const byConnection = new Map(links.map((l) => [l.integration_connection_id, l]));
  const stale = links.filter((l) => !liveIds.has(l.integration_connection_id));
  for (const c of live) {
    const facts = platformAppFacts(listed.app, c);
    const existing = byConnection.get(c.id);
    if (existing) {
      await store.update(existing.github_app_id, facts);
      continue;
    }
    // The same GitHub account connected again: the source its applications use carries on.
    let relinked = false;
    for (const l of stale) {
      const row = await store.app(l.github_app_id);
      if (row && c.accountLogin !== null && row.installation_account === c.accountLogin) {
        await store.link(l.github_app_id, c.id);
        await store.update(l.github_app_id, facts);
        stale.splice(stale.indexOf(l), 1);
        out.relinked++;
        relinked = true;
        break;
      }
    }
    if (relinked) continue;
    await store.insert(newPublicId(), c.id, facts);
    out.inserted++;
  }
  for (const l of stale) {
    await store.clear(l.github_app_id);
    out.cleared++;
  }
  return out;
}
