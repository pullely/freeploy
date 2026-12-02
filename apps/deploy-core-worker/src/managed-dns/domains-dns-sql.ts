// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Project/{Application,Service}/Domains.php (persistDomainDnsStatuses,
// dnsResourceForHostname) (Apache-2.0), modified.
//
// DP-213: the managed DNS steps of the Domains pages over the org's database: each step its own transaction (Cloudflare
// is asked between them), the integration token decrypted with the org's key inside the step that needs it, and the
// rows' DNS statuses written to applications.domain_dns_statuses or service_applications.domain_dns_statuses.
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import {
  findApplicationConfiguration,
  findDnsApplication,
  findDnsService,
  listServiceApplicationDnsStatuses,
  updateApplicationConfiguration,
  updateServiceApplicationDnsStatuses,
  withOrg,
} from "@saas/db/deploy";
import type { Env } from "../env.js";
import type { ProviderNetwork } from "../api-v1/cloud-providers.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { newPublicId } from "../helpers/names.js";
import { dohResolver } from "../s3-storages/safe-url.js";
import type { DnsResolver } from "./addresses.js";
import { urlHost } from "./service.js";
import type { DomainsDnsContext, DomainsDnsKind, DomainsDnsOutcome } from "./domains-dns.js";

const NETWORK: ProviderNetwork = { fetch: (input, init) => fetch(input, init), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };

/** One org's DNS steps; `net` and `resolve` are replaceable for tests. */
export function domainsDnsContextOf(env: Env, orgId: string, net: ProviderNetwork = NETWORK, resolve: DnsResolver = dohResolver): DomainsDnsContext {
  return {
    deps: {
      run: async (fn) => {
        const db = createSqlExecutor(env.PLATFORM_DB!);
        try {
          return await withOrg(db, orgId, fn);
        } finally {
          await db.dispose();
        }
      },
      orgId,
      net,
      resolve,
      decrypt: async (tx, stored) => (stored ? await columnCipher(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, "integration_tokens.token").decrypt(stored) : ""),
      instance: env.ENVIRONMENT,
      newUuid: newPublicId,
    },
    find: (tx, kind, uuid) => (kind === "application" ? findDnsApplication(tx, uuid) : findDnsService(tx, uuid)),
  };
}

type Statuses = Record<string, Record<string, unknown>>;

function decode(value: unknown): Statuses {
  let v = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v) as unknown;
    } catch {
      v = null;
    }
  }
  return v !== null && typeof v === "object" && !Array.isArray(v) ? { ...(v as Statuses) } : {};
}

/** now()->toIso8601String() */
const iso = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, "+00:00");

/** markDnsStatus() over one model's URLs: the rows whose host is the hostname get the status, the message and the time. */
export function markStatuses(fqdn: string | null, stored: unknown, marks: DomainsDnsOutcome["statuses"], expectedIp: string | null, now = new Date()): Statuses | null {
  const statuses = decode(stored);
  let changed = false;
  const urls = (fqdn ?? "").split(",").map((u) => u.trim()).filter((u) => u !== "");
  for (const mark of marks) {
    for (const url of urls) {
      const host = urlHost(url);
      if (typeof host !== "string" || host.toLowerCase() !== mark.hostname.toLowerCase()) continue;
      statuses[url] = { ...(statuses[url] ?? {}), status: mark.status, message: mark.message, expected_ip: statuses[url]?.expected_ip ?? expectedIp, checked_at: iso(now), check_id: null };
      changed = true;
    }
  }
  return changed ? statuses : null;
}

/** persistDomainDnsStatuses() of the marks: the application's, or each service application's that has the hostname. */
export async function storeDnsStatuses(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string, marks: DomainsDnsOutcome["statuses"], expectedIp: string | null): Promise<void> {
  if (marks.length === 0) return;
  await ctx.deps.run(async (tx: SqlExecutor) => {
    if (kind === "application") {
      const row = await findApplicationConfiguration(tx, uuid);
      if (!row) return;
      const next = markStatuses(row.fqdn, row.domain_dns_statuses, marks, expectedIp);
      if (next) await updateApplicationConfiguration(tx, row.id, { domain_dns_statuses: JSON.stringify(next) });
      return;
    }
    const service = await findDnsService(tx, uuid);
    if (!service) return;
    const stored = new Map((await listServiceApplicationDnsStatuses(tx, service.id)).map((r) => [String(r.id), r.domain_dns_statuses]));
    for (const model of service.models) {
      const next = markStatuses(model.fqdn, stored.get(String(model.id)) ?? null, marks, expectedIp);
      if (next) await updateServiceApplicationDnsStatuses(tx, service.id, model.id, next);
    }
  });
}
