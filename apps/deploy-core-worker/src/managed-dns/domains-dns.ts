// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Concerns/InteractsWithDnsProviders.php (openDnsProviderModal,
// createManagedDnsRecord, configureDnsAfterDomainAdd, configureDnsAfterDomainEdit, replaceManagedDnsRecord,
// loadDnsProviderProposals, markDnsPending, markDnsManaged, markDnsStatus, dnsRecordConfigurationFinished,
// releaseManagedDnsForUrl, managedDnsHostnamesOf, releaseManagedDnsForEditedDomains, reportManagedDnsRelease,
// dnsHostnameBusyMessage, findTeamZone, dnsRecordContent), app/Jobs/ConfigureDnsRecordJob.php (handle),
// app/Services/Dns/ManagedDnsRecordCleanup.php (releaseHostname, releaseRemovedHostnames, removedHostnames) and
// resources/views/livewire/project/shared/dns-provider-management.blade.php (Apache-2.0), modified.
//
// DP-213: managed DNS in an application's and a service's Domains pages. After a save (outside its transaction) the
// hostnames a save added get their DNS record at the org's Cloudflare zone — at once when each has exactly one zone
// whose token allows automatic DNS (ConfigureDnsRecordJob, run here in the request), else through the "Configure DNS"
// dialog's proposals — and the hostnames it dropped are released (the record deleted at Cloudflare only when Freeploy
// created it, it did not change and nothing else uses the hostname). The dialog creates a proposal's record, or replaces
// the conflicting record it found. Cloudflare is asked through managed-dns/service.ts (DP-105); the token is decrypted
// inside each step and never answered, logged or stored outside its column.
import type { DeployDnsResource } from "@saas/db/deploy";
import { listCloudflareZones, listManagedDnsRecords, type DeployDnsTokenZoneRow } from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { automaticDnsEnabled, metadataOf } from "../integration-tokens/service.js";
import { isIpv4, parseIpv6 } from "../servers/ip.js";
import { NO_PUBLIC_ADDRESS_MESSAGE, publicAddresses, recordContent, sameAddress, serverDnsAddresses } from "./addresses.js";
import type { DeletionResult } from "./cloudflare.js";
import { createDnsRecord, DnsRecordConflictError, DnsRecordNotFoundError, findZones, hostnameUsers, normalizeHostname, releaseDnsRecord, replaceDnsRecord, urlHost, type DnsDeps } from "./service.js";

export type DomainsDnsKind = "application" | "service";

export const DOMAINS_DNS_MESSAGES = {
  noProvider: "No connected DNS provider can manage the configured domains.",
  noProviderOrIp: "No connected DNS provider or public server IP is available for this domain.",
  noPublicAddress: NO_PUBLIC_ADDRESS_MESSAGE,
  conflictGone: "The DNS conflict is no longer available. Check the record again.",
  created: (hostname: string) => `DNS record created for ${hostname}.`,
  replaced: (hostname: string) => `DNS record replaced for ${hostname}.`,
  adding: (hostname: string) => `Adding DNS record for ${hostname}.`,
  added: (hostname: string) => `DNS record added for ${hostname}.`,
  couldNotAdd: (hostname: string, message: string) => `DNS record could not be added for ${hostname}: ${message}`,
  pending: "A connected DNS provider can create this record.",
  managed: (credential: string) => `DNS record created through ${credential}.`,
  busy: (hostname: string) => `Another DNS change for ${hostname} is in progress. Try again in a few seconds.`,
  /** reportManagedDnsRelease() */
  changedExternally: (change: string) => `The domain was ${change}, but its DNS record changed externally and was left untouched.`,
  failed: (change: string) => `The domain was ${change}, but its DNS record could not be deleted because Cloudflare did not respond. It was left untouched.`,
  releaseBusy: (change: string) => `The domain was ${change}, but another DNS change for the same hostname was in progress. Its DNS record was left untouched.`,
} as const;

/** loadDnsProviderProposals(): one per hostname and zone that manages it. */
export interface DnsProposal {
  hostname: string;
  zoneId: string;
  zone: string;
  credential: string;
  /** dnsRecordContent(): the address the record points to; null when the server has no public one ("Add manually"). */
  target: string | null;
  /** A managed record of the org has the hostname ("Managed by Coolify"). */
  managed: boolean;
}

/** A conflicting record the dialog offers to replace, keyed "hostname|zoneId". */
export interface DnsConflict {
  recordId: string;
  current: string;
  proposed: string;
}

export interface DnsToast {
  type: "success" | "info" | "warning" | "error";
  message: string;
}

/** What the DNS step after a save, or one of the dialog's actions, did. */
export interface DomainsDnsOutcome {
  toasts: DnsToast[];
  /** showDnsProviderModal with these proposals; null: the dialog stays closed. */
  dialog: DnsProposal[] | null;
  conflicts: Record<string, DnsConflict>;
  /** markDnsPending() / markDnsManaged() / markDnsStatus(): each hostname's row status to store. */
  statuses: Array<{ hostname: string; status: "pending" | "ok" | "failed"; message: string }>;
}

/** What the DNS steps reach: the DNS operations' deps, and the resource by kind and uuid. */
export interface DomainsDnsContext {
  deps: DnsDeps;
  find(tx: SqlExecutor, kind: DomainsDnsKind, uuid: string): Promise<DeployDnsResource | null>;
}

const empty = (): DomainsDnsOutcome => ({ toasts: [], dialog: null, conflicts: {}, statuses: [] });
const unique = <T>(list: T[]): T[] => [...new Set(list)];
const conflictKey = (hostname: string, zoneId: string | number) => `${hostname}|${zoneId}`;

/** The hostnames of URLs (parse_url's host, lower case), once each. */
export function hostnamesOfUrls(urls: readonly string[]): string[] {
  return unique(urls.map((u) => urlHost(u)).filter((h): h is string => typeof h === "string" && h !== "").map((h) => h.toLowerCase()));
}

/** managedDnsHostnamesOf(): the resource's hostnames before a save, for the release of those it drops. */
export async function dnsHostnamesBefore(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string): Promise<string[]> {
  const resource = await ctx.deps.run((tx) => ctx.find(tx, kind, uuid));
  return resource ? [...hostnameUsers(resource).keys()] : [];
}

interface Loaded {
  resource: DeployDnsResource;
  zones: DeployDnsTokenZoneRow[];
  target: string | null;
  publicList: string[];
  address: string | null;
  proposals: DnsProposal[];
}

/** loadDnsProviderProposals($hostnames): the zones of each hostname (all of the resource's without), and the record's target. */
async function load(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string, hostnames: string[] | null): Promise<Loaded | null> {
  return ctx.deps.run(async (tx) => {
    const resource = await ctx.find(tx, kind, uuid);
    if (!resource) return null;
    const names = hostnames ?? [...hostnameUsers(resource).keys()];
    const zones = await listCloudflareZones(tx);
    const addresses = await serverDnsAddresses(resource.server, ctx.deps.resolve);
    const target = recordContent(addresses);
    const managed = new Set((await listManagedDnsRecords(tx, names)).map((r) => r.name));
    const proposals = names.flatMap((hostname) =>
      findZones(zones, hostname).map((z) => ({ hostname, zoneId: String(z.id), zone: z.name, credential: z.token_name, target, managed: managed.has(hostname) })),
    );
    return { resource, zones, target, publicList: publicAddresses(addresses), address: addresses.address, proposals };
  });
}

/** findTeamZone($zoneId, $hostname): the org's zone by id, one that manages the hostname when given. */
function teamZone(l: Loaded, zoneId: string, hostname: string | null): DeployDnsTokenZoneRow | null {
  const zones = hostname === null ? l.zones : findZones(l.zones, hostname);
  return zones.find((z) => String(z.id) === String(zoneId)) ?? null;
}

/** isDnsHostnameOfResource(): a hostname of the resource's saved domains. */
const ofResource = (l: Loaded, hostname: string): boolean => hostnameUsers(l.resource).has(hostname);

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** openDnsProviderModal(): the dialog's proposals for every hostname of the resource, or Coolify's error. */
export async function openDnsDialog(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string): Promise<DomainsDnsOutcome | null> {
  const l = await load(ctx, kind, uuid, null);
  if (!l) return null;
  const out = empty();
  if (l.proposals.length === 0) out.toasts.push({ type: "error", message: DOMAINS_DNS_MESSAGES.noProvider });
  else out.dialog = l.proposals;
  return out;
}

/** createManagedDnsRecord(): the proposal's record created (or adopted); a conflict is kept for the dialog's Replace. */
export async function createProposalRecord(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string, rawHostname: string, zoneId: string, requested: string | null): Promise<DomainsDnsOutcome | null> {
  const hostname = rawHostname.toLowerCase();
  const l = await load(ctx, kind, uuid, null);
  if (!l) return null;
  const out = empty();
  if (l.publicList.length === 0) return { ...out, toasts: [{ type: "error", message: DOMAINS_DNS_MESSAGES.noPublicAddress }] };
  const zone = teamZone(l, zoneId, hostname);
  // dnsRecordContent($content): the first public address, or the requested one when it is one of them.
  const content = requested === null ? l.target : (l.publicList.find((a) => sameAddress(a, requested)) ?? null);
  if (zone === null || content === null || !ofResource(l, hostname)) return { ...out, toasts: [{ type: "error", message: DOMAINS_DNS_MESSAGES.noProviderOrIp }] };
  try {
    await createDnsRecord(ctx.deps, l.resource, hostname, zone.token_uuid, content);
    out.statuses.push({ hostname, status: "ok", message: DOMAINS_DNS_MESSAGES.managed(zone.token_name) });
    out.toasts.push({ type: "success", message: DOMAINS_DNS_MESSAGES.created(hostname) });
  } catch (e) {
    if (e instanceof DnsRecordConflictError) out.conflicts[conflictKey(hostname, zone.id)] = { recordId: e.providerRecordId, current: e.currentValue, proposed: e.proposedValue };
    else out.toasts.push({ type: "error", message: errorText(e) });
  }
  out.dialog = (await load(ctx, kind, uuid, null))?.proposals ?? l.proposals;
  return out;
}

/** replaceManagedDnsRecord(): the conflict the dialog showed (sent back by it, checked again at Cloudflare) replaced. */
export async function replaceProposalRecord(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string, rawHostname: string, zoneId: string, conflict: DnsConflict | null): Promise<DomainsDnsOutcome | null> {
  const hostname = rawHostname.toLowerCase();
  const l = await load(ctx, kind, uuid, null);
  if (!l) return null;
  const out = empty();
  if (l.publicList.length === 0) return { ...out, toasts: [{ type: "error", message: DOMAINS_DNS_MESSAGES.noPublicAddress }] };
  const zone = teamZone(l, zoneId, hostname);
  const content = conflict === null ? null : (l.publicList.find((a) => sameAddress(a, conflict.proposed)) ?? null);
  if (conflict === null || zone === null || content === null || !ofResource(l, hostname)) return { ...out, toasts: [{ type: "error", message: DOMAINS_DNS_MESSAGES.conflictGone }] };
  try {
    await replaceDnsRecord(ctx.deps, l.resource, hostname, zone.token_uuid, conflict.recordId, conflict.current, content);
    out.toasts.push({ type: "success", message: DOMAINS_DNS_MESSAGES.replaced(hostname) });
  } catch (e) {
    out.toasts.push({ type: "error", message: errorText(e) });
  }
  out.dialog = (await load(ctx, kind, uuid, null))?.proposals ?? l.proposals;
  return out;
}

/**
 * configureDnsAfterDomainAdd(): the added URLs' hostnames with a zone of the org. None, or a server address that is not
 * an IP: false (the caller runs its DNS checks). No public address: a warning, false. Else the rows are pending, and
 * either each hostname has exactly one zone whose token allows automatic DNS and its record is made now
 * (ConfigureDnsRecordJob), or the dialog opens with the proposals. True: DNS is handled here.
 */
export async function configureDnsAfterAdd(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string, urls: readonly string[], out: DomainsDnsOutcome = empty()): Promise<{ handled: boolean; outcome: DomainsDnsOutcome }> {
  const hostnames = hostnamesOfUrls(urls);
  const l = hostnames.length ? await load(ctx, kind, uuid, hostnames) : null;
  if (!l || l.proposals.length === 0) return { handled: false, outcome: out };
  if (l.address === null || l.address === "" || (!isIpv4(l.address) && parseIpv6(l.address) === null)) return { handled: false, outcome: out };
  if (l.target === null) {
    out.toasts.push({ type: "warning", message: DOMAINS_DNS_MESSAGES.noPublicAddress });
    return { handled: false, outcome: out };
  }
  for (const hostname of hostnames) out.statuses.push({ hostname, status: "pending", message: DOMAINS_DNS_MESSAGES.pending });
  const byHostname = new Map<string, DnsProposal[]>();
  for (const p of l.proposals) byHostname.set(p.hostname, [...(byHostname.get(p.hostname) ?? []), p]);
  const automatic = [...byHostname.values()].every((ps) => {
    if (ps.length !== 1) return false;
    const zone = teamZone(l, ps[0]!.zoneId, null);
    return zone !== null && automaticDnsEnabled(zone.token_provider, metadataOf(zone.token_metadata));
  });
  if (!automatic) {
    out.dialog = l.proposals;
    return { handled: true, outcome: out };
  }
  for (const proposal of l.proposals) {
    const zone = teamZone(l, proposal.zoneId, null);
    if (zone === null) continue;
    out.toasts.push({ type: "info", message: DOMAINS_DNS_MESSAGES.adding(proposal.hostname) });
    // ConfigureDnsRecordJob::handle(), then dnsRecordConfigurationFinished() with what it broadcast.
    try {
      await createDnsRecord(ctx.deps, l.resource, proposal.hostname, zone.token_uuid, l.target);
      out.statuses.push({ hostname: proposal.hostname, status: "ok", message: DOMAINS_DNS_MESSAGES.managed(zone.token_name) });
      out.toasts.push({ type: "success", message: DOMAINS_DNS_MESSAGES.added(proposal.hostname) });
    } catch (e) {
      if (e instanceof DnsRecordConflictError) {
        out.conflicts[conflictKey(proposal.hostname, zone.id)] = { recordId: e.providerRecordId, current: e.currentValue, proposed: e.proposedValue };
        out.dialog = l.proposals;
      }
      const message = errorText(e);
      out.statuses.push({ hostname: proposal.hostname, status: "failed", message });
      out.toasts.push({ type: "error", message: DOMAINS_DNS_MESSAGES.couldNotAdd(proposal.hostname, message) });
    }
  }
  return { handled: true, outcome: out };
}

/** releaseHostname(): one hostname's release; no managed record of the resource is nothing to release. */
async function releaseOne(ctx: DomainsDnsContext, resource: DeployDnsResource, hostname: string, deleteRecord: boolean): Promise<DeletionResult | null> {
  try {
    return await releaseDnsRecord(ctx.deps, resource, hostname, deleteRecord);
  } catch (e) {
    if (e instanceof DnsRecordNotFoundError) return null;
    throw e;
  }
}

/** reportManagedDnsRelease() */
function report(out: DomainsDnsOutcome, result: DeletionResult | null, change: "removed" | "updated"): void {
  if (result === "changed_externally") out.toasts.push({ type: "warning", message: DOMAINS_DNS_MESSAGES.changedExternally(change) });
  else if (result === "failed") out.toasts.push({ type: "warning", message: DOMAINS_DNS_MESSAGES.failed(change) });
  else if (result === "busy") out.toasts.push({ type: "warning", message: DOMAINS_DNS_MESSAGES.releaseBusy(change) });
}

/** ManagedDnsRecordCleanup::worseResult() */
function worse(a: DeletionResult | null, b: DeletionResult | null): DeletionResult | null {
  const rank = (r: DeletionResult | null) => (r === "failed" ? 4 : r === "busy" ? 3 : r === "changed_externally" ? 2 : r === null ? 0 : 1);
  return rank(b) > rank(a) ? b : a;
}

/** releaseManagedDnsForUrl(): a removed domain's hostname, its record deleted only with "Also delete the DNS record". */
export async function releaseRemovedDomain(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string, url: string, deleteRecord: boolean): Promise<DomainsDnsOutcome> {
  const out = empty();
  const host = urlHost(url);
  if (typeof host !== "string" || host === "") return out;
  const resource = await ctx.deps.run((tx) => ctx.find(tx, kind, uuid));
  if (!resource || hostnameUsers(resource).has(normalizeHostname(host))) return out;
  try {
    report(out, await releaseOne(ctx, resource, host, deleteRecord), "removed");
  } catch {
    report(out, "failed", "removed");
  }
  return out;
}

/**
 * updateDomain()'s DNS: releaseManagedDnsForEditedDomains() — the hostnames the edit dropped, released with the safe
 * default — then configureDnsAfterDomainEdit(): the URLs whose hostname is new get DNS as added ones. Answers the URLs
 * that still need the caller's DNS check.
 */
export async function dnsAfterEdit(ctx: DomainsDnsContext, kind: DomainsDnsKind, uuid: string, urls: readonly string[], previousHostnames: readonly string[]): Promise<{ urls: string[]; outcome: DomainsDnsOutcome }> {
  const out = empty();
  const resource = await ctx.deps.run((tx) => ctx.find(tx, kind, uuid));
  if (resource) {
    const current = hostnameUsers(resource);
    let worst: DeletionResult | null = null;
    for (const hostname of previousHostnames.filter((h) => !current.has(h))) {
      try {
        worst = worse(worst, await releaseOne(ctx, resource, hostname, true));
      } catch {
        worst = worse(worst, "failed");
      }
    }
    report(out, worst, "updated");
  }
  const added = urls.filter((url) => {
    const host = urlHost(url);
    return typeof host === "string" && !previousHostnames.includes(host.toLowerCase());
  });
  if (added.length === 0) return { urls: [...urls], outcome: out };
  const { handled } = await configureDnsAfterAdd(ctx, kind, uuid, added, out);
  return { urls: handled ? urls.filter((u) => !added.includes(u)) : [...urls], outcome: out };
}

export { DnsRecordConflictError };
