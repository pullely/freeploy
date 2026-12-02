// DP-213: managed DNS in the Domains pages (InteractsWithDnsProviders) over the DP-105 fixture database
// (api-v1-database.ts): an added hostname with one zone whose token allows automatic DNS gets its record at once
// (ConfigureDnsRecordJob), a conflict opens the "Configure DNS" dialog with the record to replace, a token without
// automatic DNS opens the dialog's proposals, the dialog creates and replaces, a removed domain's record is deleted at
// Cloudflare only on request, an edit releases what it dropped, and the rows' statuses are stored as markDnsStatus()
// stores them. Cloudflare is a fake fetch; each case is rolled back.
import { withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { findDnsApplication, findDnsService } from "@saas/db/deploy";
import { configureDnsAfterAdd, createProposalRecord, dnsAfterEdit, dnsHostnamesBefore, DOMAINS_DNS_MESSAGES, openDnsDialog, releaseRemovedDomain, replaceProposalRecord, type DomainsDnsContext } from "@deploy-core-worker/managed-dns/domains-dns";
import { markStatuses, storeDnsStatuses } from "@deploy-core-worker/managed-dns/domains-dns-sql";
import { dnsAfterSave, dnsAnswer, dnsBefore, dnsDialogAction } from "@deploy-core-worker/managed-dns/domains-dns-route";
import { ownershipCommentFor } from "@deploy-core-worker/managed-dns/cloudflare";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";
import { columnCipher } from "@deploy-core-worker/handlers/cloud-tokens";

const APP = "a1parityimageapp00000001";
const ORG = ORG_UUID[1]!;

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

interface Answer {
  match: RegExp;
  status?: number;
  body: unknown;
}

function context(db: TransactionalSqlExecutor, answers: Answer[]) {
  const requests: string[] = [];
  let n = 0;
  const ctx: DomainsDnsContext = {
    deps: {
      run: (fn) => withOrg(db, ORG, fn),
      orgId: ORG,
      net: {
        fetch: async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const line = `${(init?.method ?? "GET").toUpperCase()} ${url}`;
          requests.push(line);
          const a = answers.find((x) => x.match.test(line));
          return new Response(JSON.stringify(a?.body ?? { success: false }), { status: a ? (a.status ?? 200) : 404, headers: { "content-type": "application/json" } });
        },
        sleep: async () => undefined,
      },
      resolve: async () => ["93.184.216.34"],
      decrypt: async (tx, stored) => columnCipher(tx, ORG, TEST_KEK, "integration_tokens.token").decrypt(stored),
      instance: "test",
      newUuid: () => `m9paritydnsnew${String(++n).padStart(10, "0")}`,
    },
    find: (tx, kind, uuid) => (kind === "application" ? findDnsApplication(tx, uuid) : findDnsService(tx, uuid)),
  };
  return { ctx, requests };
}

const sql = (db: TransactionalSqlExecutor, text: string) =>
  withOrg(db, ORG, async (tx) => {
    await tx.execute("SET LOCAL search_path TO deploy");
    return (await tx.execute(text)).rows;
  });

const RECORDS = "select r.provider_record_id, r.name, r.content, r.owned from managed_dns_records r order by r.name, r.provider_record_id";
const NONE = { success: true, result: [] };
const GET_IMAGE = /^GET https:\/\/api\.cloudflare\.com\/client\/v4\/zones\/zone-com\/dns_records\?type=A&name=image\.example\.com&per_page=100$/;
const POST = /^POST https:\/\/api\.cloudflare\.com\/client\/v4\/zones\/zone-com\/dns_records$/;

describe("after a domain is added (configureDnsAfterDomainAdd)", () => {
  it("makes the record at once for one zone with automatic DNS, and marks the row managed", async () => {
    await fixture.inCase(async (db) => {
      const { ctx, requests } = context(db, [
        { match: GET_IMAGE, body: NONE },
        { match: POST, body: { success: true, result: { id: "rec-new" } } },
      ]);
      const { handled, outcome } = await configureDnsAfterAdd(ctx, "application", APP, ["https://image.example.com"]);
      expect(handled).toBe(true);
      expect(outcome.toasts).toEqual([
        { type: "info", message: "Adding DNS record for image.example.com." },
        { type: "success", message: "DNS record added for image.example.com." },
      ]);
      expect(outcome.dialog).toBeNull();
      expect(outcome.statuses.map((s) => s.status)).toEqual(["pending", "ok"]);
      expect(outcome.statuses[1]!.message).toMatch(/^DNS record created through /);
      expect(requests).toHaveLength(2);
      expect((await sql(db, RECORDS)).filter((r) => r.name === "image.example.com")).toEqual([{ provider_record_id: "rec-new", name: "image.example.com", content: "203.0.113.10", owned: true }]);
    });
  });

  it("a conflicting record: the dialog opens with it to replace, the row failed; Replace record points it to the server", async () => {
    await fixture.inCase(async (db) => {
      const other = { success: true, result: [{ id: "rec-other", type: "A", name: "image.example.com", content: "198.51.100.7", proxied: false, ttl: 1, comment: null }] };
      const { ctx } = context(db, [{ match: GET_IMAGE, body: other }]);
      const { handled, outcome } = await configureDnsAfterAdd(ctx, "application", APP, ["https://image.example.com"]);
      expect(handled).toBe(true);
      expect(outcome.dialog?.map((p) => p.hostname)).toEqual(["image.example.com"]);
      const [key, conflict] = Object.entries(outcome.conflicts)[0]!;
      expect(conflict).toEqual({ recordId: "rec-other", current: "198.51.100.7", proposed: "203.0.113.10" });
      expect(outcome.toasts.at(-1)).toEqual({ type: "error", message: "DNS record could not be added for image.example.com: DNS record already points to 198.51.100.7." });
      expect(outcome.statuses.at(-1)?.status).toBe("failed");

      const replace = context(db, [
        { match: GET_IMAGE, body: other },
        { match: /^PATCH https:\/\/api\.cloudflare\.com\/client\/v4\/zones\/zone-com\/dns_records\/rec-other$/, body: { success: true, result: { id: "rec-other" } } },
      ]);
      const zoneId = key.split("|")[1]!;
      const replaced = await replaceProposalRecord(replace.ctx, "application", APP, "image.example.com", zoneId, conflict);
      expect(replaced?.toasts).toEqual([{ type: "success", message: "DNS record replaced for image.example.com." }]);
      expect(replaced?.dialog?.[0]).toMatchObject({ hostname: "image.example.com", managed: true });
      // The conflict is checked again: one that is gone is Coolify's message, and Cloudflare is not changed.
      const gone = context(db, [{ match: GET_IMAGE, body: NONE }]);
      const again = await replaceProposalRecord(gone.ctx, "application", APP, "image.example.com", zoneId, null);
      expect(again?.toasts).toEqual([{ type: "error", message: DOMAINS_DNS_MESSAGES.conflictGone }]);
      expect(gone.requests).toEqual([]);
    });
  });

  it("a token without automatic DNS: the dialog's proposals; Create DNS record makes it", async () => {
    await fixture.inCase(async (db) => {
      await sql(db, `update integration_tokens set metadata = '{"automatic_dns": false}' where uuid = 'i1paritycloudflaredns001'`);
      const { ctx, requests } = context(db, [
        { match: GET_IMAGE, body: NONE },
        { match: POST, body: { success: true, result: { id: "rec-new" } } },
      ]);
      const { handled, outcome } = await configureDnsAfterAdd(ctx, "application", APP, ["https://image.example.com"]);
      expect(handled).toBe(true);
      expect(requests).toEqual([]);
      expect(outcome.toasts).toEqual([]);
      const proposal = outcome.dialog![0]!;
      expect(proposal).toMatchObject({ hostname: "image.example.com", zone: "example.com", target: "203.0.113.10", managed: false });
      const created = await createProposalRecord(ctx, "application", APP, proposal.hostname, proposal.zoneId, null);
      expect(created?.toasts).toEqual([{ type: "success", message: "DNS record created for image.example.com." }]);
      expect(created?.dialog?.[0]?.managed).toBe(true);
      // A hostname that is not the application's, or a zone that does not manage it: Coolify's error, nothing asked.
      const before = requests.length;
      expect((await createProposalRecord(ctx, "application", APP, "nope.example.com", proposal.zoneId, null))?.toasts).toEqual([{ type: "error", message: DOMAINS_DNS_MESSAGES.noProviderOrIp }]);
      expect((await createProposalRecord(ctx, "application", APP, proposal.hostname, "999999", null))?.toasts).toEqual([{ type: "error", message: DOMAINS_DNS_MESSAGES.noProviderOrIp }]);
      expect(requests.length).toBe(before);
    });
  });

  it("no zone for the hostname: not handled, nothing asked (the page runs its DNS check)", async () => {
    await fixture.inCase(async (db) => {
      const { ctx, requests } = context(db, []);
      expect((await configureDnsAfterAdd(ctx, "application", APP, ["https://www.not-managed.dev"])).handled).toBe(false);
      expect(requests).toEqual([]);
      expect((await openDnsDialog(ctx, "application", "a1nosuchapplication000001"))).toBeNull();
    });
  });
});

describe("after a domain is removed or edited (releaseManagedDnsForUrl, releaseManagedDnsForEditedDomains)", () => {
  const OLD = "insert into managed_dns_records (uuid, integration_token_id, dns_provider_zone_id, provider_record_id, type, name, content, owned, org_id, created_at, updated_at) values ('m3paritydnsold0000000003', 1, 1, 'rec-old', 'A', 'old.example.com', '203.0.113.10', true, deploy.current_org(), now(), now())";
  const REF = "insert into managed_dns_record_references (managed_dns_record_id, resource_type, resource_id, org_id, created_at, updated_at) select id, 'App\\Models\\Application', 1, deploy.current_org(), now(), now() from managed_dns_records where uuid = 'm3paritydnsold0000000003'";
  const GET_OLD = /^GET https:\/\/api\.cloudflare\.com\/client\/v4\/zones\/zone-com\/dns_records\/rec-old$/;
  const DELETE_OLD = /^DELETE https:\/\/api\.cloudflare\.com\/client\/v4\/zones\/zone-com\/dns_records\/rec-old$/;
  const oldRecord = { success: true, result: { id: "rec-old", type: "A", name: "old.example.com", content: "203.0.113.10", proxied: false, ttl: 1, comment: ownershipCommentFor("test", "m3paritydnsold0000000003") } };

  it("deletes the record Freeploy made when asked, keeps it when not", async () => {
    for (const deleteRecord of [true, false]) {
      await fixture.inCase(async (db) => {
        await sql(db, OLD);
        await sql(db, REF);
        const { ctx, requests } = context(db, [
          { match: GET_OLD, body: oldRecord },
          { match: DELETE_OLD, body: { success: true, result: { id: "rec-old" } } },
        ]);
        const out = await releaseRemovedDomain(ctx, "application", APP, "https://old.example.com", deleteRecord);
        expect(out.toasts).toEqual([]);
        expect(requests.some((r) => r.startsWith("DELETE"))).toBe(deleteRecord);
        expect((await sql(db, RECORDS)).filter((r) => r.name === "old.example.com")).toEqual([]);
      });
    }
  });

  it("an edit releases the hostnames it dropped; a record changed outside is kept with Coolify's warning", async () => {
    await fixture.inCase(async (db) => {
      await sql(db, OLD);
      await sql(db, REF);
      const changed = { success: true, result: { ...oldRecord.result, content: "198.51.100.9" } };
      const { ctx } = context(db, [{ match: GET_OLD, body: changed }]);
      const before = await dnsHostnamesBefore(ctx, "application", APP);
      expect(before).toContain("image.example.com");
      const { urls, outcome } = await dnsAfterEdit(ctx, "application", APP, ["https://image.example.com"], [...before, "old.example.com"]);
      expect(urls).toEqual(["https://image.example.com"]);
      expect(outcome.toasts).toEqual([{ type: "warning", message: "The domain was updated, but its DNS record changed externally and was left untouched." }]);
    });
  });
});

describe("the Domains PATCH's DNS step (domains-dns-route.ts)", () => {
  it("an add: the URLs the save added get DNS, their statuses stored; the dialog's create answers the page", async () => {
    await fixture.inCase(async (db) => {
      const { ctx } = context(db, [
        { match: /dns_records\?type=A&name=api\.example\.com/, body: NONE },
        { match: POST, body: { success: true, result: { id: "rec-api" } } },
      ]);
      const before = (await dnsBefore(ctx, "application", APP, "add"))!;
      expect(await dnsBefore(ctx, "application", APP, "redirect")).toBeNull();
      await sql(db, `update applications set fqdn = fqdn || ',https://api.example.com' where uuid = '${APP}'`);
      const step = await dnsAfterSave(ctx, "application", APP, { action: "add" }, before, "203.0.113.10");
      expect(step?.handled).toBe(true);
      expect(dnsAnswer(step!.outcome)?.toasts.map((t) => t.message)).toEqual(["Adding DNS record for api.example.com.", "DNS record added for api.example.com."]);
      const [row] = await sql(db, `select domain_dns_statuses::text as s from applications where uuid = '${APP}'`);
      expect(JSON.parse(String(row!.s))["https://api.example.com"]).toMatchObject({ status: "ok" });
      // A save without a new URL asks nothing.
      const none = context(db, []);
      const again = await dnsAfterSave(none.ctx, "application", APP, { action: "add" }, (await dnsBefore(none.ctx, "application", APP, "add"))!, null);
      expect(again?.handled).toBe(false);
      expect(none.requests).toEqual([]);
      // The dialog's action for a hostname that is not the application's.
      const refused = await dnsDialogAction(none.ctx, "application", APP, { action: "createDnsRecord", hostname: "x.example.com", zoneId: "1" }, null);
      expect(refused?.toasts).toEqual([{ type: "error", message: DOMAINS_DNS_MESSAGES.noProviderOrIp }]);
    });
  });
});

describe("the rows' DNS statuses (markDnsStatus)", () => {
  it("the rows whose host is the hostname, the rest as stored", () => {
    const now = new Date("2026-12-01T10:00:00Z");
    const marked = markStatuses("https://a.example.com,https://b.example.com:8080", { "https://b.example.com:8080": { status: "skipped", message: "x", expected_ip: "1.2.3.4" } }, [{ hostname: "B.example.com", status: "ok", message: "DNS record created through cf." }], "5.6.7.8", now);
    expect(marked).toEqual({ "https://b.example.com:8080": { status: "ok", message: "DNS record created through cf.", expected_ip: "1.2.3.4", checked_at: "2026-12-01T10:00:00+00:00", check_id: null } });
    expect(markStatuses("https://a.example.com", null, [{ hostname: "c.example.com", status: "ok", message: "" }], null, now)).toBeNull();
  });

  it("are stored on the application", async () => {
    await fixture.inCase(async (db) => {
      const { ctx } = context(db, []);
      await storeDnsStatuses(ctx, "application", APP, [{ hostname: "image.example.com", status: "pending", message: DOMAINS_DNS_MESSAGES.pending }], "203.0.113.10");
      const [row] = await sql(db, `select domain_dns_statuses::text as s from applications where uuid = '${APP}'`);
      expect(JSON.parse(String(row!.s))).toMatchObject({ "https://image.example.com": { status: "pending", message: "A connected DNS provider can create this record." } });
    });
  });
});
