// freeploy-mcp-server MC2 (mc2-servers): list_servers, get_server, get_server_domains, get_server_resources,
// list_destinations, get_destination and get_server_metrics against a real Postgres with the deploy schema — the cases of
// coollabsio/coolify@91b7e3e:tests/Feature/Mcp/{McpReadToolsTest,McpEndpointTest,McpServerToolsTest}.php for these
// tools, through deploy-core's POST /v1/internal/mcp/{org}/tools/{tool} and BuildsResponse::respond() as api-edge
// applies it. Sentinel's answers come from a stub of the server's SSH remote, as Coolify's test stubs its client.
import type { PGlite } from "@electric-sql/pglite";
import { asPlatformAdmin, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { respond, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { handleMcpTool, NATIVE_TOOLS } from "@deploy-core-worker/mcp/native";
import { domainHostWithoutPort, filterValidateInt } from "@deploy-core-worker/mcp/tools/servers";
import { serverSettingsContextOf } from "@deploy-core-worker/handlers/server-settings";
import type { Env } from "@deploy-core-worker/env";
import { deployDatabase, executor } from "./pglite-deploy.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const ORG_A = "org_0000000000004000800000000000000a";
const NOW = new Date("2026-06-01T12:00:00Z");
const STANDALONE = "App\\Models\\StandaloneDocker";
const SWARM = "App\\Models\\SwarmDocker";

let db: PGlite;
let ex: TransactionalSqlExecutor;
const admin = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => asPlatformAdmin(ex, async (tx) => (await tx.execute<T>(sql, params)).rows);
const one = async (sql: string, params: unknown[] = []) => String((await admin<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id);

let n = 0;
const uuid = (prefix: string) => `${prefix}${String(++n).padStart(24 - prefix.length, "0")}`;

async function server(org: string, name: string, settings: { reachable?: boolean; usable?: boolean; metrics?: boolean; timeout?: number } = {}) {
  const u = uuid("srv");
  const id = await one(
    `INSERT INTO deploy.servers (uuid, name, ip, private_key_id, proxy, org_id) VALUES ($1, $2, '10.0.0.1', 7, $3, $4)`,
    [u, name, JSON.stringify({ type: "traefik", last_saved_proxy_configuration: "services:\n  traefik:\n    environment:\n      CF_DNS_API_TOKEN: plaintext-cloudflare-token\n" }), org],
  );
  await admin(
    "INSERT INTO deploy.server_settings (server_id, is_reachable, is_usable, is_metrics_enabled, connection_timeout, sentinel_token, org_id) VALUES ($1, $2, $3, $4, $5, 'stored-token', $6)",
    [id, settings.reachable ?? true, settings.usable ?? true, settings.metrics ?? false, settings.timeout ?? 10, org],
  );
  return { id, uuid: u, name };
}
async function destination(org: string, serverId: string, table: "standalone_dockers" | "swarm_dockers" = "standalone_dockers", name = "coolify", id?: string) {
  const u = uuid("dst");
  const cols = id ? "(id, uuid, name, network, server_id, org_id) VALUES ($5, $1, $2, $2, $3, $4)" : "(uuid, name, network, server_id, org_id) VALUES ($1, $2, $2, $3, $4)";
  return { id: await one(`INSERT INTO deploy.${table} ${cols}`, id ? [u, name, serverId, org, id] : [u, name, serverId, org]), uuid: u };
}
async function project(org: string) {
  const p = await one("INSERT INTO deploy.projects (uuid, name, org_id) VALUES ($1, 'Project', $2)", [uuid("prj"), org]);
  return one("INSERT INTO deploy.environments (uuid, name, project_id, org_id) VALUES ($1, 'production', $2, $3)", [uuid("env"), p, org]);
}
async function application(org: string, envId: string, destId: string, name: string, fqdn: string | null, type = STANDALONE) {
  const u = uuid("app");
  const id = await one(
    "INSERT INTO deploy.applications (uuid, name, git_repository, git_branch, build_pack, environment_id, destination_id, destination_type, fqdn, status, org_id, created_at, updated_at) VALUES ($1, $2, 'r', 'main', 'nixpacks', $3, $4, $5, $6, 'running:healthy', $7, '2026-05-01 10:00:00', '2026-05-02 11:30:00')",
    [u, name, envId, destId, type, fqdn, org],
  );
  return { id, uuid: u, name };
}

interface Fixture {
  server: Awaited<ReturnType<typeof server>>;
  destination: Awaited<ReturnType<typeof destination>>;
  environment: string;
  application: Awaited<ReturnType<typeof application>>;
}
let f: Fixture;

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
}, 120_000);
afterAll(async () => db?.close());
beforeEach(async () => {
  await ex.execute(
    "TRUNCATE deploy.projects, deploy.environments, deploy.applications, deploy.services, deploy.service_applications, deploy.standalone_postgresqls, deploy.servers, deploy.server_settings, deploy.standalone_dockers, deploy.swarm_dockers, deploy.additional_destinations",
  );
  const s = await server(A, "localhost");
  const d = await destination(A, s.id);
  const e = await project(A);
  f = { server: s, destination: d, environment: e, application: await application(A, e, d.id, "app", "https://app.example.com") };
});

const env = { ENVIRONMENT: "test" } as Env;
const runner = <T>(_env: Env, orgId: string, fn: (tx: never) => Promise<T>) => withOrg(ex, orgId, fn as never);

/** The commands each call asked a server's SSH remote to run, and the batch answer it gave. */
let sshCalls: string[][] = [];
let sentinelOutput: string | null = null;
const serverSettings = (tx: SqlExecutor, orgId: string, e: Env) => ({
  ...serverSettingsContextOf(tx, orgId, e),
  cipher: { encrypt: async (_c: string, v: string) => v, decrypt: async (_c: string, v: string) => v },
  remote: async () => ({
    run: async (commands: string[]) => {
      sshCalls.push(commands);
      return sentinelOutput;
    },
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  }),
  sentinel: { secret: undefined, consoleUrl: undefined, canRestart: false },
});

async function run(tool: string, args: Record<string, unknown> = {}, org = A): Promise<NativeToolResult> {
  const req = new Request(`https://deploy-core.internal/v1/internal/mcp/${ORG_A}/tools/${tool}`, { method: "POST", body: JSON.stringify({ args, can_read_sensitive: true, abilities: ["read", "read:sensitive"] }) });
  const res = await handleMcpTool(req, env, org, ORG_A, tool, runner as never, { now: () => NOW, serverSettings: serverSettings as never });
  expect(res.status).toBe(200);
  return (await res.json()) as NativeToolResult;
}
async function body(tool: string, args: Record<string, unknown> = {}, org = A): Promise<Record<string, any>> {
  const r = await run(tool, args, org);
  if (!r.ok) throw new Error(`${tool}: ${r.error}`);
  return JSON.parse(respond(r.data, r.actions ?? [], r.pagination ?? null).text) as Record<string, any>;
}
const isError = async (tool: string, args: Record<string, unknown>) => {
  const r = await run(tool, args);
  return r.ok ? null : r.error;
};

describe("list_servers and get_server (McpReadToolsTest, McpEndpointTest)", () => {
  it("registers the seven tools", () => {
    expect(Object.keys(NATIVE_TOOLS)).toEqual(expect.arrayContaining(["list_servers", "get_server", "get_server_domains", "get_server_resources", "list_destinations", "get_destination", "get_server_metrics"]));
  });

  it("list_servers reachable filter works", async () => {
    const down = await server(A, "down", { reachable: false });
    await server(B, "theirs");
    const all = await body("list_servers");
    expect(all.data).toEqual([
      { uuid: down.uuid, name: "down", ip: "10.0.0.1", is_reachable: false, is_usable: true },
      { uuid: f.server.uuid, name: "localhost", ip: "10.0.0.1", is_reachable: true, is_usable: true },
    ]);
    expect(all._pagination).toEqual({ page: 1, per_page: 50, total: 2, total_pages: 1 });
    const up = await body("list_servers", { reachable: true });
    expect(up.data.map((s: { uuid: string }) => s.uuid)).toEqual([f.server.uuid]);
    const none = await body("list_servers", { reachable: "false", per_page: 1 });
    expect(none.data.map((s: { uuid: string }) => s.uuid)).toEqual([down.uuid]);
    expect(await isError("list_servers", { reachable: 1 })).toBe("reachable must be true or false.");
    expect(await isError("list_servers", { reachable: "yes" })).toBe("reachable must be true or false.");
  });

  it("list_servers carries the reachable filter into the next page", async () => {
    await server(A, "z-second", { reachable: true });
    const page = await body("list_servers", { reachable: true, per_page: 1 });
    expect(page._pagination.next).toEqual({ tool: "list_servers", args: { reachable: "true", page: 2, per_page: 1 } });
  });

  it("get_server scrubs sensitive nested data and exposes connection_timeout", async () => {
    await admin("UPDATE deploy.server_settings SET connection_timeout = 42 WHERE server_id = $1", [f.server.id]);
    const b = await body("get_server", { uuid: f.server.uuid });
    const raw = JSON.stringify(b);
    for (const s of ["sentinel_token", "last_saved_proxy_configuration", "CF_DNS_API_TOKEN", "plaintext-cloudflare-token", '"team_id"', '"private_key_id"']) expect(raw).not.toContain(s);
    expect(b.data.connection_timeout).toBe(42);
    expect(b.data.uuid).toBe(f.server.uuid);
    expect(b.data).toMatchObject({ name: "localhost", is_reachable: true, is_usable: true, is_coolify_host: false, proxy: { type: "traefik" } });
    expect(b.data.settings).toMatchObject({ connection_timeout: 42, is_reachable: true });
    expect(Object.keys(b.data).slice(-3)).toEqual(["is_reachable", "is_usable", "connection_timeout"]);
    expect(b._actions.map((a: { tool: string }) => a.tool)).toEqual(["get_server", "get_server_domains", "get_server_resources", "list_destinations"]);
  });

  it("get_server is team scoped and validates uuid", async () => {
    const theirs = await server(B, "theirs");
    expect(await run("get_server", { uuid: theirs.uuid })).toEqual({ ok: false, error: `Server [${theirs.uuid}] not found.`, context: { resource_uuid: theirs.uuid } });
    expect(await isError("get_server", {})).toBe("uuid argument is required.");
    expect(await isError("get_server", { uuid: "" })).toBe("uuid argument is required.");
  });
});

describe("get_server_domains and get_server_resources (McpReadToolsTest)", () => {
  it("get_server_domains and get_server_resources are team scoped", async () => {
    const domains = await body("get_server_domains", { uuid: f.server.uuid });
    expect(domains.data).toEqual({ server_uuid: f.server.uuid, domains: [{ resource_type: "application", resource_uuid: f.application.uuid, resource_name: "app", domains: ["app.example.com"] }] });
    const resources = await body("get_server_resources", { uuid: f.server.uuid });
    expect(resources.data.server_uuid).toBe(f.server.uuid);
    expect(resources.data.resources).toEqual([
      { uuid: f.application.uuid, name: "app", type: "application", status: "running:healthy", created_at: "2026-05-01T10:00:00.000000Z", updated_at: "2026-05-02T11:30:00.000000Z" },
    ]);
    const theirs = await server(B, "theirs");
    expect(await isError("get_server_domains", { uuid: theirs.uuid })).toBe(`Server [${theirs.uuid}] not found.`);
    expect(await isError("get_server_resources", { uuid: theirs.uuid })).toBe(`Server [${theirs.uuid}] not found.`);
  });

  it("get_server_domains returns IPv6 hosts with brackets and without the port", async () => {
    await admin("UPDATE deploy.applications SET fqdn = $1 WHERE id = $2", ["http://[2a01:4f8::1]:8080,https://app.example.com:8443/api,http://192.0.2.10:3000", f.application.id]);
    expect((await body("get_server_domains", { uuid: f.server.uuid })).data.domains[0].domains).toEqual(["[2a01:4f8::1]", "app.example.com", "192.0.2.10"]);
    expect(domainHostWithoutPort("example.com")).toBe("example.com");
  });

  it("get_server_domains filters polymorphic destinations by type and id", async () => {
    const other = await server(A, "other");
    const otherStandalone = await destination(A, other.id);
    // A swarm destination on this server with the other server's standalone destination's id.
    const swarm = await destination(A, f.server.id, "swarm_dockers", "swarm-network", otherStandalone.id);
    const swarmApp = await application(A, f.environment, swarm.id, "swarm-app", "https://swarm.example.com", SWARM);
    const otherApp = await application(A, f.environment, otherStandalone.id, "other-server-app", "https://other-server.example.com");
    const uuids = (await body("get_server_domains", { uuid: f.server.uuid })).data.domains.map((d: { resource_uuid: string }) => d.resource_uuid);
    expect(uuids).toEqual([f.application.uuid, swarmApp.uuid]);
    expect(uuids).not.toContain(otherApp.uuid);
  });

  it("an application without domains is left out", async () => {
    await admin("UPDATE deploy.applications SET fqdn = NULL WHERE id = $1", [f.application.id]);
    expect((await body("get_server_domains", { uuid: f.server.uuid })).data.domains).toEqual([]);
  });
});

describe("list_destinations and get_destination (McpReadToolsTest)", () => {
  it("list_destinations and get_destination are team scoped", async () => {
    const theirs = await server(B, "theirs");
    const theirDest = await destination(B, theirs.id);
    const list = await body("list_destinations");
    expect(list.data).toEqual([{ uuid: f.destination.uuid, name: "coolify", network: "coolify", type: "standalone", server_uuid: f.server.uuid }]);
    const get = await body("get_destination", { uuid: f.destination.uuid });
    expect(get.data).toMatchObject({ uuid: f.destination.uuid, type: "standalone", server_uuid: f.server.uuid });
    expect(Object.keys(get.data)).toEqual(["uuid", "name", "network", "type", "server_uuid", "created_at", "updated_at"]);
    expect(await run("get_destination", { uuid: theirDest.uuid })).toEqual({ ok: false, error: `Destination [${theirDest.uuid}] not found.`, context: { resource_uuid: theirDest.uuid } });
  });

  it("list_destinations lists standalone then swarm, filters by server and pages", async () => {
    const other = await server(A, "other");
    const otherDest = await destination(A, other.id, "standalone_dockers", "net-b");
    const swarm = await destination(A, f.server.id, "swarm_dockers", "swarm-net");
    expect((await body("list_destinations")).data.map((d: { uuid: string; type: string }) => [d.uuid, d.type])).toEqual([
      [f.destination.uuid, "standalone"],
      [otherDest.uuid, "standalone"],
      [swarm.uuid, "swarm"],
    ]);
    const mine = await body("list_destinations", { server_uuid: f.server.uuid, per_page: 1 });
    expect(mine.data.map((d: { uuid: string }) => d.uuid)).toEqual([f.destination.uuid]);
    expect(mine._pagination).toMatchObject({ total: 2, next: { tool: "list_destinations", args: { server_uuid: f.server.uuid, page: 2, per_page: 1 } } });
    expect((await body("get_destination", { uuid: swarm.uuid })).data.type).toBe("swarm");
    expect(await isError("list_destinations", { server_uuid: "" })).toBe("server_uuid must be a non-empty string.");
    expect(await isError("list_destinations", { server_uuid: "nope" })).toBe("Server [nope] not found.");
  });
});

/** Sentinel's batch: summary, running containers, then the cpu, memory, disk, load and network histories. */
function sentinelBatch(): string {
  const ms = (minutesAgo: number) => NOW.getTime() - minutesAgo * 60_000;
  const history = (field: string, cpuValue: number) => JSON.stringify([{ time: ms(180), [field]: 1.0 }, { time: ms(10), [field]: cpuValue }]);
  return [
    JSON.stringify({ cpu: { percent: 42.5 }, memory: { used: 1024, total: 4096 }, disk: [{ mount: "/", used: 10, total: 100, usedPercent: 10.0 }], load: { load1: 0.5 }, network: { rxBytesPerSec: 5.0, txBytesPerSec: 1.0 } }),
    JSON.stringify([]),
    history("percent", 42.5),
    history("used", 1024),
    JSON.stringify({ error: "Disk endpoint unavailable." }),
    history("load1", 1024),
    JSON.stringify([{ time: ms(5), rxBytesPerSec: 5.0, txBytesPerSec: 1.0 }]),
  ].join("\x1e");
}

describe("get_server_metrics (McpServerToolsTest)", () => {
  beforeEach(() => {
    sshCalls = [];
    sentinelOutput = sentinelBatch();
  });

  it("get_server_metrics returns recent metrics for a server of the token team", async () => {
    await admin("UPDATE deploy.server_settings SET is_metrics_enabled = true WHERE server_id = $1", [f.server.id]);
    const r = await run("get_server_metrics", { server_uuid: f.server.uuid, minutes: 60 });
    expect(r.ok).toBe(true);
    const b = JSON.parse(respond((r as { data: unknown }).data, [], null).text);
    expect(b.data.online).toBe(true);
    expect(b.data.current).toEqual({
      cpu_percent: 42.5,
      memory_used_bytes: 1024,
      memory_total_bytes: 4096,
      disk_used_bytes: 10,
      disk_total_bytes: 100,
      disk_used_percent: 10,
      load1: 0.5,
      network_rx_bytes_per_sec: 5,
      network_tx_bytes_per_sec: 1,
    });
    expect(b.data.series.cpu_percent).toHaveLength(1);
    expect(b.data.series.cpu_percent[0][1]).toBe(42.5);
    expect(b.data.series.disk_used_percent).toEqual([]);
    expect(b.data.series.network_rx_bytes_per_sec).toHaveLength(1);
    expect(b.data).toMatchObject({ server_uuid: f.server.uuid, server_name: "localhost", minutes: 60, bucket_seconds: 300, series_format: "[timestamp_ms, value] pairs, averaged per bucket" });
    expect(JSON.stringify(b)).not.toContain("sentinel_token");
    expect(r).toMatchObject({ context: { resource_uuid: f.server.uuid, minutes: 60 } });
    expect(sshCalls).toHaveLength(1);
    expect(sshCalls[0]![0]).toContain("docker exec -i coolify-sentinel");
  });

  it("an unreachable Sentinel is offline with empty series", async () => {
    await admin("UPDATE deploy.server_settings SET is_metrics_enabled = true WHERE server_id = $1", [f.server.id]);
    sentinelOutput = null;
    const b = await body("get_server_metrics", { server_uuid: f.server.uuid });
    expect(b.data).toMatchObject({ online: false, current: null, minutes: 60, series: { cpu_percent: [], network_tx_bytes_per_sec: [] } });
  });

  it("get_server_metrics caps minutes and rejects invalid values", async () => {
    await admin("UPDATE deploy.server_settings SET is_metrics_enabled = true WHERE server_id = $1", [f.server.id]);
    const capped = await body("get_server_metrics", { server_uuid: f.server.uuid, minutes: 999999 });
    expect(capped.data.minutes).toBe(43200);
    expect(capped.data.bucket_seconds).toBe(7200);
    expect(await isError("get_server_metrics", { server_uuid: f.server.uuid, minutes: 0 })).toBe("minutes must be a positive integer.");
    expect(await isError("get_server_metrics", { server_uuid: f.server.uuid, minutes: "abc" })).toBe("minutes must be a positive integer.");
    expect(await isError("get_server_metrics", { server_uuid: f.server.uuid, minutes: null })).toBe("minutes must be a positive integer.");
    expect(await isError("get_server_metrics", {})).toBe("server_uuid argument is required.");
    expect([filterValidateInt(" 12 "), filterValidateInt("012"), filterValidateInt(5.5), filterValidateInt(true), filterValidateInt("+7")]).toEqual([12, false, false, 1, 7]);
  });

  it("get_server_metrics does not read metrics of a server of another team", async () => {
    const theirs = await server(B, "theirs", { metrics: true });
    const r = await run("get_server_metrics", { server_uuid: theirs.uuid });
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain("not found");
    expect(sshCalls).toEqual([]);
  });

  it("get_server_metrics explains when metrics are disabled", async () => {
    expect(await isError("get_server_metrics", { server_uuid: f.server.uuid })).toContain("Metrics are not enabled");
    expect(sshCalls).toEqual([]);
  });
});
