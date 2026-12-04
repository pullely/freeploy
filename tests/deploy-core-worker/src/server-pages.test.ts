// A server's proxy, security, Cloudflare Tunnel, Sentinel logs, transfer, resources and images pages (DP-96):
// Coolify's components as console routes over the API fixture's rows in Freeploy's database (PGlite with every
// deploy migration, row-level security on) — who may open and change each page, Coolify's messages, what is stored,
// what needs the SSH executor answered as not available yet with nothing stored, and one org never reaching
// another's server.
// The Worker's own module order (the router first), as its import cycle needs.
import "@deploy-core-worker/router";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { withOrg } from "@saas/db/deploy";
import type { Env } from "@deploy-core-worker/env";
import { handleServerPages, isServerPageRoute, SERVER_PAGE_MESSAGES, type ServerPagesRunner } from "@deploy-core-worker/handlers/server-pages";
import type { HostResolver } from "@deploy-core-worker/s3-storages/safe-url";
import { generateSslCertificate } from "@deploy-core-worker/ssl/ssl-helper";
import { CLOUDFLARED_FIND_DIRECTORY, CLOUDFLARED_HEALTH_COMMAND, cloudflaredCompose, cloudflaredUpdateCommands, cloudflaredStartCommands, cloudflaredWriteCommands, normalizeSshDomain, runCloudflaredJob } from "@deploy-core-worker/servers/cloudflared";
import type { ProviderNetwork } from "@deploy-core-worker/api-v1/cloud-providers";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";
import { productName } from "./product-name.js";

const ORG1 = ORG_UUID[1]!;
const ORG2 = ORG_UUID[2]!;
const SERVER1 = "s1parityserveruuid000001";
const SERVER2 = "s2otherteamserver0000002";
const actor = { subjectId: "usr_1", subjectType: "user" };
const UNAVAILABLE = (what: string) => `${what} needs the SSH executor, which is not available yet.`;
const ED25519 = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const ED25519_FINGERPRINT = "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU (ssh-ed25519)";

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function fetcher(handler: (req: Request) => Promise<Response> | Response): Fetcher {
  return { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) } as unknown as Fetcher;
}

/** Host names as a test resolves them: no DNS is asked. */
const resolve: HostResolver = async (host) => (host === "private.example" ? ["10.0.0.5"] : ["93.184.216.34"]);

type Body = { data?: Record<string, unknown>; error?: { code: string; message: string } };

/** The handler over the case's database: policy-worker allows read and write as given. */
function client(db: TransactionalSqlExecutor, allow: { read?: boolean; write?: boolean } = {}, extra: Partial<Env> = {}, net?: ProviderNetwork) {
  const asked: string[] = [];
  const env: Env = {
    ...extra,
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    DEPLOY_CONSOLE_URL: "https://console.example",
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(async (req) => {
      const body = (await req.json()) as { action: string };
      asked.push(body.action);
      const ok = body.action === "deploy.resource.write" ? (allow.write ?? true) : (allow.read ?? true);
      return json({ data: { decision: ok ? "allow" : "deny", allow: ok } });
    }),
  };
  const orgs: string[] = [];
  const runner: ServerPagesRunner = (_env, orgId, fn) => {
    orgs.push(orgId);
    return withOrg(db, orgId, fn);
  };
  const lines: Array<{ event: string; context: Record<string, unknown> }> = [];
  const audit = async (_a: unknown, event: string, context: Record<string, unknown>) => (lines.push({ event, context }), true);
  const call = async (method: string, path: string, body?: unknown, opts: { org?: string; server?: string } = {}) => {
    const init: RequestInit = { method };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await handleServerPages(env, "req_1", actor, opts.org ?? ORG1, opts.server ?? SERVER1, path.split("/"), new Request(`https://x/${path}`, init), runner, resolve, net, audit);
    return { status: res.status, body: (await res.json()) as Body };
  };
  return { asked, orgs, call, lines };
}

/** Team 1's server and its settings, read as the test's superuser (no org confinement needed for a check). */
async function settings(db: TransactionalSqlExecutor, column: string): Promise<unknown> {
  const r = await withOrg(db, ORG1, (tx) => tx.execute<{ v: unknown }>(`SELECT ss."${column}" AS v FROM deploy.server_settings ss JOIN deploy.servers s ON s.id = ss.server_id WHERE s.uuid = $1`, [SERVER1]));
  return r.rows[0]?.v;
}
async function server(db: TransactionalSqlExecutor, column: string): Promise<unknown> {
  const r = await withOrg(db, ORG1, (tx) => tx.execute<{ v: unknown }>(`SELECT s."${column}" AS v FROM deploy.servers s WHERE s.uuid = $1`, [SERVER1]));
  return r.rows[0]?.v;
}
const setSettings = (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) =>
  withOrg(db, ORG1, (tx) => tx.execute(`UPDATE deploy.server_settings SET ${sql} WHERE server_id = (SELECT id FROM deploy.servers WHERE uuid = '${SERVER1}')`, params));
const setServer = (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG1, (tx) => tx.execute(`UPDATE deploy.servers SET ${sql} WHERE uuid = '${SERVER1}'`, params));
const makeFunctional = (db: TransactionalSqlExecutor) => setSettings(db, "is_reachable = true, is_usable = true");

describe("routing", () => {
  it("takes the DP-96 pages below a server and leaves the others to handleServers", () => {
    for (const rest of [["proxy"], ["proxy", "logs"], ["security", "host-key", "trust"], ["cloudflare-tunnel"], ["sentinel", "logs"], ["transfer", "migrate"], ["resources"], ["images"]]) expect([rest, isServerPageRoute(rest)]).toEqual([rest, true]);
    for (const rest of [["sentinel"], ["sentinel", "restart"], ["sentinel", "logs", "x"], ["registries"], ["advanced"], ["github-runners"]]) expect([rest, isServerPageRoute(rest)]).toEqual([rest, false]);
  });

  it("answers 404 for an unknown page and 405 for a method a page does not take", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      expect((await c.call("GET", "proxy/nope")).status).toBe(404);
      expect((await c.call("DELETE", "proxy")).status).toBe(405);
      expect((await c.call("GET", "transfer/migrate")).status).toBe(405);
      expect(c.asked).toEqual([]);
    });
  });
});

describe("authorization", () => {
  const readPages = ["proxy", "cloudflare-tunnel", "resources", "images"];
  const writePages = ["security", "security/patches", "sentinel/logs", "transfer"];

  it("gives the proxy, Cloudflare Tunnel, resources and images pages to a member, the others to who may update", async () => {
    await fixture.inCase(async (db) => {
      const member = client(db, { write: false });
      for (const page of readPages) {
        const r = await member.call("GET", page);
        expect([page, r.status, r.body.data?.canUpdate]).toEqual([page, 200, false]);
      }
      // Security (can.update.resource), Patching (viewSecurity), Sentinel logs (viewSentinel), Transfer (update): 404.
      for (const page of writePages) expect([page, (await member.call("GET", page)).status]).toEqual([page, 404]);
      const admin = client(db);
      for (const page of [...readPages, ...writePages]) {
        const r = await admin.call("GET", page);
        expect([page, r.status, r.body.data?.canUpdate]).toEqual([page, 200, true]);
      }
    });
  });

  it("refuses every change to a member, and everything to who may not read", async () => {
    await fixture.inCase(async (db) => {
      const member = client(db, { write: false });
      for (const [method, path] of [["POST", "security/terminal"], ["POST", "security/host-key/reset"], ["PATCH", "security/host-key/mode"], ["POST", "cloudflare-tunnel/manual"], ["POST", "cloudflare-tunnel/disable"], ["POST", "transfer/migrate"], ["POST", "security/patches/check"]] as const) {
        expect([path, (await member.call(method, path, {})).status]).toEqual([path, 404]);
      }
      expect(await settings(db, "is_terminal_enabled")).toBe(true);
      expect(await settings(db, "is_cloudflare_tunnel")).toBe(false);
      const stranger = client(db, { read: false, write: false });
      for (const page of readPages) expect([page, (await stranger.call("GET", page)).status]).toEqual([page, 404]);
    });
  });

  it("never reaches another org's server: its uuid is not found", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      for (const page of ["proxy", "security", "cloudflare-tunnel", "resources", "transfer"]) {
        expect([page, (await c.call("GET", page, undefined, { org: ORG2 })).status]).toEqual([page, 404]);
      }
      expect((await c.call("POST", "security/terminal", {}, { org: ORG2 })).status).toBe(404);
      expect((await c.call("POST", "cloudflare-tunnel/manual", {}, { org: ORG2 })).status).toBe(404);
      expect(await settings(db, "is_terminal_enabled")).toBe(true);
      expect(await settings(db, "is_cloudflare_tunnel")).toBe(false);
      // Team 2 reaches its own.
      expect((await c.call("GET", "proxy", undefined, { org: ORG2, server: SERVER2 })).status).toBe(200);
      expect(c.orgs.every((o) => o === ORG1 || o === ORG2)).toBe(true);
    });
  });
});

describe("the proxy pages", () => {
  it("reads the proxy from the row: no type yet, so the submenu shows only Configuration", async () => {
    await fixture.inCase(async (db) => {
      const r = await client(db).call("GET", "proxy");
      expect(r.body.data).toMatchObject({ server: { uuid: SERVER1, name: "parity-server", isFunctional: false }, proxy: { type: null, status: null }, proxySet: false });
    });
  });

  it("proxySet(): a type on a functional server that can host resources", async () => {
    await fixture.inCase(async (db) => {
      await setServer(db, `proxy = '{"type":"TRAEFIK","status":"exited","redirect_enabled":true}'::json`);
      const c = client(db);
      expect((await c.call("GET", "proxy")).body.data).toMatchObject({ proxy: { type: "TRAEFIK", status: "exited" }, proxySet: false });
      await makeFunctional(db);
      expect((await c.call("GET", "proxy")).body.data).toMatchObject({ proxySet: true });
      await setSettings(db, "server_role = 'build'");
      expect((await c.call("GET", "proxy")).body.data).toMatchObject({ proxySet: false });
    });
  });

  it("answers that reading the dynamic configurations and TLS certificates needs the SSH executor", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db, { write: false });
      expect(await c.call("POST", "proxy/dynamic")).toEqual({ status: 501, body: expect.objectContaining({ error: expect.objectContaining({ code: "unsupported", message: UNAVAILABLE("Reading the dynamic configurations on the server") }) }) });
      // DP-303: a server that is not functional has no certificates to read; a functional one's need the executor.
      expect((await c.call("POST", "proxy/certificates")).body.data).toMatchObject({ certificates: [] });
      await makeFunctional(db);
      expect((await c.call("POST", "proxy/certificates")).body.error?.message).toBe(UNAVAILABLE("Reading the TLS certificates on the server"));
    });
  });

  describe("DP-303: the TLS certificates over the SSH executor", () => {
    function withSsh(db: TransactionalSqlExecutor, answer: (script: string) => { out?: string; exit?: number }) {
      const scripts: string[] = [];
      const ssh = {
        idFromName: (n: string) => n,
        get: () => ({
          fetch: async (req: Request) => {
            const script = ((await req.json()) as { commands: string[] }).commands.join("\n");
            scripts.push(script);
            const a = answer(script);
            const events = [...(a.out ?? "").split("\n").filter((l) => l !== "").map((line) => ({ t: "out", line })), { t: "exit", code: a.exit ?? 0 }];
            return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
          },
        }),
      } as unknown as NonNullable<Env["SSH_SESSION"]>;
      return { ...client(db, { write: false }, { SSH_SESSION: ssh }), scripts };
    }
    const KEY_MARKER = "PRIVATE-KEY-MUST-NOT-LEAVE";
    const NOW = new Date(Date.UTC(2026, 11, 1, 12, 0, 0));

    it("reads Traefik's acme.json: domains, resolver and expiry, never a key", async () => {
      await fixture.inCase(async (db) => {
        const cert = await generateSslCertificate({ commonName: "app.example.com", subjectAlternativeNames: ["DNS:www.example.com"], validityDays: 90, now: NOW });
        const acme = {
          letsencrypt: {
            Account: { Email: "a@example.com", PrivateKey: KEY_MARKER },
            Certificates: [
              { domain: { main: "app.example.com", sans: ["www.example.com"] }, certificate: btoa(cert.sslCertificate), key: btoa(KEY_MARKER), Store: "default" },
              { domain: { main: "" }, certificate: "", key: KEY_MARKER },
            ],
          },
        };
        await setServer(db, `proxy = '{"type":"TRAEFIK","status":"running"}'::json`);
        await makeFunctional(db);
        const c = withSsh(db, (s) => (s.includes("acme.json") ? { out: btoa(JSON.stringify(acme)) } : {}));
        const r = await c.call("POST", "proxy/certificates");
        expect(r.status).toBe(200);
        expect(r.body.data).toEqual({
          proxyType: "TRAEFIK",
          certificates: [{ id: expect.stringMatching(/^[0-9a-f]{64}$/), resolver: "letsencrypt", main_domain: "app.example.com", sans: ["www.example.com"], store: "default", expires_at: "2027-03-01 12:00:00", in_use: false }],
          backups: [],
          restartRequired: false,
        });
        expect(JSON.stringify(r.body)).not.toContain(KEY_MARKER);
        expect(JSON.stringify(r.body)).not.toContain(btoa(KEY_MARKER));
        expect(c.scripts.some((s) => s.includes("/data/coolify/proxy/acme.json"))).toBe(true);
      });
    });

    it("no acme.json is an empty list; a failed read or invalid JSON is an error, not an empty list", async () => {
      await fixture.inCase(async (db) => {
        await setServer(db, `proxy = '{"type":"TRAEFIK","status":"running"}'::json`);
        await makeFunctional(db);
        expect((await withSsh(db, () => ({})).call("POST", "proxy/certificates")).body.data).toEqual({ proxyType: "TRAEFIK", certificates: [], backups: [], restartRequired: false });
        const failed = await withSsh(db, () => ({ exit: 1 })).call("POST", "proxy/certificates");
        expect([failed.status, failed.body.error?.message]).toEqual([422, "SSH command failed with exit code: 1"]);
        const invalid = await withSsh(db, () => ({ out: btoa("{not json") })).call("POST", "proxy/certificates");
        expect([invalid.status, invalid.body.error?.message]).toEqual([422, "The Traefik ACME file contains invalid JSON."]);
        const large = await withSsh(db, () => ({ out: "__COOLIFY_ACME_FILE_TOO_LARGE__" })).call("POST", "proxy/certificates");
        expect(large.body.error?.message).toBe("The Traefik ACME file exceeds the 10 MiB size limit.");
      });
    });

    it("reads Caddy's certificate store: only its .crt files", async () => {
      await fixture.inCase(async (db) => {
        const cert = await generateSslCertificate({ commonName: "shop.example.com", validityDays: 30, now: NOW });
        await setServer(db, `proxy = '{"type":"CADDY","status":"running"}'::json`);
        await makeFunctional(db);
        const path = "/data/coolify/proxy/caddy/data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/shop.example.com/shop.example.com.crt";
        const c = withSsh(db, (s) => (s.includes("caddy/certificates") ? { out: `${path}\t${btoa(cert.sslCertificate)}` } : {}));
        const r = await c.call("POST", "proxy/certificates");
        expect(r.body.data).toEqual({
          proxyType: "CADDY",
          certificates: [{ id: expect.any(String), resolver: "acme-v02.api.letsencrypt.org-directory", main_domain: "shop.example.com", sans: [], store: null, expires_at: "2026-12-31 12:00:00" }],
          backups: [],
          restartRequired: false,
        });
        expect(c.scripts.some((s) => s.includes("-name '\\''*.crt'\\''") && !s.includes(".key"))).toBe(true);
      });
    });

    describe("DP-331: in use, deleting certificates and the acme.json backups", () => {
      const BACKUP = "acme.json.backup-20261201T120000Z-0a1b2c3d";
      /** A writer over a fake SSH_SESSION: /exec answered by `answer`, /upload recorded. */
      function writer(db: TransactionalSqlExecutor, answer: (script: string) => { out?: string; exit?: number }, extra: Partial<Env> = {}) {
        const scripts: string[] = [];
        const uploads: Array<{ path: string; contents: string }> = [];
        const ssh = {
          idFromName: (n: string) => n,
          get: () => ({
            fetch: async (req: Request) => {
              const body = (await req.json()) as { commands?: string[]; path?: string; contentBase64?: string };
              if (new URL(req.url).pathname.endsWith("/upload")) {
                uploads.push({ path: body.path!, contents: new TextDecoder().decode(Uint8Array.from(atob(body.contentBase64!), (ch) => ch.charCodeAt(0))) });
                return Response.json({ exit: 0 });
              }
              const script = body.commands!.join("\n");
              scripts.push(script);
              const a = answer(script);
              const events = [...(a.out ?? "").split("\n").filter((l) => l !== "").map((line) => ({ t: "out", line })), { t: "exit", code: a.exit ?? 0 }];
              return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
            },
          }),
        } as unknown as NonNullable<Env["SSH_SESSION"]>;
        return { ...client(db, {}, { SSH_SESSION: ssh, ...extra }), scripts, uploads };
      }
      const acmeOf = (...domains: Array<[string, string[]]>) =>
        JSON.stringify({ letsencrypt: { Account: { Email: "a@example.com" }, Certificates: domains.map(([main, sans]) => ({ domain: { main, sans }, certificate: "", key: "k", Store: "default" })) } });
      const reply = (acme: string, routing = "") => (s: string) =>
        s.includes("acme.json.backup-*") ? { out: `${BACKUP} 2048` } : s.includes("/acme.json") && s.includes("base64") ? { out: btoa(acme) } : s.includes("traefik.enable") ? { out: routing } : {};

      it("flags the certificates no route and no resource uses, and lists the backups for writers", async () => {
        await fixture.inCase(async (db) => {
          await setServer(db, `proxy = '{"type":"TRAEFIK","status":"running","certificates_restart_required":true}'::json`);
          await makeFunctional(db);
          const acme = acmeOf(["app.example.com", []], ["old.example.com", []], ["*.example.org", []]);
          const c = writer(db, reply(acme, '{"traefik.http.routers.x.rule":"Host(`app.example.com`) || Host(`api.example.org`)"}'));
          const r = await c.call("POST", "proxy/certificates");
          expect((r.body.data!.certificates as Array<{ main_domain: string; in_use: boolean }>).map((x) => [x.main_domain, x.in_use])).toEqual([
            ["app.example.com", true],
            ["old.example.com", false],
            ["*.example.org", true],
          ]);
          expect(r.body.data).toMatchObject({ backups: [{ name: BACKUP, created_at: "2026-12-01 12:00:00 UTC", size: 2048 }], restartRequired: true });
          // A routing read that fails leaves in_use unknown.
          const failing = writer(db, (s) => (s.includes("traefik.enable") ? { exit: 1 } : reply(acme)(s)));
          await expect((failing.call("POST", "proxy/certificates").then((x) => (x.body.data!.certificates as Array<{ in_use: unknown }>).map((y) => y.in_use)))).resolves.toEqual([null, null, null]);
        });
      });

      it("deletes a certificate in one write: the new acme.json uploaded, the old one backed up, a restart asked, its line written", async () => {
        await fixture.inCase(async (db) => {
          await setServer(db, `proxy = '{"type":"TRAEFIK","status":"running"}'::json`);
          await makeFunctional(db);
          const acme = acmeOf(["app.example.com", []], ["old.example.com", ["www.old.example.com"]]);
          const c = writer(db, reply(acme));
          const listed = (await c.call("POST", "proxy/certificates")).body.data!.certificates as Array<{ id: string; main_domain: string }>;
          const old = listed.find((x) => x.main_domain === "old.example.com")!;
          expect((await c.call("POST", "proxy/certificates/delete", { id: "nope" })).body.error?.message).toBe("The selected certificate could not be found.");
          expect(c.uploads).toEqual([]);
          const r = await c.call("POST", "proxy/certificates/delete", { id: old.id });
          expect(r.body.data).toEqual({ message: "TLS certificate deleted. Restart Traefik to remove it from the running proxy.", level: "success" });
          expect(c.uploads).toHaveLength(1);
          expect(c.uploads[0]!.path).toMatch(/^\/tmp\/coolify-acme-[0-9a-f]{16}\.json$/);
          const written = JSON.parse(c.uploads[0]!.contents) as { letsencrypt: { Certificates: Array<{ domain: { main: string } }> } };
          expect(written.letsencrypt.Certificates.map((x) => x.domain.main)).toEqual(["app.example.com"]);
          const save = c.scripts.at(-1)!;
          expect(save).toContain("acme.json.backup-");
          expect(save).toContain("mv -- ");
          expect(save).toContain("tail -n +11");
          expect(((await server(db, "proxy")) as Record<string, unknown>).certificates_restart_required).toBe(true);
          expect(c.lines).toEqual([{ event: "ui.proxy.certificate_deleted", context: { server_uuid: SERVER1, server_name: expect.any(String), domain: "old.example.com", resolver: "letsencrypt" } }]);
        });
      });

      it("deletes the unused certificates, or says there are none", async () => {
        await fixture.inCase(async (db) => {
          await setServer(db, `proxy = '{"type":"TRAEFIK","status":"running"}'::json`);
          await makeFunctional(db);
          const used = writer(db, reply(acmeOf(["app.example.com", []]), "Host(`app.example.com`)"));
          expect((await used.call("POST", "proxy/certificates/delete-unused")).body.data).toEqual({ message: "No unused TLS certificates found.", level: "info" });
          const c = writer(db, reply(acmeOf(["app.example.com", []], ["a.unused.example", []], ["b.unused.example", []]), "Host(`app.example.com`)"));
          expect((await c.call("POST", "proxy/certificates/delete-unused")).body.data).toMatchObject({ message: "2 unused TLS certificates deleted. Restart Traefik to remove them from the running proxy." });
          expect(c.lines.map((l) => l.context.domain)).toEqual(["a.unused.example", "b.unused.example"]);
        });
      });

      it("restores a backup (and restarts the proxy when asked) and deletes one; an unknown name is refused", async () => {
        await fixture.inCase(async (db) => {
          await setServer(db, `proxy = '{"type":"TRAEFIK","status":"running"}'::json`);
          await makeFunctional(db);
          const created: Array<{ id: string; params: Record<string, unknown> }> = [];
          const workflow = { create: async (o: { id: string; params: Record<string, unknown> }) => void created.push(o) } as unknown as NonNullable<Env["SERVER_INSTALL_WORKFLOW"]>;
          const c = writer(db, reply(acmeOf()), { SERVER_INSTALL_WORKFLOW: workflow });
          for (const name of ["../etc/passwd", "acme.json.backup-20261201T120000Z-ffffffff"]) {
            expect((await c.call("POST", "proxy/certificates/backups/restore", { name })).body.error?.message).toBe("The selected acme.json backup could not be found.");
          }
          const restored = await c.call("POST", "proxy/certificates/backups/restore", { name: BACKUP, restartProxy: false });
          expect(restored.body.data).toEqual({ message: "acme.json restored. Restart the proxy to load the restored certificates.", level: "success" });
          expect(c.scripts.at(-1)).toContain(`/data/coolify/proxy/${BACKUP}`);
          expect(((await server(db, "proxy")) as Record<string, unknown>).certificates_restart_required).toBe(true);
          const restarting = await c.call("POST", "proxy/certificates/backups/restore", { name: BACKUP, restartProxy: true });
          expect(restarting.body.data).toMatchObject({ message: "acme.json restored. The proxy is restarting to load the restored certificates." });
          expect(created.map((x) => x.params)).toEqual([expect.objectContaining({ kind: "proxy", action: "restart" })]);
          const deleted = await c.call("POST", "proxy/certificates/backups/delete", { name: BACKUP });
          expect(deleted.body.data).toEqual({ message: "acme.json backup deleted.", level: "success" });
          expect(c.scripts.at(-1)).toContain(`rm -f -- `);
          expect(c.lines.map((l) => l.event)).toEqual(["ui.proxy.acme_backup_restored", "ui.proxy.acme_backup_restored", "ui.proxy.restarted", "ui.proxy.acme_backup_deleted"]);
          await setServer(db, `proxy = '{"type":"CADDY","status":"running"}'::json`);
          expect((await c.call("POST", "proxy/certificates/delete", { id: "x" })).body.error?.message).toBe("TLS certificates can only be managed for Traefik proxies.");
        });
      });
    });
  });

  it("GetLogs: no logs from a server that is not functional (nor for a member); reading a functional one's needs the executor", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      expect(await c.call("POST", "proxy/logs")).toEqual({ status: 200, body: expect.objectContaining({ data: { logs: "" } }) });
      await makeFunctional(db);
      const r = await c.call("POST", "proxy/logs");
      expect([r.status, r.body.error?.message]).toEqual([501, UNAVAILABLE("Reading the proxy logs on the server")]);
      // canReadLogs(): container output can hold secrets, so only who may update the server reads it.
      expect((await client(db, { write: false }).call("POST", "proxy/logs")).body.data).toEqual({ logs: "" });
    });
  });
});

describe("DP-305: the proxy configuration file (Server\\Proxy)", () => {
  const STORED = [
    "name: coolify-proxy",
    "services:",
    "  traefik:",
    "    container_name: coolify-proxy",
    "    image: 'traefik:v3.7'",
    "    ports:",
    "      - '80:80'",
    "      - '443:443'",
    "    command:",
    "      - '--providers.docker=true'",
    "",
  ].join("\n");
  /** A fake SSH_SESSION: every batch succeeds, the scripts recorded. */
  function fakeSsh() {
    const batches: string[] = [];
    const binding = {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: async (req: Request) => {
          batches.push(((await req.json()) as { commands: string[] }).commands.join("\n"));
          return new Response(JSON.stringify({ t: "exit", code: 0 }) + "\n");
        },
      }),
    } as unknown as NonNullable<Env["SSH_SESSION"]>;
    return { batches, binding };
  }
  const traefik = (db: TransactionalSqlExecutor, extra = "") =>
    setServer(db, `proxy = $1::json`, [JSON.stringify({ type: "TRAEFIK", status: "running", last_saved_proxy_configuration: STORED, last_saved_settings: "a", last_applied_settings: "a", ...(extra ? JSON.parse(extra) : {}) })]);

  it("reads the stored configuration for a writer, nothing for a member, and needs the executor without one", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      await traefik(db);
      const ssh = fakeSsh();
      const loaded = await client(db, {}, { SSH_SESSION: ssh.binding }).call("POST", "proxy/configuration");
      expect(loaded.status).toBe(200);
      expect(loaded.body.data).toMatchObject({ configuration: STORED, path: "/data/coolify/proxy/docker-compose.yml", proxy: { type: "TRAEFIK", configurationChanged: false, restartRequired: false } });
      // loadProxyConfiguration(): the file can hold secrets.
      const member = await client(db, { write: false }, { SSH_SESSION: ssh.binding }).call("POST", "proxy/configuration");
      expect(member.body.data).toMatchObject({ configuration: null });
      const none = await client(db).call("POST", "proxy/configuration");
      expect([none.status, none.body.error?.message]).toEqual([501, UNAVAILABLE("Reading the proxy configuration on the server")]);
      await setServer(db, `proxy = '{"type":"NONE"}'::json`);
      expect((await client(db, {}, { SSH_SESSION: ssh.binding }).call("POST", "proxy/configuration")).body.error?.message).toBe(SERVER_PAGE_MESSAGES.proxyNoConfiguration);
    });
  });

  it("saves the file with SaveProxyConfiguration's checks and asks for a restart", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      await traefik(db);
      const ssh = fakeSsh();
      const c = client(db, {}, { SSH_SESSION: ssh.binding });
      const empty = await c.call("POST", "proxy/configuration/save", { configuration: "  \n" });
      expect([empty.status, empty.body.error?.message]).toEqual([422, SERVER_PAGE_MESSAGES.proxyConfigurationRequired]);
      const renamed = await c.call("POST", "proxy/configuration/save", { configuration: STORED.replace("container_name: coolify-proxy", "container_name: my-proxy") });
      expect([renamed.status, renamed.body.error?.message]).toEqual(productName([422, "The traefik container_name must be coolify-proxy. Coolify uses this name to manage the proxy."]));
      expect(ssh.batches).toEqual([]);
      const edited = STORED.replace("'--providers.docker=true'", "'--providers.docker=true'\n      - '--log.level=INFO'");
      const saved = await c.call("POST", "proxy/configuration/save", { configuration: edited });
      expect(saved.status).toBe(200);
      expect(saved.body.data).toMatchObject({ message: "Proxy configuration saved.", configuration: edited, proxy: { configurationChanged: true } });
      expect(ssh.batches.at(-1)).toContain("| base64 -d | tee /data/coolify/proxy//docker-compose.yml > /dev/null");
      const proxy = (await server(db, "proxy")) as Record<string, unknown>;
      expect(proxy.last_saved_proxy_configuration).toBe(edited);
      expect((await c.call("GET", "proxy")).body.data).toMatchObject({ proxy: { configurationChanged: true } });
    });
  });

  it("resets the configuration to Coolify's default", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      await traefik(db);
      const ssh = fakeSsh();
      const reset = await client(db, {}, { SSH_SESSION: ssh.binding }).call("POST", "proxy/configuration/reset");
      expect(reset.status).toBe(200);
      expect(reset.body.data?.message).toBe("Proxy configuration reset to default.");
      expect(String(reset.body.data?.configuration)).toContain("image: 'traefik:v3.7'");
      expect(String(reset.body.data?.configuration)).toContain("--certificatesresolvers.letsencrypt.acme.storage=/traefik/acme.json");
      expect(ssh.batches.some((b) => b.includes("tee /data/coolify/proxy//docker-compose.yml"))).toBe(true);
    });
  });
});

describe("DP-329: the proxy page's Routing behavior, Switch proxy and the Traefik version callouts", () => {
  const CONFIG = (image: string) => ["services:", "  traefik:", "    container_name: coolify-proxy", `    image: '${image}'`, ""].join("\n");
  function fakeSsh() {
    const batches: string[] = [];
    const binding = {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: async (req: Request) => {
          const text = await req.text();
          try {
            batches.push((JSON.parse(text) as { commands: string[] }).commands.join("\n"));
          } catch {
            batches.push(`upload ${new URL(req.url).pathname}`);
          }
          return new Response(JSON.stringify({ t: "exit", code: 0 }) + "\n");
        },
      }),
    } as unknown as NonNullable<Env["SSH_SESSION"]>;
    return { batches, binding };
  }
  const proxy = (db: TransactionalSqlExecutor, p: Record<string, unknown>, extra = "") => setServer(db, `proxy = $1::json${extra}`, [JSON.stringify(p)]);

  it("GET answers the routing fields, and the Traefik callouts of the running or configured version", async () => {
    await fixture.inCase(async (db) => {
      await setServer(db, "proxy_error_page = '<h1>down</h1>'");
      await setSettings(db, "generate_exact_labels = true, traefik_certificate_resolver = 'letsencrypt'");
      await proxy(db, { type: "TRAEFIK", status: "running", redirect_url: "https://example.com" }, ", detected_traefik_version = '3.5.2'");
      const c = client(db);
      expect((await c.call("GET", "proxy")).body.data).toMatchObject({
        routing: { generateExactLabels: true, redirectEnabled: true, redirectUrl: "https://example.com", customErrorPage: "<h1>down</h1>", certificateResolver: "letsencrypt" },
        isSwarm: false,
        // The running v3.5.2: v3.5.6 is its branch's latest patch, and v3.7 the newest branch.
        traefik: { versionForWarning: "3.5.2", detected: true, latestVersion: "v3.5.6", isOutdated: true, newerBranch: "v3.7", latestNewerVersion: "v3.7.16" },
        outdatedCaddyImage: null,
      });
      // No detected version: the configured image of a running, applied configuration; `latest` asks for a pin.
      await proxy(db, { type: "TRAEFIK", status: "running", last_saved_proxy_configuration: CONFIG("traefik:latest") }, ", detected_traefik_version = NULL");
      expect((await c.call("GET", "proxy")).body.data).toMatchObject({ traefik: { versionForWarning: "latest", detected: false, latestVersion: "v3.7.16", isOutdated: false, newerBranch: null } });
      // A stored minor upgrade the configured image already has is forgotten (clearAppliedTraefikBranchWarning()).
      await proxy(db, { type: "TRAEFIK", status: "running", last_saved_proxy_configuration: CONFIG("traefik:v3.7") }, `, detected_traefik_version = '3.6.1', traefik_outdated_info = '{"current":"3.6.1","latest":"3.7.16","type":"minor_upgrade","upgrade_target":"v3.7"}'::json`);
      expect((await c.call("GET", "proxy")).body.data).toMatchObject({ traefik: { newerBranch: null, isOutdated: true, latestVersion: "v3.6.25" } });
      expect(await server(db, "traefik_outdated_info")).toBeNull();
      // Caddy's outdated image.
      await proxy(db, { type: "CADDY", status: "running", last_saved_proxy_configuration: "services:\n  caddy:\n    image: 'lucaslorentz/caddy-docker-proxy:2.8-alpine'\n" });
      expect((await c.call("GET", "proxy")).body.data).toMatchObject({ outdatedCaddyImage: "lucaslorentz/caddy-docker-proxy:2.8-alpine", traefik: { versionForWarning: null } });
    });
  });

  it("instantSave(): the rules' messages, the settings saved and ui.server.proxy.updated with the changed fields only", async () => {
    await fixture.inCase(async (db) => {
      await proxy(db, { type: "TRAEFIK", status: "exited" });
      const c = client(db);
      expect((await c.call("POST", "proxy/settings", { certificateResolver: "bad resolver" })).body.error?.message).toBe("The certificate resolver field format is invalid.");
      expect((await c.call("POST", "proxy/settings", { generateExactLabels: "yes" })).body.error?.message).toBe("The generate exact labels field must be true or false.");
      const saved = await c.call("POST", "proxy/settings", { generateExactLabels: true });
      expect(saved.body.data).toMatchObject({ message: "Settings saved.", routing: { generateExactLabels: true } });
      expect(await settings(db, "generate_exact_labels")).toBe(true);
      expect(c.lines).toEqual([{ event: "ui.server.proxy.updated", context: { server_uuid: SERVER1, server_name: expect.any(String), changed_fields: ["generate_exact_labels"] } }]);
      // Unchanged: no line. A new resolver on a server that is not functional: saved, nothing written on it.
      await c.call("POST", "proxy/settings", { generateExactLabels: true });
      await c.call("POST", "proxy/settings", { generateExactLabels: true, certificateResolver: "myresolver" });
      expect(c.lines.map((l) => l.context.changed_fields)).toEqual([["generate_exact_labels"], ["traefik_certificate_resolver"]]);
      expect(await settings(db, "traefik_certificate_resolver")).toBe("myresolver");
      // On a functional server the new resolver rewrites the proxy's files: without the executor, 501 and nothing stored.
      await makeFunctional(db);
      const none = await c.call("POST", "proxy/settings", { certificateResolver: "other" });
      expect([none.status, none.body.error?.message]).toEqual([501, UNAVAILABLE("Writing the proxy's default redirect on the server")]);
      expect(await settings(db, "traefik_certificate_resolver")).toBe("myresolver");
    });
  });

  it("instantSaveRedirect() and resetCustomErrorPage(): stored, the redirect rewritten over SSH, the line when redirect_enabled changed", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      await proxy(db, { type: "TRAEFIK", status: "running" }, ", proxy_error_page = '<p>x</p>'");
      const ssh = fakeSsh();
      const c = client(db, {}, { SSH_SESSION: ssh.binding });
      const off = await c.call("POST", "proxy/redirect", { redirectEnabled: false });
      expect(off.body.data).toMatchObject({ message: "Proxy configuration saved.", routing: { redirectEnabled: false } });
      expect(((await server(db, "proxy")) as Record<string, unknown>).redirect_enabled).toBe(false);
      expect(ssh.batches.length).toBeGreaterThan(0);
      await c.call("POST", "proxy/redirect", { redirectEnabled: false });
      expect(c.lines).toEqual([{ event: "ui.server.proxy.updated", context: expect.objectContaining({ changed_fields: ["redirect_enabled"] }) }]);
      const reset = await c.call("POST", "proxy/error-page/reset");
      expect(reset.body.data).toMatchObject({ message: "Default error page restored.", routing: { customErrorPage: null } });
      expect(await server(db, "proxy_error_page")).toBeNull();
    });
  });

  it("submit() validates and saves the redirect URL, the error page and the resolver with the file", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      await proxy(db, { type: "TRAEFIK", status: "running", last_saved_proxy_configuration: CONFIG("traefik:v3.7"), last_saved_settings: "a", last_applied_settings: "a" });
      const ssh = fakeSsh();
      const c = client(db, {}, { SSH_SESSION: ssh.binding });
      const big = await c.call("POST", "proxy/configuration/save", { configuration: CONFIG("traefik:v3.7"), customErrorPage: "x".repeat(1048577) });
      expect(big.body.error?.message).toBe("The custom error page must not be larger than 1024 KB.");
      const local = await c.call("POST", "proxy/configuration/save", { configuration: CONFIG("traefik:v3.7"), redirectUrl: "http://private.example" });
      expect(local.status).toBe(422);
      expect(ssh.batches).toEqual([]);
      const saved = await c.call("POST", "proxy/configuration/save", { configuration: CONFIG("traefik:v3.7"), redirectUrl: "https://example.com", customErrorPage: "<p>down</p>", certificateResolver: "le" });
      expect(saved.status).toBe(200);
      expect(((await server(db, "proxy")) as Record<string, unknown>).redirect_url).toBe("https://example.com");
      expect([await server(db, "proxy_error_page"), await settings(db, "traefik_certificate_resolver")]).toEqual(["<p>down</p>", "le"]);
      expect(c.lines).toEqual([{ event: "ui.server.proxy.updated", context: expect.objectContaining({ changed_fields: ["traefik_certificate_resolver"] }) }]);
    });
  });

  it("Switch proxy: changeProxy() forgets the proxy; selectProxy() stores a type and starts the proxy in the Workflow", async () => {
    await fixture.inCase(async (db) => {
      await proxy(db, { type: "TRAEFIK", status: "exited" }, ", detected_traefik_version = '3.5.2'");
      const c = client(db);
      expect((await c.call("POST", "proxy/change")).body.data).toEqual({ proxy: { type: null, status: null } });
      expect([await server(db, "detected_traefik_version"), ((await server(db, "proxy")) as Record<string, unknown>).type]).toEqual([null, undefined]);
      expect((await c.call("GET", "proxy")).body.data).toMatchObject({ proxy: { type: null } });
      expect((await c.call("POST", "proxy/select", { proxyType: "apache" })).body.error?.message).toBe("Invalid proxy type.");
      // A server that is not functional: stored, nothing started.
      expect((await c.call("POST", "proxy/select", { proxyType: "caddy" })).body.data).toEqual({ proxy: { type: "CADDY", status: "exited" } });
      // A functional one starts it: without the executor, 501 and nothing stored; with it, the Workflow's "start".
      await makeFunctional(db);
      const none = await c.call("POST", "proxy/select", { proxyType: "TRAEFIK" });
      expect([none.status, none.body.error?.message]).toEqual([501, UNAVAILABLE("Starting the proxy on the server")]);
      expect(((await server(db, "proxy")) as Record<string, unknown>).type).toBe("CADDY");
      const created: Array<{ id: string; params: Record<string, unknown> }> = [];
      const workflow = { create: async (o: { id: string; params: Record<string, unknown> }) => void created.push(o) } as unknown as NonNullable<Env["SERVER_INSTALL_WORKFLOW"]>;
      const w = client(db, {}, { SSH_SESSION: fakeSsh().binding, SERVER_INSTALL_WORKFLOW: workflow });
      expect((await w.call("POST", "proxy/select", { proxyType: "TRAEFIK" })).status).toBe(200);
      expect(created.map((x) => x.params)).toEqual([expect.objectContaining({ kind: "proxy", action: "start" })]);
      expect(((await server(db, "proxy")) as Record<string, unknown>)).toMatchObject({ type: "TRAEFIK", status: "exited", last_saved_proxy_configuration: null });
      // NONE starts nothing.
      expect((await w.call("POST", "proxy/select", { proxyType: "none" })).status).toBe(200);
      expect(created).toHaveLength(1);
    });
  });
});

describe("Security", () => {
  it("shows the host key's fingerprints, its source and mode, and terminal access", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      expect((await c.call("GET", "security")).body.data).toMatchObject({
        hostKey: { mode: "warn", instanceMode: "warn", fingerprints: [], pendingFingerprints: [], pendingKeyHash: null, source: null, trustedAt: null, checkDisabled: false, checkEnforced: false },
        terminal: { isTerminalEnabled: true },
      });
      await setSettings(db, "ssh_host_key = $1, ssh_host_key_source = 'tofu', ssh_host_key_trusted_at = '2026-11-20 08:30:00', ssh_host_key_pending = $1, is_ssh_host_key_check_enforced = true", [`ssh-ed25519 ${ED25519}`]);
      const data = (await c.call("GET", "security")).body.data as { hostKey: Record<string, unknown> };
      expect(data.hostKey).toMatchObject({ mode: "enforce", fingerprints: [ED25519_FINGERPRINT], pendingFingerprints: [ED25519_FINGERPRINT], source: "tofu", trustedAt: "2026-11-20 08:30:00", checkEnforced: true });
      expect(data.hostKey.pendingKeyHash).toMatch(/^[0-9a-f]{64}$/);
      await setSettings(db, "is_ssh_host_key_check_disabled = true");
      expect(((await c.call("GET", "security")).body.data as { hostKey: { mode: string } }).hostKey.mode).toBe("off");
    });
  });

  it("toggleTerminal(): the setting flipped and saved, with Coolify's message", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      expect((await c.call("POST", "security/terminal", {})).body.data).toEqual({ terminal: { isTerminalEnabled: false }, message: "Terminal access has been disabled." });
      expect(await settings(db, "is_terminal_enabled")).toBe(false);
      expect((await c.call("POST", "security/terminal", {})).body.data).toEqual({ terminal: { isTerminalEnabled: true }, message: "Terminal access has been enabled." });
      expect(await settings(db, "is_terminal_enabled")).toBe(true);
    });
  });

  it("a host key change runs Coolify's checks, then answers that the connection check needs the executor, storing nothing", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      const refused = async (method: string, path: string, body: unknown) => {
        const r = await c.call(method, path, body);
        return [r.status, r.body.error?.message];
      };
      const hostKeyUnavailable = UNAVAILABLE("Checking the server's connection with the new host key");
      expect(await refused("POST", "security/host-key/trust", { pendingKeyHash: "x" })).toEqual([422, SERVER_PAGE_MESSAGES.noPendingKey]);
      await setSettings(db, "ssh_host_key = $1, ssh_host_key_pending = $1", [`ssh-ed25519 ${ED25519}`]);
      expect(await refused("POST", "security/host-key/trust", { pendingKeyHash: "0".repeat(64) })).toEqual([422, "The server sent another new host key. Reload the page and compare the key again."]);
      const hash = ((await c.call("GET", "security")).body.data as { hostKey: { pendingKeyHash: string } }).hostKey.pendingKeyHash;
      expect(await refused("POST", "security/host-key/trust", { pendingKeyHash: hash })).toEqual([501, hostKeyUnavailable]);
      expect(await refused("POST", "security/host-key/reset", {})).toEqual([501, hostKeyUnavailable]);
      expect(await refused("POST", "security/host-key/check", { disabled: true })).toEqual([501, hostKeyUnavailable]);
      expect(await refused("PATCH", "security/host-key/mode", { mode: "enforce" })).toEqual([501, hostKeyUnavailable]);
      // Nothing changed.
      expect(await settings(db, "ssh_host_key_pending")).toBe(`ssh-ed25519 ${ED25519}`);
      expect(await settings(db, "ssh_host_key")).toBe(`ssh-ed25519 ${ED25519}`);
      expect(await settings(db, "is_ssh_host_key_check_disabled")).toBe(false);
      expect(await settings(db, "is_ssh_host_key_check_enforced")).toBe(false);
      // setHostKeyCheckMode(): anything but warn or enforce changes nothing; a disabled check is refused first.
      expect((await c.call("PATCH", "security/host-key/mode", { mode: "off" })).body.data).toEqual({ changed: false });
      await setSettings(db, "is_ssh_host_key_check_disabled = true");
      expect(await refused("PATCH", "security/host-key/mode", { mode: "warn" })).toEqual([422, "The host key check is disabled for this server. Reload the page and enable the check first."]);
      // canBeValidated(): a server transferred away.
      await setServer(db, `server_metadata = '{"transfer":{"status":"transferred"}}'::json`);
      expect(await refused("POST", "security/host-key/reset", {})).toEqual(productName([422, "This server was transferred to another Coolify instance."]));
    });
  });

  it("Patching: the stored check, and Check for updates needs the executor", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      expect((await c.call("GET", "security/patches")).body.data).toMatchObject({ patches: { checkedAt: null, error: null, totalUpdates: 0, securityUpdates: null, rebootRequired: false, packageManager: null, frequency: "" } });
      await setSettings(db, `patch_checked_at = '2026-11-25 03:00:00', patch_check_result = '{"updates":[{"package":"curl"},{"package":"openssl"}],"security_updates":1,"reboot_required":true,"package_manager":"apt"}'::json`);
      expect((await c.call("GET", "security/patches")).body.data).toMatchObject({ patches: { checkedAt: "2026-11-25 03:00:00", totalUpdates: 2, securityUpdates: 1, rebootRequired: true, packageManager: "apt" } });
      const r = await c.call("POST", "security/patches/check");
      expect([r.status, r.body.error?.message]).toEqual([501, UNAVAILABLE("Checking the server for package updates")]);
      await setServer(db, `server_metadata = '{"transfer":{"status":"transferred"}}'::json`);
      const away = await c.call("POST", "security/patches/check");
      expect([away.status, away.body.error?.message]).toEqual(productName([422, "This server is managed by another Coolify instance."]));
    });
  });

  describe("Patching with the SSH executor and the server's Workflow (DP-237)", () => {
    /** A fake SSH_SESSION: every batch answered by `answer`, the scripts recorded. */
    function executor(answer: (script: string) => { out?: string; exit?: number }) {
      const scripts: string[] = [];
      const binding = {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async (request: Request) => {
            const { commands } = JSON.parse(await request.text()) as { commands: string[] };
            const script = commands.join("\n");
            scripts.push(script);
            const a = answer(script);
            const events = [...(a.out ?? "").split("\n").filter((l) => l !== "").map((line) => ({ t: "out", line })), { t: "exit", code: a.exit ?? 0 }];
            return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", { status: 200 });
          },
        }),
      } as unknown as NonNullable<Env["SSH_SESSION"]>;
      return { scripts, binding };
    }
    function withExecutor(db: TransactionalSqlExecutor, answer: (script: string) => { out?: string; exit?: number } = () => ({})) {
      const ssh = executor(answer);
      const created: Array<{ id: string; params: Record<string, unknown> }> = [];
      const workflow = { create: async (o: { id: string; params: Record<string, unknown> }) => void created.push(o) } as unknown as NonNullable<Env["SERVER_INSTALL_WORKFLOW"]>;
      return { ...client(db, {}, { SSH_SESSION: ssh.binding, SERVER_INSTALL_WORKFLOW: workflow }), scripts: ssh.scripts, created };
    }
    const CHECK = `'{"total_updates":3,"updates":[{"package":"openssl","new_version":"3.0.2","current_version":"3.0.1","security":true,"risk":null},{"package":"curl","new_version":"8.1","risk":null,"security":false},{"package":"docker-ce","new_version":"27.5","risk":"docker","security":false}],"held_updates":[{"package":"nginx","new_version":"1.24.1","current_version":"1.24.0","held_reason":"held"}],"security_updates":1,"reboot_required":true,"osId":"ubuntu","package_manager":"apt"}'::json`;

    it("the settings (DP-251): the frequency and the time, automatic security updates over SSH, Send test email", async () => {
      await fixture.inCase(async (db) => {
        const c = withExecutor(db);
        const settings = async () => (await db.execute<Record<string, unknown>>("SELECT patch_check_frequency, is_auto_security_updates_enabled, auto_security_updates_time FROM deploy.server_settings ORDER BY server_id LIMIT 1")).rows[0];
        const bad = await c.call("POST", "security/patches/settings", { frequency: "*/5 * * * *", time: "03:00" });
        expect([bad.status, bad.body.error?.message]).toEqual([422, "Invalid check frequency. Use a cron expression or a preset (daily, weekly, monthly) that runs at most once per hour."]);
        const saved = await c.call("POST", "security/patches/settings", { frequency: "daily", time: "04:30" });
        expect([saved.status, saved.body.data]).toEqual([200, { message: "Patch settings saved." }]);
        expect(await settings()).toEqual({ patch_check_frequency: "daily", is_auto_security_updates_enabled: false, auto_security_updates_time: "04:30" });
        // No check yet: the package manager is not known.
        const unknown = await c.call("POST", "security/patches/auto-security-updates", { time: "04:30" });
        expect([unknown.status, unknown.body.error?.message]).toEqual(productName([422, 'Automatic security updates are supported only on Debian, Ubuntu, and RHEL-family servers. Run "Check for updates" first, so Coolify knows the package manager.']));
        await setSettings(db, `patch_check_result = ${CHECK}`);
        const on = await c.call("POST", "security/patches/auto-security-updates", { time: "04:30" });
        expect([on.status, on.body.data]).toEqual([200, { message: "Automatic security updates turned on.", autoSecurityUpdates: true }]);
        expect(c.scripts).toHaveLength(1);
        expect(c.scripts[0]).toContain("unattended-upgrades");
        expect(await settings()).toMatchObject({ is_auto_security_updates_enabled: true });
        expect((await c.call("GET", "security/patches")).body.data).toMatchObject({ patches: { frequency: "daily", autoSecurityUpdates: true, autoSecurityUpdatesTime: "04:30", autoSecurityUpdatesSupported: true } });
        const mail = await c.call("POST", "security/patches/test-email");
        expect([mail.status, mail.body.error?.message]).toEqual([422, "Test email functionality is only available in development mode."]);
        // Without the SSH executor the switch answers 501 and stores nothing.
        const none = await client(db).call("POST", "security/patches/auto-security-updates", { time: "04:30" });
        expect(none.status).toBe(501);
        expect(await settings()).toMatchObject({ is_auto_security_updates_enabled: true });
      });
    });

    it("Check for updates: the running mark, then a manual patch check instance", async () => {
      await fixture.inCase(async (db) => {
        const c = withExecutor(db);
        const r = await c.call("POST", "security/patches/check");
        expect([r.status, r.body.data]).toEqual([200, { checking: true }]);
        expect(c.created.map((w) => w.params)).toEqual([{ kind: "patch-check", orgId: ORG1, serverId: expect.any(String), manual: true }]);
        expect(c.created[0]!.id).toMatch(new RegExp(`^patch-check-${SERVER1}-`));
        expect((await c.call("GET", "security/patches")).body.data).toMatchObject({ patches: { checking: true, packagesUpdateRunning: false } });
        expect(c.scripts).toEqual([]);
      });
    });

    it("the stored check's updates in render()'s order, the held ones, and the update's answers", async () => {
      await fixture.inCase(async (db) => {
        await makeFunctional(db);
        await setSettings(db, `patch_checked_at = '2026-11-25 03:00:00', patch_check_result = ${CHECK}`);
        const c = withExecutor(db, (script) => (script === "ls /" ? { out: "bin" } : { exit: 1 }));
        const page = (await c.call("GET", "security/patches")).body.data as { patches: Record<string, unknown> };
        expect((page.patches.updates as Array<{ package: string }>).map((u) => u.package)).toEqual(["openssl", "docker-ce", "curl"]);
        expect(page.patches).toMatchObject({ riskyUpdates: 1, fullUpgradeOnly: false, removeUnusedSupported: true, heldUpdates: [{ package: "nginx", reason: "Held" }], checking: false });
        // updatePackage(): only a package of the last check; updateSelectedPackages(): a selection.
        expect(await c.call("POST", "security/patches/update", { package: "nginx" })).toMatchObject({ status: 422, body: { error: { message: "This package has no update in the last check." } } });
        expect(await c.call("POST", "security/patches/update", { packages: ["nope"] })).toMatchObject({ status: 422, body: { error: { message: "Select the packages to update." } } });
        expect(c.created).toEqual([]);
        // UpdatePackage::handle(): serverStatus() (`ls /`), then the packages in the check's order.
        const r = await c.call("POST", "security/patches/update", { packages: ["curl", "openssl", "nope"] });
        expect([r.status, r.body.data]).toEqual([200, { packagesUpdateRunning: true }]);
        expect(c.scripts).toEqual(["ls /"]);
        expect(c.created.map((w) => w.params)).toEqual([{ kind: "packages-update", orgId: ORG1, serverId: expect.any(String), action: "update", packages: ["openssl", "curl"], all: false, packageManager: "apt" }]);
        expect((await c.call("GET", "security/patches")).body.data).toMatchObject({ patches: { packagesUpdateRunning: true } });
      });
    });

    it("Update all packages and Remove unused packages; a server that does not answer is not ready", async () => {
      await fixture.inCase(async (db) => {
        await makeFunctional(db);
        await setSettings(db, `patch_check_result = ${CHECK}`);
        let up = true;
        const c = withExecutor(db, () => (up ? { out: "bin" } : { exit: 255 }));
        expect((await c.call("POST", "security/patches/update", { all: true })).body.data).toEqual({ packagesUpdateRunning: true });
        expect((await c.call("POST", "security/patches/remove-unused")).body.data).toEqual({ packagesUpdateRunning: true });
        expect(c.created.map((w) => [w.params.action, w.params.all])).toEqual([
          ["update", true],
          ["remove_unused", false],
        ]);
        up = false;
        expect(await c.call("POST", "security/patches/update", { all: true })).toMatchObject({ status: 422, body: { error: { message: "Server is not reachable or not ready." } } });
        await setSettings(db, `patch_check_result = '{"osId":"alpine","package_manager":"apk"}'::json`);
        expect(await c.call("POST", "security/patches/remove-unused")).toMatchObject(productName({ status: 422, body: { error: { message: "Coolify cannot remove unused packages on this operating system." } } }));
        await setSettings(db, `patch_check_result = NULL`);
        expect(await c.call("POST", "security/patches/update", { all: true })).toMatchObject({ status: 422, body: { error: { message: 'Run "Check for updates" first.' } } });
      });
    });

    it("Reboot: RebootServer's command, its toast and the check five minutes later; the refusals", async () => {
      await fixture.inCase(async (db) => {
        const c = withExecutor(db, (script) => (script.includes("echo REBOOT_SCHEDULED") ? { out: "REBOOT_SCHEDULED" } : {}));
        expect(await c.call("POST", "security/patches/reboot")).toMatchObject({ status: 422, body: { error: { message: "Server is not reachable or not ready." } } });
        await makeFunctional(db);
        const r = await c.call("POST", "security/patches/reboot");
        expect([r.status, r.body.data]).toEqual(productName([200, { message: "Reboot started. The server is back in a few minutes, and Coolify then checks it again." }]));
        expect(c.scripts).toHaveLength(1);
        expect(c.created.map((w) => w.params)).toEqual([{ kind: "patch-check", orgId: ORG1, serverId: expect.any(String), manual: true, delaySeconds: 300 }]);
        expect(c.created[0]!.id).toMatch(/^patch-check-reboot-/);
        const silent = withExecutor(db);
        expect(await silent.call("POST", "security/patches/reboot")).toMatchObject({ status: 422, body: { error: { message: "The reboot could not be started." } } });
        await setServer(db, `server_metadata = '{"transfer":{"status":"transferred"}}'::json`);
        expect(await c.call("POST", "security/patches/reboot")).toMatchObject(productName({ status: 422, body: { error: { message: "This server is managed by another Coolify instance." } } }));
      });
    });

    it("without the executor every action is a 501 after Coolify's checks", async () => {
      await fixture.inCase(async (db) => {
        await makeFunctional(db);
        await setSettings(db, `patch_check_result = ${CHECK}`);
        const c = client(db);
        for (const [path, text] of [
          ["update", "Updating the packages of the server"],
          ["reboot", "Rebooting the server"],
          ["remove-unused", "Removing the unused packages of the server"],
        ] as const) {
          const r = await c.call("POST", `security/patches/${path}`, { all: true });
          expect([r.status, r.body.error?.message]).toEqual([501, UNAVAILABLE(text)]);
        }
      });
    });
  });
});

describe("Cloudflare Tunnel", () => {
  it("marks a manual configuration as complete: the setting saved, the host key forgotten", async () => {
    await fixture.inCase(async (db) => {
      await setSettings(db, "ssh_host_key = $1", [`ssh-ed25519 ${ED25519}`]);
      const c = client(db);
      expect((await c.call("GET", "cloudflare-tunnel")).body.data).toMatchObject({ tunnel: { enabled: false, managedTunnelName: null, ipPrevious: null } });
      expect((await c.call("POST", "cloudflare-tunnel/manual")).body.data).toEqual({ enabled: true, message: "Cloudflare Tunnel enabled.", level: "success", unavailable: null });
      expect(await settings(db, "is_cloudflare_tunnel")).toBe(true);
      expect(await settings(db, "ssh_host_key")).toBeNull();
    });
  });

  it("disables it: the previous IP restored and Coolify's success, or its warning; removing cloudflared needs the executor", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      await setSettings(db, "is_cloudflare_tunnel = true");
      expect((await c.call("POST", "cloudflare-tunnel/disable")).body.data).toEqual({
        enabled: false,
        message: "Cloudflare Tunnel disabled. Action required: Update the server IP address to its real IP address in the Advanced settings.",
        level: "warning",
        warnings: [],
        unavailable: UNAVAILABLE("Removing cloudflared from the server"),
      });
      expect(await settings(db, "is_cloudflare_tunnel")).toBe(false);
      expect(await server(db, "ip")).toBe("203.0.113.10");
      await setSettings(db, "is_cloudflare_tunnel = true");
      await setServer(db, "ip = 'ssh.example.com', ip_previous = '203.0.113.10'");
      expect((await c.call("POST", "cloudflare-tunnel/disable")).body.data).toMatchObject({ message: "Cloudflare Tunnel disabled. Manually updated the server IP address to its previous IP address.", level: "success" });
      expect(await server(db, "ip")).toBe("203.0.113.10");
      expect(await server(db, "ip_previous")).toBe("ssh.example.com");
    });
  });

  it("refuses a tunnel Coolify manages (its teardown needs the executor) and a server transferred away, storing nothing", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      await setSettings(db, "is_cloudflare_tunnel = true, cloudflare_tunnel_id = 'tunnel-1'");
      expect((await c.call("GET", "cloudflare-tunnel")).body.data).toMatchObject({ tunnel: { enabled: true, managedTunnelName: `coolify-${SERVER1}` } });
      const managed = await c.call("POST", "cloudflare-tunnel/disable");
      expect([managed.status, managed.body.error?.message]).toEqual([501, UNAVAILABLE("Deleting the Cloudflare tunnel and removing cloudflared from the server")]);
      expect(await settings(db, "is_cloudflare_tunnel")).toBe(true);
      await setServer(db, `server_metadata = '{"transfer":{"status":"transferred"}}'::json`);
      for (const action of ["manual", "disable"]) {
        const r = await c.call("POST", `cloudflare-tunnel/${action}`);
        expect([action, r.status, r.body.error?.message]).toEqual(productName([action, 422, "This server is managed by another Coolify instance."]));
      }
      const update = await c.call("POST", "cloudflare-tunnel/update");
      expect([update.status, update.body.error?.message]).toEqual([501, UNAVAILABLE("Updating cloudflared on the server")]);
    });
  });
});

describe("DP-318: the automated Cloudflare Tunnel setup with a tunnel token", () => {
  const TOKEN = "eyJhIjoiYWNjb3VudCIsInQiOiJ0dW5uZWwiLCJzIjoic2VjcmV0In0=";
  /** A fake SSH_SESSION: every batch answered by `answer`, the scripts recorded. */
  function executor(answer: (script: string) => { out?: string; exit?: number }) {
    const scripts: string[] = [];
    const fetch = async (request: Request) => {
      const { commands } = JSON.parse(await request.text()) as { commands: string[] };
      const script = commands.join("\n");
      scripts.push(script);
      const a = answer(script);
      const events = [...(a.out ?? "").split("\n").filter((l) => l !== "").map((line) => ({ t: "out", line })), { t: "exit", code: a.exit ?? 0 }];
      return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", { status: 200 });
    };
    const binding = { idFromName: (name: string) => name, get: () => ({ fetch }) } as unknown as NonNullable<Env["SSH_SESSION"]>;
    return { scripts, binding, fetch };
  }

  it("normalizes the SSH domain and writes ConfigureCloudflared's Compose file as Yaml::dump($config, 12, 2)", () => {
    expect(normalizeSshDomain(" https://SSH.Example.com/ ")).toBe("ssh.example.com");
    // str()->replace() is case-sensitive and runs before lower(), as Coolify's.
    expect(normalizeSshDomain("HTTPS://ssh.example.com")).toBe("https:ssh.example.com");
    expect(cloudflaredCompose("tok")).toBe(
      [
        "services:",
        "  coolify-cloudflared:",
        "    container_name: coolify-cloudflared",
        "    image: 'cloudflare/cloudflared:latest'",
        "    restart: unless-stopped",
        "    network_mode: host",
        "    command: 'tunnel run'",
        "    environment:",
        "      - TUNNEL_TOKEN=tok",
        "      - 'TUNNEL_METRICS=127.0.0.1:60123'",
        "    healthcheck:",
        "      test:",
        "        - CMD",
        "        - cloudflared",
        "        - tunnel",
        "        - '--metrics'",
        "        - '127.0.0.1:60123'",
        "        - ready",
        "      interval: 5s",
        "      timeout: 30s",
        "      retries: 5",
        "      start_period: 120s",
        "",
      ].join("\n"),
    );
  });

  it("refuses without the executor or with a field missing, and on a server transferred away, starting nothing", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      const none = client(db);
      const r = await none.call("POST", "cloudflare-tunnel/automated", { cloudflareToken: TOKEN, sshDomain: "ssh.example.com" });
      expect([r.status, r.body.error?.message]).toEqual([501, UNAVAILABLE("Configuring cloudflared on the server")]);
      const ssh = executor(() => ({}));
      const created: Array<{ id: string; params: Record<string, unknown> }> = [];
      const workflow = { create: async (o: { id: string; params: Record<string, unknown> }) => void created.push(o) } as unknown as NonNullable<Env["SERVER_INSTALL_WORKFLOW"]>;
      const c = client(db, {}, { SSH_SESSION: ssh.binding, SERVER_INSTALL_WORKFLOW: workflow });
      expect((await c.call("POST", "cloudflare-tunnel/automated", { sshDomain: "ssh.example.com" })).body.error?.message).toBe("The cloudflare token field is required.");
      expect((await c.call("POST", "cloudflare-tunnel/automated", { cloudflareToken: TOKEN, sshDomain: "https:///" })).body.error?.message).toBe("The ssh domain field is required.");
      await setServer(db, `server_metadata = '{"transfer":{"status":"transferred"}}'::json`);
      expect((await c.call("POST", "cloudflare-tunnel/automated", { cloudflareToken: TOKEN, sshDomain: "ssh.example.com" })).body.error?.message).toBe(productName("This server is managed by another Coolify instance."));
      expect([ssh.scripts, created]).toEqual([[], []]);
      expect(await settings(db, "is_cloudflare_tunnel")).toBe(false);
    });
  });

  it("writes the Compose file over SSH and starts the server's Workflow without the token; the activity is read back", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      const ssh = executor(() => ({}));
      const created: Array<{ id: string; params: Record<string, unknown> }> = [];
      const workflow = {
        create: async (o: { id: string; params: Record<string, unknown> }) => void created.push(o),
        get: async () => ({ status: async () => ({ status: "complete", output: { ran: true, message: null, output: "Pulling latest Cloudflare Tunnel image.", enabled: true } }) }),
      } as unknown as NonNullable<Env["SERVER_INSTALL_WORKFLOW"]>;
      const c = client(db, {}, { SSH_SESSION: ssh.binding, SERVER_INSTALL_WORKFLOW: workflow });
      const r = await c.call("POST", "cloudflare-tunnel/automated", { cloudflareToken: TOKEN, sshDomain: "https://SSH.example.com/" });
      expect(r.status).toBe(200);
      expect(ssh.scripts).toEqual([cloudflaredWriteCommands(TOKEN).join("\n")]);
      expect(ssh.scripts[0]).toContain(btoa(cloudflaredCompose(TOKEN)));
      expect(created).toHaveLength(1);
      expect(created[0]!.params).toMatchObject({ kind: "cloudflared", orgId: ORG1, serverUuid: SERVER1, sshDomain: "ssh.example.com" });
      expect(JSON.stringify(created[0])).not.toContain(TOKEN);
      expect(r.body.data).toEqual({ activityId: created[0]!.id, sshDomain: "ssh.example.com" });
      // Nothing is marked until the container is healthy.
      expect(await settings(db, "is_cloudflare_tunnel")).toBe(false);
      const activity = await c.call("GET", `cloudflare-tunnel/activity/${created[0]!.id}`);
      expect(activity.body.data).toEqual({ activity: { status: "finished", output: "Pulling latest Cloudflare Tunnel image.", done: true } });
      expect((await c.call("GET", "cloudflare-tunnel/activity/sysbox-install-x-1")).status).toBe(404);
    });
  });

  it("the job: the rest of ConfigureCloudflared, three health checks, then the tunnel on and the address the SSH domain", async () => {
    await fixture.inCase(async (db) => {
      await setSettings(db, "ssh_host_key = $1", [`ssh-ed25519 ${ED25519}`]);
      const serverId = String((await withOrg(db, ORG1, (tx) => tx.execute<{ id: unknown }>("SELECT id FROM deploy.servers WHERE uuid = $1", [SERVER1]))).rows[0]!.id);
      const params = { kind: "cloudflared" as const, orgId: ORG1, serverId, serverUuid: SERVER1, sshDomain: "ssh.example.com" };
      const deps = (answer: (script: string) => { out?: string; exit?: number }) => {
        const ssh = executor(answer);
        return { ssh, deps: { db: () => ({ execute: db.execute.bind(db), transaction: db.transaction.bind(db), dispose: async () => undefined }) as never, executorFetch: () => (path: string, init: RequestInit) => ssh.fetch(new Request(`https://x${path}`, init)), secret: TEST_KEK } };
      };
      const sleeps: number[] = [];
      const steps = { do: <T>(_name: string, fn: () => Promise<T>) => fn(), sleep: async (_name: string, seconds: number) => void sleeps.push(seconds) };

      // Never healthy: three checks five seconds apart, nothing stored.
      const sick = deps((script) => (script.includes("docker inspect") ? { out: "false", exit: 1 } : { out: "Pulling latest Cloudflare Tunnel image." }));
      const failed = await runCloudflaredJob(steps, sick.deps as never, params);
      expect(failed).toEqual({ ran: true, message: null, output: "Pulling latest Cloudflare Tunnel image.\nCloudflare Tunnels container failed all health checks.", enabled: false });
      expect(sick.ssh.scripts[0]).toBe(cloudflaredStartCommands().join("\n"));
      expect(sick.ssh.scripts.slice(1)).toEqual([CLOUDFLARED_HEALTH_COMMAND, CLOUDFLARED_HEALTH_COMMAND, CLOUDFLARED_HEALTH_COMMAND]);
      expect(sleeps).toEqual([5, 5]);
      expect(await settings(db, "is_cloudflare_tunnel")).toBe(false);
      expect(await server(db, "ip")).toBe("203.0.113.10");

      // Healthy on the second check: the tunnel on, the host key forgotten, the address the SSH domain.
      let checks = 0;
      const well = deps((script) => (script.includes("docker inspect") ? (++checks >= 2 ? { out: "true" } : { out: "false", exit: 1 }) : {}));
      expect(await runCloudflaredJob(steps, well.deps as never, params)).toMatchObject({ ran: true, enabled: true });
      expect(await settings(db, "is_cloudflare_tunnel")).toBe(true);
      expect(await settings(db, "ssh_host_key")).toBeNull();
      expect(await server(db, "ip")).toBe("ssh.example.com");
      expect(await server(db, "ip_previous")).toBe("203.0.113.10");
    });
  });
});

describe("DP-327: the Cloudflare Tunnel through the Cloudflare API, its update and its removal", () => {
  const TUNNEL_TOKEN = "eyJ0dW5uZWwiOiJ0b2tlbiJ9";
  const TOKEN_UUID = "i2paritycloudflaretun002";
  /** A fake SSH_SESSION: every batch answered by `answer`, the scripts recorded. */
  function executor(answer: (script: string) => { out?: string; exit?: number } = () => ({})) {
    const scripts: string[] = [];
    const fetch = async (request: Request) => {
      const { commands } = JSON.parse(await request.text()) as { commands: string[] };
      const script = commands.join("\n");
      scripts.push(script);
      const a = answer(script);
      const events = [...(a.out ?? "").split("\n").filter((l) => l !== "").map((line) => ({ t: "out", line })), { t: "exit", code: a.exit ?? 0 }];
      return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", { status: 200 });
    };
    const binding = { idFromName: (name: string) => name, get: () => ({ fetch }) } as unknown as NonNullable<Env["SSH_SESSION"]>;
    return { scripts, binding, fetch };
  }
  function workflowOf() {
    const created: Array<{ id: string; params: Record<string, unknown> }> = [];
    const workflow = { create: async (o: { id: string; params: Record<string, unknown> }) => void created.push(o) } as unknown as NonNullable<Env["SERVER_INSTALL_WORKFLOW"]>;
    return { created, workflow };
  }
  /** Cloudflare's API as a test answers it: `route` gets "METHOD path?query" and the JSON body; the calls recorded. */
  function cloudflare(route: (call: string, body: unknown) => { status?: number; json: unknown } | undefined) {
    const calls: Array<{ call: string; body: unknown; auth: string | null }> = [];
    const sleeps: number[] = [];
    const net: ProviderNetwork = {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const call = `${init?.method ?? "GET"} ${url.pathname.replace("/client/v4", "")}${url.search}`;
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        calls.push({ call, body, auth: new Headers(init?.headers).get("authorization") });
        const r = route(call, body) ?? { status: 404, json: { success: false, errors: [{ message: "not found" }] } };
        return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
      sleep: async (ms) => void sleeps.push(ms),
    };
    return { net, calls, sleeps };
  }
  const ok = (result: unknown) => ({ json: { success: true, result } });
  const serverId = async (db: TransactionalSqlExecutor) => String((await withOrg(db, ORG1, (tx) => tx.execute<{ id: unknown }>("SELECT id FROM deploy.servers WHERE uuid = $1", [SERVER1]))).rows[0]!.id);
  const records = (db: TransactionalSqlExecutor) =>
    withOrg(db, ORG1, async (tx) =>
      (
        await tx.execute<{ name: string; type: string; content: string; owned: boolean; provider_record_id: string; resource_type: string }>(
          `SELECT r.name, r.type, r.content, r.owned, r.provider_record_id, f.resource_type FROM deploy.managed_dns_records r JOIN deploy.managed_dns_record_references f ON f.managed_dns_record_id = r.id ORDER BY r.id`,
        )
      ).rows,
    );

  it("the page lists the org's Cloudflare tokens that can manage tunnels, for writers only", async () => {
    await fixture.inCase(async (db) => {
      expect((await client(db).call("GET", "cloudflare-tunnel")).body.data).toMatchObject({ tokens: [{ uuid: TOKEN_UUID, name: "Parity Tunnel" }], hasCloudflareTokens: true });
      expect((await client(db, { write: false }).call("GET", "cloudflare-tunnel")).body.data).toMatchObject({ tokens: [], hasCloudflareTokens: false, canUpdate: false });
    });
  });

  it("refuses a missing or invalid field, a token without the tunnel capability and a server transferred away, asking Cloudflare nothing", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      const cf = cloudflare(() => undefined);
      const c = client(db, {}, { SSH_SESSION: executor().binding, SERVER_INSTALL_WORKFLOW: workflowOf().workflow }, cf.net);
      const message = async (body: unknown) => (await c.call("POST", "cloudflare-tunnel/api", body)).body.error?.message;
      expect(await message({ sshDomain: "ssh.example.net" })).toBe("The Cloudflare token field is required.");
      expect(await message({ integrationTokenUuid: TOKEN_UUID })).toBe("The SSH hostname field is required.");
      expect(await message({ integrationTokenUuid: TOKEN_UUID, sshDomain: "ssh_bad.example.net" })).toBe("The SSH hostname contains invalid characters. Only letters (a-z, A-Z), numbers (0-9), hyphens (-), and dots (.) are allowed.");
      expect(await message({ integrationTokenUuid: "i1paritycloudflaredns001", sshDomain: "ssh.example.net" })).toBe("Select a Cloudflare token of this server team with the Cloudflare Tunnel capability.");
      expect(await message({ integrationTokenUuid: "i6othercloudflare0000006", sshDomain: "ssh.example.net" })).toBe("Select a Cloudflare token of this server team with the Cloudflare Tunnel capability.");
      await setServer(db, `server_metadata = '{"transfer":{"status":"transferred"}}'::json`);
      expect(await message({ integrationTokenUuid: TOKEN_UUID, sshDomain: "ssh.example.net" })).toBe("This server is managed by another Coolify instance.");
      expect(cf.calls).toEqual([]);
    });
  });

  it("sets up the tunnel: created by name, its ingress, a proxied CNAME tracked for the server, then cloudflared with the tunnel token", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      const ssh = executor();
      const wf = workflowOf();
      const cf = cloudflare((call) => {
        if (call === "GET /accounts/acc-1/cfd_tunnel?name=coolify-s1parityserveruuid000001&is_deleted=false") return ok([]);
        if (call === "POST /accounts/acc-1/cfd_tunnel") return ok({ id: "tun-1", token: TUNNEL_TOKEN });
        if (call === "PUT /accounts/acc-1/cfd_tunnel/tun-1/configurations") return ok({});
        if (call === "GET /zones/zone-net/dns_records?name=ssh.example.net&per_page=100") return ok([]);
        if (call === "POST /zones/zone-net/dns_records") return ok({ id: "rec-1" });
        return undefined;
      });
      const c = client(db, {}, { SSH_SESSION: ssh.binding, SERVER_INSTALL_WORKFLOW: wf.workflow }, cf.net);
      const r = await c.call("POST", "cloudflare-tunnel/api", { integrationTokenUuid: TOKEN_UUID, sshDomain: "https://SSH.example.net/" });
      expect(r.status).toBe(200);
      expect(cf.calls.map((x) => x.call)).toEqual([
        "GET /accounts/acc-1/cfd_tunnel?name=coolify-s1parityserveruuid000001&is_deleted=false",
        "POST /accounts/acc-1/cfd_tunnel",
        "PUT /accounts/acc-1/cfd_tunnel/tun-1/configurations",
        "GET /zones/zone-net/dns_records?name=ssh.example.net&per_page=100",
        "POST /zones/zone-net/dns_records",
      ]);
      expect(cf.calls.every((x) => x.auth === "Bearer cf-team1-tunnel")).toBe(true);
      expect(cf.calls[1]!.body).toEqual({ name: `coolify-${SERVER1}`, config_src: "cloudflare" });
      expect(cf.calls[2]!.body).toEqual({ config: { ingress: [{ hostname: "ssh.example.net", service: "ssh://localhost:22" }, { service: "http_status:404" }] } });
      expect(cf.calls[4]!.body).toMatchObject({ type: "CNAME", name: "ssh.example.net", content: "tun-1.cfargotunnel.com", ttl: 1, proxied: true });
      expect(String((cf.calls[4]!.body as { comment: string }).comment)).toMatch(/^managed-by: freeploy test\//);
      expect(await records(db)).toEqual([{ name: "ssh.example.net", type: "CNAME", content: "tun-1.cfargotunnel.com", owned: true, provider_record_id: "rec-1", resource_type: "App\\Models\\Server" }]);
      expect([await settings(db, "cloudflare_tunnel_id"), await settings(db, "cloudflare_tunnel_account_id"), String(await settings(db, "cloudflare_tunnel_integration_token_id"))]).toEqual(["tun-1", "acc-1", "2"]);
      // ConfigureCloudflared with the tunnel token Cloudflare returned; the Workflow's parameters never carry it.
      expect(ssh.scripts).toEqual([cloudflaredWriteCommands(TUNNEL_TOKEN).join("\n")]);
      expect(wf.created[0]!.params).toMatchObject({ kind: "cloudflared", serverUuid: SERVER1, sshDomain: "ssh.example.net" });
      expect(JSON.stringify(wf.created)).not.toContain(TUNNEL_TOKEN);
      expect(r.body.data).toEqual({ activityId: wf.created[0]!.id, sshDomain: "ssh.example.net", integrationTokenUuid: TOKEN_UUID });
      expect(await settings(db, "is_cloudflare_tunnel")).toBe(false);
    });
  });

  it("synchronizes the token's zones once when none manages the hostname, and reuses a tunnel by name", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      const cf = cloudflare((call) => {
        if (call === "GET /zones?page=1&per_page=50") return { json: { success: true, result: [{ id: "zone-io", name: "Example.IO", account: { id: "acc-2", name: "Two" } }], result_info: { total_pages: 1 } } };
        if (call.startsWith("GET /accounts/acc-2/cfd_tunnel?")) return ok([{ id: "tun-9", name: `coolify-${SERVER1}` }]);
        if (call === "GET /accounts/acc-2/cfd_tunnel/tun-9/token") return ok(TUNNEL_TOKEN);
        if (call === "PUT /accounts/acc-2/cfd_tunnel/tun-9/configurations") return ok({});
        if (call.startsWith("GET /zones/zone-io/dns_records")) return ok([{ id: "rec-9", type: "CNAME", name: "ssh.example.io", content: "tun-9.cfargotunnel.com", comment: null }]);
        return undefined;
      });
      const c = client(db, {}, { SSH_SESSION: executor().binding, SERVER_INSTALL_WORKFLOW: workflowOf().workflow }, cf.net);
      expect((await c.call("POST", "cloudflare-tunnel/api", { integrationTokenUuid: TOKEN_UUID, sshDomain: "ssh.example.io" })).status).toBe(200);
      expect(cf.calls.map((x) => x.call.split("?")[0])).toEqual(["GET /zones", "GET /accounts/acc-2/cfd_tunnel", "GET /accounts/acc-2/cfd_tunnel/tun-9/token", "PUT /accounts/acc-2/cfd_tunnel/tun-9/configurations", "GET /zones/zone-io/dns_records"]);
      // The record already pointed to the tunnel: adopted, never owned.
      expect(await records(db)).toEqual([{ name: "ssh.example.io", type: "CNAME", content: "tun-9.cfargotunnel.com", owned: false, provider_record_id: "rec-9", resource_type: "App\\Models\\Server" }]);
    });
  });

  it("a record in the way answers 409 with the conflict and deletes the tunnel it created; confirmed, the record is replaced and proxied", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      const ssh = executor();
      const wf = workflowOf();
      let tunnels = 0;
      const cf = cloudflare((call) => {
        if (call.startsWith("GET /accounts/acc-1/cfd_tunnel?")) return ok([]);
        if (call === "POST /accounts/acc-1/cfd_tunnel") return ok({ id: `tun-${++tunnels}`, token: TUNNEL_TOKEN });
        if (call.startsWith("PUT ")) return ok({});
        if (call.startsWith("DELETE /accounts/acc-1/cfd_tunnel/")) return ok({});
        if (call.startsWith("GET /zones/zone-net/dns_records")) return ok([{ id: "rec-a", type: "A", name: "ssh.example.net", content: "198.51.100.7" }]);
        if (call === "PATCH /zones/zone-net/dns_records/rec-a") return ok({ id: "rec-a" });
        return undefined;
      });
      const c = client(db, {}, { SSH_SESSION: ssh.binding, SERVER_INSTALL_WORKFLOW: wf.workflow }, cf.net);
      const r = await c.call("POST", "cloudflare-tunnel/api", { integrationTokenUuid: TOKEN_UUID, sshDomain: "ssh.example.net" });
      expect([r.status, r.body.error?.message]).toEqual([409, "DNS record already points to 198.51.100.7."]);
      expect((r.body.error as unknown as { details: unknown }).details).toEqual({ dnsConflict: { recordId: "rec-a", current: "198.51.100.7", hostname: "ssh.example.net", integrationTokenUuid: TOKEN_UUID } });
      expect(cf.calls.at(-1)!.call).toBe("DELETE /accounts/acc-1/cfd_tunnel/tun-1");
      expect([ssh.scripts, wf.created, await records(db), await settings(db, "cloudflare_tunnel_id")]).toEqual([[], [], [], null]);

      const replaced = await c.call("POST", "cloudflare-tunnel/api", { integrationTokenUuid: TOKEN_UUID, sshDomain: "ssh.example.net", conflict: { recordId: "rec-a", current: "198.51.100.7" } });
      expect(replaced.status).toBe(200);
      expect(cf.calls.find((x) => x.call === "PATCH /zones/zone-net/dns_records/rec-a")!.body).toEqual({ content: "tun-2.cfargotunnel.com", type: "CNAME", proxied: true });
      expect(await records(db)).toEqual([{ name: "ssh.example.net", type: "CNAME", content: "tun-2.cfargotunnel.com", owned: false, provider_record_id: "rec-a", resource_type: "App\\Models\\Server" }]);
      // A conflict that is no longer there.
      const gone = await c.call("POST", "cloudflare-tunnel/api", { integrationTokenUuid: TOKEN_UUID, sshDomain: "ssh.example.net", conflict: { recordId: "rec-b", current: "198.51.100.7" } });
      expect([gone.status, gone.body.error?.message]).toEqual([422, "The DNS conflict is no longer available. Check the record again."]);
    });
  });

  it("Cloudflare's refusal is the error toast (the missing tunnel permission)", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      const cf = cloudflare(() => ({ status: 403, json: { success: false } }));
      const c = client(db, {}, { SSH_SESSION: executor().binding, SERVER_INSTALL_WORKFLOW: workflowOf().workflow }, cf.net);
      const r = await c.call("POST", "cloudflare-tunnel/api", { integrationTokenUuid: TOKEN_UUID, sshDomain: "ssh.example.net" });
      expect([r.status, r.body.error?.message]).toEqual([422, "The Cloudflare token needs the Account → Cloudflare Tunnel → Edit permission."]);
    });
  });

  it("disabling a managed tunnel stops cloudflared detached, deletes the record it created and the tunnel, forgets it and restores the address", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      const id = await serverId(db);
      await setSettings(db, "is_cloudflare_tunnel = true, cloudflare_tunnel_id = 'tun-1', cloudflare_tunnel_account_id = 'acc-1', cloudflare_tunnel_integration_token_id = 2");
      await setServer(db, "ip = 'ssh.example.net', ip_previous = '203.0.113.10'");
      const comment = "managed-by: freeploy test/rec0000000000000000001";
      await withOrg(db, ORG1, async (tx) => {
        const r = await tx.execute<{ id: string }>(
          `INSERT INTO deploy.managed_dns_records (uuid, integration_token_id, dns_provider_zone_id, provider_record_id, type, name, content, owned, org_id) VALUES ('rec0000000000000000001', 2, 3, 'rec-1', 'CNAME', 'ssh.example.net', 'tun-1.cfargotunnel.com', true, $1) RETURNING id`,
          [ORG1],
        );
        await tx.execute(`INSERT INTO deploy.managed_dns_record_references (managed_dns_record_id, resource_type, resource_id, org_id) VALUES ($1, 'App\\Models\\Server', $2, $3)`, [r.rows[0]!.id, id, ORG1]);
      });
      let deletes = 0;
      const cf = cloudflare((call) => {
        if (call === "GET /zones/zone-net/dns_records/rec-1") return ok({ id: "rec-1", type: "CNAME", name: "ssh.example.net", content: "tun-1.cfargotunnel.com", comment });
        if (call === "DELETE /zones/zone-net/dns_records/rec-1") return ok({});
        if (call === "DELETE /accounts/acc-1/cfd_tunnel/tun-1/connections") return ok({});
        // The connector still disconnects on the first attempt.
        if (call === "DELETE /accounts/acc-1/cfd_tunnel/tun-1") return ++deletes < 2 ? { status: 400, json: { success: false } } : ok({});
        return undefined;
      });
      const ssh = executor();
      const c = client(db, {}, { SSH_SESSION: ssh.binding }, cf.net);
      const r = await c.call("POST", "cloudflare-tunnel/disable");
      expect(r.body.data).toEqual({ enabled: false, message: "Cloudflare Tunnel disabled. Manually updated the server IP address to its previous IP address.", level: "success", warnings: [], unavailable: null });
      expect(ssh.scripts).toEqual(["nohup setsid sh -c 'sleep 2; docker rm -f coolify-cloudflared' > /dev/null 2>&1 < /dev/null &"]);
      expect(cf.calls.map((x) => x.call)).toEqual([
        "GET /zones/zone-net/dns_records/rec-1",
        "DELETE /zones/zone-net/dns_records/rec-1",
        "DELETE /accounts/acc-1/cfd_tunnel/tun-1/connections",
        "DELETE /accounts/acc-1/cfd_tunnel/tun-1",
        "DELETE /accounts/acc-1/cfd_tunnel/tun-1/connections",
        "DELETE /accounts/acc-1/cfd_tunnel/tun-1",
      ]);
      expect(cf.sleeps).toEqual([2000]);
      expect(await records(db)).toEqual([]);
      expect([await settings(db, "is_cloudflare_tunnel"), await settings(db, "cloudflare_tunnel_id"), await settings(db, "cloudflare_tunnel_integration_token_id"), await server(db, "ip")]).toEqual([false, null, null, "203.0.113.10"]);
    });
  });

  it("a managed tunnel whose token is gone is still disabled, with tearDown()'s warnings", async () => {
    await fixture.inCase(async (db) => {
      await setSettings(db, "is_cloudflare_tunnel = true, cloudflare_tunnel_id = 'tun-1', cloudflare_tunnel_account_id = 'acc-1', cloudflare_tunnel_integration_token_id = 99");
      const c = client(db, {}, { SSH_SESSION: executor().binding }, cloudflare(() => undefined).net);
      const r = await c.call("POST", "cloudflare-tunnel/disable");
      expect(r.body.data).toMatchObject({ enabled: false, warnings: [`The Cloudflare token of the tunnel no longer exists. Delete the tunnel coolify-${SERVER1} in Cloudflare.`] });
      expect(await settings(db, "cloudflare_tunnel_id")).toBeNull();
    });
  });

  it("disabling a tunnel configured by hand removes cloudflared over SSH", async () => {
    await fixture.inCase(async (db) => {
      await setSettings(db, "is_cloudflare_tunnel = true");
      const ssh = executor();
      const r = await client(db, {}, { SSH_SESSION: ssh.binding }).call("POST", "cloudflare-tunnel/disable");
      expect(r.body.data).toMatchObject({ enabled: false, warnings: [], unavailable: null });
      expect(ssh.scripts).toEqual(["docker rm -f coolify-cloudflared"]);
    });
  });

  it("Update Cloudflare Tunnel finds the Compose file's directory, then the Workflow pulls and recreates it detached", async () => {
    await fixture.inCase(async (db) => {
      await setSettings(db, "is_cloudflare_tunnel = true");
      const wf = workflowOf();
      const none = executor(() => ({ out: "" }));
      const missing = await client(db, {}, { SSH_SESSION: none.binding, SERVER_INSTALL_WORKFLOW: wf.workflow }).call("POST", "cloudflare-tunnel/update");
      expect([missing.status, missing.body.error?.message]).toEqual([422, "The cloudflared configuration was not found on the server. Configure the tunnel again with the automated setup."]);
      expect(none.scripts).toEqual([CLOUDFLARED_FIND_DIRECTORY]);
      const ssh = executor(() => ({ out: "/tmp/cloudflared" }));
      const r = await client(db, {}, { SSH_SESSION: ssh.binding, SERVER_INSTALL_WORKFLOW: wf.workflow }).call("POST", "cloudflare-tunnel/update");
      expect(r.status).toBe(200);
      expect(wf.created).toHaveLength(1);
      expect(wf.created[0]!.params).toMatchObject({ kind: "cloudflared", serverUuid: SERVER1, mode: "update", directory: "/tmp/cloudflared" });
      expect(r.body.data).toEqual({ activityId: wf.created[0]!.id });
      expect(wf.created[0]!.id).toMatch(new RegExp(`^cloudflared-${SERVER1}-u[0-9a-z]+$`));

      // The job: UpdateCloudflared's commands, no health check, nothing stored.
      const steps = { do: <T>(_name: string, fn: () => Promise<T>) => fn(), sleep: async () => undefined };
      const job = executor(() => ({ out: "Pulling latest Cloudflare Tunnel image." }));
      const deps = { db: () => ({ execute: db.execute.bind(db), transaction: db.transaction.bind(db), dispose: async () => undefined }) as never, executorFetch: () => (path: string, init: RequestInit) => job.fetch(new Request(`https://x${path}`, init)), secret: TEST_KEK };
      const result = await runCloudflaredJob(steps, deps as never, wf.created[0]!.params as never);
      expect(result).toEqual({ ran: true, message: null, output: "Pulling latest Cloudflare Tunnel image.", enabled: true });
      expect(job.scripts).toEqual([cloudflaredUpdateCommands("/tmp/cloudflared").join("\n")]);
    });
  });
});

describe("Sentinel logs", () => {
  it("shows whether Sentinel runs and its status, and reads no logs from a server that is not functional", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      await setServer(db, "sentinel_updated_at = timezone('UTC', now())");
      expect((await c.call("GET", "sentinel/logs")).body.data).toMatchObject({ sentinel: { enabled: true, status: "in_sync" } });
      await setServer(db, "sentinel_updated_at = '2026-01-01 00:00:00'");
      expect((await c.call("GET", "sentinel/logs")).body.data).toMatchObject({ sentinel: { enabled: true, status: "out_of_sync" } });
      await setServer(db, "sentinel_waiting_since = timezone('UTC', now())");
      expect((await c.call("GET", "sentinel/logs")).body.data).toMatchObject({ sentinel: { status: "waiting" } });
      await setSettings(db, "server_role = 'build'");
      expect((await c.call("GET", "sentinel/logs")).body.data).toMatchObject({ sentinel: { enabled: false } });
      expect((await c.call("POST", "sentinel/logs")).body.data).toEqual({ logs: "" });
      await makeFunctional(db);
      expect((await c.call("POST", "sentinel/logs")).body.error?.message).toBe(UNAVAILABLE("Reading the Sentinel logs on the server"));
    });
  });
});

describe("DP-228: the Sentinel's and the proxy's logs over the SSH executor", () => {
  it("GetLogs reads the container's last 100 lines with timestamps from a functional server; nothing from one that is not", async () => {
    await fixture.inCase(async (db) => {
      const batches: string[] = [];
      const ssh = {
        idFromName: (n: string) => n,
        get: () => ({
          fetch: async (req: Request) => {
            const commands = ((await req.json()) as { commands: string[] }).commands;
            batches.push(commands.join("\n"));
            const events = [{ t: "out", line: "2026-12-02T10:00:01.000000000Z pushed" }, { t: "out", line: "2026-12-02T10:00:00.000000000Z started" }, { t: "exit", code: 0 }];
            return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
          },
        }),
      } as unknown as NonNullable<Env["SSH_SESSION"]>;
      const c = client(db, {}, { SSH_SESSION: ssh });
      expect((await c.call("POST", "sentinel/logs")).body.data).toEqual({ logs: "" });
      expect(batches).toEqual([]);
      await makeFunctional(db);
      const sentinel = await c.call("POST", "sentinel/logs");
      expect(sentinel.status).toBe(200);
      // Sorted back by their timestamps, as runLogCommand() sorts them.
      expect(sentinel.body.data).toEqual({ logs: "2026-12-02T10:00:00.000000000Z started\n2026-12-02T10:00:01.000000000Z pushed" });
      expect(batches.some((b) => b.includes("docker logs -n 100 -t coolify-sentinel") && b.includes("head -c"))).toBe(true);
      expect((await c.call("POST", "proxy/logs")).status).toBe(200);
      expect(batches.some((b) => b.includes("docker logs -n 100 -t coolify-proxy"))).toBe(true);
    });
  });

  it("DP-304: reads the logs of a non-root SSH user's server as the raw batch, and answers a failed batch with its error", async () => {
    await fixture.inCase(async (db) => {
      const batches: string[] = [];
      let failure: string | null = null;
      const ssh = {
        idFromName: (n: string) => n,
        get: () => ({
          fetch: async (req: Request) => {
            const commands = ((await req.json()) as { commands: string[] }).commands;
            batches.push(commands.join("\n"));
            const events = failure ? [{ t: "error", code: 255, message: failure }] : [{ t: "out", line: "2026-12-04T09:00:00.000000000Z ERR level=error msg=\"acme: error\"" }, { t: "exit", code: 0 }];
            return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
          },
        }),
      } as unknown as NonNullable<Env["SSH_SESSION"]>;
      const c = client(db, {}, { SSH_SESSION: ssh });
      await makeFunctional(db);
      await setServer(db, "\"user\" = 'deploy'");
      const r = await c.call("POST", "proxy/logs");
      expect(r.body.data).toEqual({ logs: '2026-12-04T09:00:00.000000000Z ERR level=error msg="acme: error"' });
      // GetLogs::executeLogCommand() sends the bounded command as it is: no sudo in front of "(".
      expect(batches.at(-1)).toBe("(timeout -k 5s 30s docker logs -n 100 -t coolify-proxy) 2>&1 | head -c 5242881");
      failure = "dial tcp 203.0.113.11:22: connect: connection refused";
      const failed = await c.call("POST", "proxy/logs");
      expect([failed.status, failed.body.error?.message]).toEqual([422, SERVER_PAGE_MESSAGES.logsFailed(failure)]);
    });
  });
});

describe("Transfer", () => {
  it("shows the transfer's metadata and this instance's URL", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      expect((await c.call("GET", "transfer")).body.data).toMatchObject({ transfer: { isCoolifyHost: false, exportId: null, transferredAway: false, markerConflict: null, migration: null, thisInstanceUrl: "https://console.example" } });
      await setServer(db, `server_metadata = $1::json`, [
        JSON.stringify({ transfer: { export_id: "exp-1", owner_marker_conflict: { instance_url: "https://other.example" } }, migration: { status: "failed", phase: "checks", error: "1 of 4 checks failed", target_url: "https://target.example", log: [{ at: "2026-11-25T10:00:00+00:00", level: "error", message: "FAILED: SSH." }], warnings: ["w"] } }),
      ]);
      expect((await c.call("GET", "transfer")).body.data).toMatchObject({
        transfer: {
          exportId: "exp-1",
          markerConflict: { instanceUrl: "https://other.example" },
          migration: { status: "failed", phase: "checks", error: "1 of 4 checks failed", targetUrl: "https://target.example", log: [{ at: "2026-11-25T10:00:00+00:00", level: "error", message: "FAILED: SSH." }], checklist: [], warnings: ["w"] },
        },
      });
    });
  });

  it("migrateServer(): ServerTransferMigrator's own checks with Coolify's messages, then the checks over SSH need the executor", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db);
      const refused = async (body: unknown) => {
        const r = await c.call("POST", "transfer/migrate", body);
        return [r.status, r.body.error?.message];
      };
      expect(await refused({})).toEqual([422, "A valid target instance URL is required (e.g. https://coolify.example.com)."]);
      expect(await refused({ targetUrl: "http://target.example", targetToken: "t" })).toEqual([422, "The target instance URL must use https, because the transfer sends credentials."]);
      expect((await refused({ targetUrl: "https://private.example", targetToken: "t" }))[1]).toMatch(/points to a local or private address that is not allowed\. Configure allowed internal targets: https:\/\/console\.example\/settings\/advanced#endpoint-section$/);
      expect(await refused({ targetUrl: "https://target.example/", targetToken: "   " })).toEqual([422, "A target instance API token is required (root or write + deploy)."]);
      await setServer(db, `server_metadata = $1::json`, [JSON.stringify({ migration: { status: "running", started_at: new Date().toISOString() } })]);
      expect(await refused({ targetUrl: "https://target.example", targetToken: "t" })).toEqual([422, "A transfer of this server is already running."]);
      await setServer(db, `server_metadata = $1::json`, [JSON.stringify({ migration: { status: "running", started_at: new Date(Date.now() - 3600_000).toISOString() } })]);
      expect(await refused({ targetUrl: "https://target.example", targetToken: "Bearer t" })).toEqual([501, UNAVAILABLE("Running the transfer checks")]);
      // Nothing was written to the transfer's state.
      expect(((await server(db, "server_metadata")) as { migration: { status: string } }).migration.status).toBe("running");
    });
  });
});

describe("Resources", () => {
  it("lists definedResources() with their type, status, project, environment and link, and only the org's own", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db, { write: false });
      const rows = ((await c.call("GET", "resources")).body.data as { resources: Array<Record<string, unknown>> }).resources;
      expect(rows.map((r) => [r.name, r.type])).toEqual(
        expect.arrayContaining([
          ["parity-image", "application"],
          ["parity-git", "application"],
        ]),
      );
      const image = rows.find((r) => r.name === "parity-image")!;
      expect(image).toMatchObject({ project: "Alpha", environment: "production", link: expect.stringMatching(/^\/project\/p1alphaprojectuuid000001\/environment\/e1alphaproduction0000001\/application\/[^/]+$/), status: expect.any(String) });
      const postgres = rows.find((r) => r.uuid === "b1paritypostgres00000001");
      expect(postgres).toMatchObject({ type: "standalone-postgresql", link: expect.stringContaining("/database/b1paritypostgres00000001") });
      // Team 2's resources are never listed for team 1, and team 2 sees only its own.
      expect(rows.find((r) => r.name === "other-image" || r.uuid === "b9otherpostgres000000009")).toBeUndefined();
      const other = ((await c.call("GET", "resources", undefined, { org: ORG2, server: SERVER2 })).body.data as { resources: Array<Record<string, unknown>> }).resources;
      expect(other.map((r) => r.name)).toContain("other-image");
      expect(other.find((r) => r.name === "parity-image")).toBeUndefined();
    });
  });

  it("loadUnmanagedContainers() and DockerImages::load(): nothing from a server that is not functional, else the executor", async () => {
    await fixture.inCase(async (db) => {
      const c = client(db, { write: false });
      expect((await c.call("POST", "resources/unmanaged")).body.data).toEqual({ containers: [] });
      expect((await c.call("POST", "images")).body.data).toEqual({ images: [], usage: null });
      await makeFunctional(db);
      expect((await c.call("POST", "resources/unmanaged")).body.error?.message).toBe(UNAVAILABLE("Listing the containers on the server"));
      // Without the SSH executor bound.
      expect((await c.call("POST", "images")).body.error?.message).toBe(UNAVAILABLE("Reading the Docker images on the server"));
    });
  });
});

describe("DP-302: DockerImages over the SSH executor", () => {
  /** A fake SSH_SESSION: each batch answered by `answer`, the scripts recorded. */
  function withSsh(db: TransactionalSqlExecutor, answer: (script: string) => { out?: string; exit?: number }, allow: { write?: boolean } = {}) {
    const scripts: string[] = [];
    const ssh = {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: async (req: Request) => {
          const script = ((await req.json()) as { commands: string[] }).commands.join("\n");
          scripts.push(script);
          const a = answer(script);
          const events = [...(a.out ?? "").split("\n").filter((l) => l !== "").map((line) => ({ t: "out", line })), { t: "exit", code: a.exit ?? 0 }];
          return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
        },
      }),
    } as unknown as NonNullable<Env["SSH_SESSION"]>;
    return { ...client(db, allow, { SSH_SESSION: ssh }), scripts };
  }
  const IMAGES = [
    JSON.stringify({ Repository: "nginx", Tag: "alpine", ID: "sha256:aaaaaaaaaaaaaaaaaaaa", Size: "52.5MB", CreatedSince: "2 weeks ago", CreatedAt: "2026-11-20 10:00:00 +0000 UTC" }),
    JSON.stringify({ Repository: "<none>", Tag: "<none>", ID: "sha256:bbbbbbbbbbbbbbbbbbbb", Size: "1.2GB", CreatedSince: "3 weeks ago", CreatedAt: "2026-11-13 10:00:00 +0000 UTC" }),
  ].join("\n");
  const answer = (script: string) => {
    if (script.includes("docker image ls")) return { out: IMAGES };
    if (script.includes("docker container inspect")) return { out: "sha256:aaaaaaaaaaaaaaaaaaaa#/web" };
    if (script.includes("docker system df")) return { out: JSON.stringify({ Type: "Images", Size: "1.3GB", Reclaimable: "1.2GB (92%)" }) };
    return {};
  };

  it("lists the images, the containers using them and the disk usage of a functional server", async () => {
    await fixture.inCase(async (db) => {
      const c = withSsh(db, answer, { write: false });
      expect((await c.call("POST", "images")).body.data).toEqual({ images: [], usage: null });
      expect(c.scripts).toEqual([]);
      await makeFunctional(db);
      const r = await c.call("POST", "images");
      expect(r.status).toBe(200);
      expect(r.body.data).toEqual({
        images: [
          expect.objectContaining({ repository: "nginx", tag: "alpine", short_id: "aaaaaaaaaaaa", reference: "nginx:alpine", dangling: false, size: "52.5MB", size_bytes: 52_500_000, created: "2 weeks ago", created_at: Date.UTC(2026, 10, 20, 10) / 1000, containers: ["web"] }),
          expect.objectContaining({ dangling: true, reference: "sha256:bbbbbbbbbbbbbbbbbbbb", size_bytes: 1_200_000_000, containers: [] }),
        ],
        usage: { size: "1.3GB", reclaimable: "1.2GB (92%)" },
      });
      expect(c.scripts.some((s) => s.includes("docker image ls --no-trunc --format '{{json .}}'"))).toBe(true);
    });
  });

  it("answers an error, not an empty list, when reading the images fails", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      const c = withSsh(db, (s) => (s.includes("docker image ls") ? { out: "Cannot connect to the Docker daemon", exit: 1 } : {}), { write: false });
      const r = await c.call("POST", "images");
      expect(r.status).toBe(422);
      expect(r.body.data).toBeUndefined();
      expect(r.body.error?.message).toBe("SSH command failed with exit code: 1");
    });
  });

  it("deletes an image no container uses; refuses one in use, an unknown one, and a member who may not update", async () => {
    await fixture.inCase(async (db) => {
      await makeFunctional(db);
      const c = withSsh(db, answer);
      const used = await c.call("POST", "images/delete", { reference: "nginx:alpine" });
      expect([used.status, used.body.error?.message]).toEqual([422, "This image is used by web. Remove those containers first."]);
      const unknown = await c.call("POST", "images/delete", { reference: "redis:7" });
      expect([unknown.status, unknown.body.error?.message]).toEqual([422, "Unknown image, refresh the page and try again."]);
      expect(c.scripts.some((s) => s.includes("docker image rm"))).toBe(false);
      const ok = await c.call("POST", "images/delete", { reference: "sha256:bbbbbbbbbbbbbbbbbbbb" });
      expect([ok.status, ok.body.data]).toEqual([200, { message: "Deleted sha256:bbbbbbbbbbbbbbbbbbbb." }]);
      expect(c.scripts.some((s) => s.includes("docker image rm 'sha256:bbbbbbbbbbbbbbbbbbbb'"))).toBe(true);
      const reader = withSsh(db, answer, { write: false });
      expect((await reader.call("POST", "images/delete", { reference: "sha256:bbbbbbbbbbbbbbbbbbbb" })).status).toBe(404);
    });
  });
});
