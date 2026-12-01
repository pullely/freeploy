// Derived from coollabsio/coolify@91b7e3e:app/Models/ApplicationPreview.php (generatedPreviewDomain) (Apache-2.0),
// modified.
//
// The domain a preview gets from the application's preview URL template: shared by the webhook (github-webhook.ts), the
// Previews page and the API, and the deployment engine (generate_preview_fqdn() in the job's constructor, DP-143).
import { parseUrl } from "../s3-storages/safe-url.js";

/** ApplicationPreview::generatedPreviewDomain(): the template with {{random}}, {{domain}} and {{pr_id}}, and the source's port. */
export function generatedPreviewDomain(sourceDomain: string, template: string | null, pullRequestId: number, overrides: Record<string, number> | null, random: string): { url: string; port: number | null } {
  const parsed = parseUrl(sourceDomain) ?? {};
  const host = parsed.host ?? "";
  let schema = parsed.scheme ?? "";
  const urlPath = parsed.path ?? "";
  const path = urlPath !== "" && urlPath !== "/" ? urlPath : "";
  let fqdn = (template ?? "{{pr_id}}.{{domain}}").split("{{random}}").join(random).split("{{domain}}").join(host).split("{{pr_id}}").join(String(pullRequestId));
  const m = /^(https?):\/\/(.*)$/is.exec(fqdn);
  if (m) {
    schema = m[1]!.toLowerCase();
    fqdn = m[2]!;
  }
  const canonical = parsed.port === undefined ? sourceDomain : sourceDomain.replace(`:${parsed.port}`, "");
  const port = parsed.port ?? overrides?.[canonical] ?? null;
  return { url: `${schema}://${fqdn}${path}`, port: port === null ? null : Math.trunc(Number(port)) };
}
