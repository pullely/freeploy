// Derived from coollabsio/coolify@91b7e3e:app/Models/ApplicationPreview.php (generate_preview_fqdn_compose, as the
// webhook, the Previews page and the API run it on a preview they just created or found) (Apache-2.0), modified.
//
// DP-149: the domains of a Docker Compose application's preview, from a page, the API or a webhook: the application's
// Compose rows loaded, generate_preview_fqdn_compose() run on them (its pull request parse adds the preview's
// variables and volumes as Coolify's does), the rows written back and the preview saved — all in the caller's
// transaction. The deployment engine does the same in its own steps (deployments/engine.ts).
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { findApplicationPreviewSettings, findDeploymentApplicationById, updateApplicationPreview } from "@saas/db/deploy";
import { composeParserContextOf } from "../deployments/engine.js";
import { newPublicId } from "../helpers/names.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { generatePreviewFqdnCompose, type PreviewComposeDomains } from "./compose-parser.js";
import { loadApplicationComposeRows, writeApplicationComposeRows } from "./compose-rows.js";

export interface ComposePreviewRow {
  id: string | number;
  pull_request_id: number;
  fqdn: string | null;
  docker_compose_domains: string | null;
  domain_port_overrides: unknown;
  keeps_production_values?: boolean | null;
}

const overridesOf = (value: unknown): Record<string, number> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, number>) : null);

/**
 * $preview->generate_preview_fqdn_compose($generateWithoutApplicationDomain, $keepExistingDomains): the preview's
 * docker_compose_domains, fqdn and domain_port_overrides saved. Null when the application is gone.
 */
export async function generateComposePreviewDomains(
  tx: SqlExecutor,
  orgId: string,
  secret: string | undefined,
  applicationId: string | number,
  preview: ComposePreviewRow,
  flags: { generateWithoutApplicationDomain?: boolean; keepExistingDomains?: boolean; created?: boolean } = {},
  now: Date = new Date(),
): Promise<PreviewComposeDomains | null> {
  const application = await findDeploymentApplicationById(tx, applicationId);
  if (!application) return null;
  const settings = await findApplicationPreviewSettings(tx, applicationId);
  const ciphers = { variables: columnCipher(tx, orgId, secret, "environment_variables.value"), content: columnCipher(tx, orgId, secret, "local_file_volumes.content") };
  const loaded = await loadApplicationComposeRows(tx, applicationId, ciphers);
  if (!loaded) return null;
  // ApplicationPreview::create(['docker_compose_domains' => $application->docker_compose_domains, …]) of a new preview.
  const previewDomains = flags.created ? loaded.store.application.docker_compose_domains : preview.docker_compose_domains;
  const generateFlags = { generateWithoutApplicationDomain: Boolean(flags.generateWithoutApplicationDomain), keepExistingDomains: Boolean(flags.keepExistingDomains) };
  let domains: PreviewComposeDomains;
  try {
    domains = generatePreviewFqdnCompose(
      loaded.store,
      composeParserContextOf(application, now),
      { pull_request_id: preview.pull_request_id, fqdn: preview.fqdn, docker_compose_domains: previewDomains, domain_port_overrides: overridesOf(preview.domain_port_overrides), keeps_production_values: Boolean(preview.keeps_production_values) },
      { publicPullRequests: settings?.is_pr_deployments_public_enabled ?? false, previewUrlTemplate: settings?.preview_url_template ?? null, newPublicId, ...generateFlags },
    );
  } finally {
    // Coolify's parser saves row by row, so what it changed before a throw stays.
    await writeApplicationComposeRows(tx, orgId, loaded, ciphers);
  }
  await updateApplicationPreview(tx, preview.id, { docker_compose_domains: domains.docker_compose_domains, fqdn: domains.fqdn, domain_port_overrides: domains.domain_port_overrides });
  return domains;
}
