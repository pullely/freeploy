// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Project/{Application,Service}/Domains.php (addDomain,
// updateDomain, removeDomain, removeDomainByKey: where they call InteractsWithDnsProviders) (Apache-2.0), modified.
//
// DP-213: what the Domains pages' PATCH does about managed DNS around a save — the resource's URLs and hostnames read
// before it, then (after its transaction) the DNS step of the action: addDomain's configureDnsAfterDomainAdd(),
// updateDomain's release of the dropped hostnames and configureDnsAfterDomainEdit(), removeDomain's
// releaseManagedDnsForUrl() — and the Configure DNS dialog's two actions (createDnsRecord, replaceDnsRecord).
import { hostnameUsers } from "./service.js";
import { configureDnsAfterAdd, createProposalRecord, dnsAfterEdit, releaseRemovedDomain, replaceProposalRecord, type DnsConflict, type DomainsDnsContext, type DomainsDnsKind, type DomainsDnsOutcome } from "./domains-dns.js";
import { storeDnsStatuses } from "./domains-dns-sql.js";

/** The Configure DNS dialog's actions, sent to the Domains page's PATCH as its own. */
export const DNS_DIALOG_ACTIONS = ["createDnsRecord", "replaceDnsRecord"] as const;
/** The saves with a DNS step. */
const DNS_SAVES = ["add", "update", "remove"];

export interface DnsBefore {
  urls: string[];
  hostnames: string[];
}

const split = (fqdn: string | null): string[] =>
  (fqdn ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter((u) => u !== "");

/** The resource's URLs and hostnames before a save with a DNS step; null for any other action. */
export async function dnsBefore(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string, action: unknown): Promise<DnsBefore | null> {
  if (!DNS_SAVES.includes(String(action))) return null;
  const resource = await ctx.deps.run((tx) => ctx.find(tx, kind, uuid));
  if (!resource) return null;
  return { urls: resource.models.flatMap((m) => split(m.fqdn)), hostnames: [...hostnameUsers(resource).keys()] };
}

/**
 * The DNS step after a save (its transaction done): the URLs it added get DNS, the hostnames it dropped are released.
 * `handled`: the added URLs' DNS is managed here, so the page's own DNS check of them does not apply.
 */
export async function dnsAfterSave(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string, body: Record<string, unknown>, before: DnsBefore, serverIp: string | null): Promise<{ outcome: DomainsDnsOutcome; handled: boolean } | null> {
  const resource = await ctx.deps.run((tx) => ctx.find(tx, kind, uuid));
  if (!resource) return null;
  const after = resource.models.flatMap((m) => split(m.fqdn));
  const added = after.filter((u) => !before.urls.includes(u));
  let outcome: DomainsDnsOutcome;
  let handled = false;
  if (body.action === "add") {
    const r = await configureDnsAfterAdd(ctx, kind, uuid, added);
    outcome = r.outcome;
    handled = r.handled;
  } else if (body.action === "update") {
    const r = await dnsAfterEdit(ctx, kind, uuid, added, before.hostnames);
    outcome = r.outcome;
    handled = r.urls.length < added.length;
  } else {
    outcome = await releaseRemovedDomain(ctx, kind, uuid, typeof body.url === "string" ? body.url : "", body.deleteManagedDns === true);
  }
  await storeDnsStatuses(ctx, kind, uuid, outcome.statuses, serverIp);
  return { outcome, handled };
}

const conflictOf = (v: unknown): DnsConflict | null => {
  if (v === null || typeof v !== "object") return null;
  const c = v as Record<string, unknown>;
  return typeof c.recordId === "string" && typeof c.current === "string" && typeof c.proposed === "string" ? { recordId: c.recordId, current: c.current, proposed: c.proposed } : null;
};

/** createManagedDnsRecord() / replaceManagedDnsRecord(): the dialog's action, its statuses stored; null: not the org's. */
export async function dnsDialogAction(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string, body: Record<string, unknown>, serverIp: string | null): Promise<DomainsDnsOutcome | null> {
  const hostname = typeof body.hostname === "string" ? body.hostname : "";
  const zoneId = typeof body.zoneId === "string" || typeof body.zoneId === "number" ? String(body.zoneId) : "";
  const outcome =
    body.action === "createDnsRecord"
      ? await createProposalRecord(ctx, kind, uuid, hostname, zoneId, typeof body.content === "string" ? body.content : null)
      : await replaceProposalRecord(ctx, kind, uuid, hostname, zoneId, conflictOf(body.conflict));
  if (outcome) await storeDnsStatuses(ctx, kind, uuid, outcome.statuses, serverIp);
  return outcome;
}

/** What the page shows of an outcome: its toasts, the dialog and the conflicts (the statuses are in the rows). */
export const dnsAnswer = (o: DomainsDnsOutcome | null) => (o ? { toasts: o.toasts, dialog: o.dialog, conflicts: o.conflicts } : null);
