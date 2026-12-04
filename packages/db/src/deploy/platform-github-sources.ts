// The Freeploy GitHub App as a Git source (freeploy-coolify-parity DP6, DP-246) — Freeploy's own, no Coolify origin.
//
// Coolify registers one GitHub App per team from a manifest. Freeploy also has ONE platform GitHub App, installed on any
// account or organization, whose connection to an org lives in integrations-worker. Each connection of an org appears
// as a deploy.github_apps row (the platform App's id, the installation, its account and granted permissions; no
// private key, no webhook secret, no client secret) so everything that serves a GitHub App serves it; the
// deploy.platform_github_sources row (960_deploy_platform_github_sources) says which rows those are and which
// connection each mirrors. Every function takes withOrg()'s transaction, except the …ByConnection lookup a webhook relay
// makes inside the org it was routed to (still withOrg()).
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";
import type { DeployGithubAppRow } from "./git-sources.js";

const NOW = "date_trunc('second', timezone('UTC', now()))";

export interface PlatformGithubSourceRow extends SqlRow {
  org_id: string;
  github_app_id: string | number;
  integration_connection_id: string;
}

/** The connection a github_apps row mirrors, or null for a team's own (Coolify) GitHub App. */
export async function findPlatformGithubSource(tx: SqlExecutor, githubAppId: string | number): Promise<PlatformGithubSourceRow | null> {
  const r = await tx.execute<PlatformGithubSourceRow>("SELECT org_id, github_app_id, integration_connection_id FROM deploy.platform_github_sources WHERE github_app_id = $1", [githubAppId]);
  return r.rows[0] ?? null;
}

/** The source row of a connection in the org. */
export async function findPlatformGithubSourceByConnection(tx: SqlExecutor, connectionId: string): Promise<PlatformGithubSourceRow | null> {
  const r = await tx.execute<PlatformGithubSourceRow>("SELECT org_id, github_app_id, integration_connection_id FROM deploy.platform_github_sources WHERE integration_connection_id = $1", [connectionId]);
  return r.rows[0] ?? null;
}

/** The org's platform sources, oldest first. */
export async function listPlatformGithubSources(tx: SqlExecutor): Promise<PlatformGithubSourceRow[]> {
  const r = await tx.execute<PlatformGithubSourceRow>("SELECT org_id, github_app_id, integration_connection_id FROM deploy.platform_github_sources ORDER BY github_app_id");
  return r.rows;
}

/** What a platform source row holds of its connection (the installation's facts, as integrations-worker reports them). */
export interface PlatformGithubAppFacts {
  name: string;
  /** The installation's account when it is an organization (organization runners register there), else null. */
  organization: string | null;
  apiUrl: string;
  htmlUrl: string;
  appId: number | null;
  installationId: number | null;
  installationAccount: string | null;
  contents: string | null;
  metadata: string | null;
  pullRequests: string | null;
  administration: string | null;
  deployments: string | null;
  organizationSelfHostedRunners: string | null;
  actions: string | null;
}

/** A new github_apps row for a connection, and its platform_github_sources row. */
export async function insertPlatformGithubApp(tx: SqlExecutor, orgId: string, uuid: string, connectionId: string, f: PlatformGithubAppFacts): Promise<DeployGithubAppRow> {
  const r = await tx.execute<DeployGithubAppRow>(
    `INSERT INTO deploy.github_apps (uuid, name, organization, api_url, html_url, custom_user, custom_port, app_id, installation_id, installation_account,
       is_system_wide, is_public, contents, metadata, pull_requests, administration, deployments, organization_self_hosted_runners, actions, org_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'git', 22, $6, $7, $8, false, false, $9, $10, $11, $12, $13, $14, $15, $16, ${NOW}, ${NOW}) RETURNING *`,
    [uuid, f.name, f.organization, f.apiUrl, f.htmlUrl, f.appId, f.installationId, f.installationAccount, f.contents, f.metadata, f.pullRequests, f.administration, f.deployments, f.organizationSelfHostedRunners, f.actions, orgId],
  );
  const row = r.rows[0]!;
  await linkPlatformGithubSource(tx, orgId, row.id, connectionId);
  return row;
}

/** The row now mirrors this connection (a new link, or a reconnect of the same account). */
export async function linkPlatformGithubSource(tx: SqlExecutor, orgId: string, githubAppId: string | number, connectionId: string): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.platform_github_sources (org_id, github_app_id, integration_connection_id) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, github_app_id) DO UPDATE SET integration_connection_id = EXCLUDED.integration_connection_id, updated_at = now()`,
    [orgId, githubAppId, connectionId],
  );
}

/** The installation's facts on the row, as they are now. */
export async function updatePlatformGithubApp(tx: SqlExecutor, githubAppId: string | number, f: PlatformGithubAppFacts): Promise<void> {
  await tx.execute(
    `UPDATE deploy.github_apps SET organization = $2, api_url = $3, html_url = $4, app_id = $5, installation_id = $6, installation_account = $7, contents = $8, metadata = $9,
       pull_requests = $10, administration = $11, deployments = $12, organization_self_hosted_runners = $13, actions = $14, updated_at = ${NOW}
     WHERE id = $1 AND (organization IS DISTINCT FROM $2 OR api_url IS DISTINCT FROM $3 OR html_url IS DISTINCT FROM $4 OR app_id IS DISTINCT FROM $5 OR installation_id IS DISTINCT FROM $6
       OR installation_account IS DISTINCT FROM $7 OR contents IS DISTINCT FROM $8 OR metadata IS DISTINCT FROM $9 OR pull_requests IS DISTINCT FROM $10 OR administration IS DISTINCT FROM $11
       OR deployments IS DISTINCT FROM $12 OR organization_self_hosted_runners IS DISTINCT FROM $13 OR actions IS DISTINCT FROM $14)`,
    [githubAppId, f.organization, f.apiUrl, f.htmlUrl, f.appId, f.installationId, f.installationAccount, f.contents, f.metadata, f.pullRequests, f.administration, f.deployments, f.organizationSelfHostedRunners, f.actions],
  );
}

/** A connection that is gone (revoked) leaves its source without an installation: "Setup incomplete", nothing minted. */
export async function clearPlatformGithubInstallation(tx: SqlExecutor, githubAppId: string | number): Promise<void> {
  await tx.execute(`UPDATE deploy.github_apps SET installation_id = NULL, updated_at = ${NOW} WHERE id = $1 AND installation_id IS NOT NULL`, [githubAppId]);
}

// ── DP-271: the deliveries acted on (991_deploy_platform_github_deliveries) ──────────────────────────────────────

/**
 * Claims a relayed delivery in the org, inside the transaction that acts on it: true the first time, false when the
 * delivery was already acted on (a retried relay). A concurrent claim of the same delivery waits for the first
 * transaction and then answers false; a rolled-back attempt leaves no row, so its retry claims it.
 */
export async function claimPlatformGithubDelivery(tx: SqlExecutor, orgId: string, deliveryId: string, event: string): Promise<boolean> {
  const r = await tx.execute(
    "INSERT INTO deploy.platform_github_deliveries (org_id, delivery_id, event) VALUES ($1, $2, $3) ON CONFLICT (org_id, delivery_id) DO NOTHING RETURNING delivery_id",
    [orgId, deliveryId, event],
  );
  return r.rowCount > 0;
}

/** The answer the delivery got, on its claimed row. */
export async function recordPlatformGithubDeliveryAnswer(tx: SqlExecutor, orgId: string, deliveryId: string, status: number): Promise<void> {
  await tx.execute("UPDATE deploy.platform_github_deliveries SET answer_status = $3 WHERE org_id = $1 AND delivery_id = $2", [orgId, deliveryId, status]);
}

/** asPlatformAdmin(): forgets the deliveries older than `before` (a relay is retried for about half an hour). */
export async function prunePlatformGithubDeliveries(tx: SqlExecutor, before: Date): Promise<number> {
  const r = await tx.execute<{ n: number }>("WITH d AS (DELETE FROM deploy.platform_github_deliveries WHERE created_at < $1 RETURNING 1) SELECT count(*)::int AS n FROM d", [before.toISOString()]);
  return Number(r.rows[0]?.n ?? 0);
}
