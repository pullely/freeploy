// DP-212: a resource's Metrics page (Project/Shared/Metrics) — metrics.blade.php's branches (a Compose application,
// metrics off, a container that is not running), the container's CPU and memory read from its server's Sentinel over
// SSH with the token in the batch, Sentinel's error as the page's, and the routing through handleApplications and
// handleDatabases with deploy.resource.read.
import type { Env } from "@deploy-core-worker/env";
import { handleApplications } from "@deploy-core-worker/handlers/applications";
import { handleDatabases } from "@deploy-core-worker/handlers/databases";
import { handleResourceMetrics, isResourceMetricsRoute, metricsState, type MetricsResource, type ResourceMetricsRunner } from "@deploy-core-worker/handlers/resource-metrics";
import type { FieldCipher, ServerSettingsStore } from "@deploy-core-worker/servers/settings";
import type { ServerRemoteOf } from "@deploy-core-worker/servers/remote";
import type { DeployServerRow, DeployServerSettingsRow, ServerSettingsPageChanges } from "@saas/db/deploy";

const ORG_UUID = "00000000-0000-0000-0000-00000000000a";
const SERVER = "srvaaaaaaaaaaaaaaaaaaaaa";
const APP = "appaaaaaaaaaaaaaaaaaaaaa";
const actor = { subjectId: "usr_1", subjectType: "user" };

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const fetcher = (fn: (req: Request) => Response | Promise<Response>) => ({ fetch: async (input: RequestInfo | URL, init?: RequestInit) => fn(new Request(input, init)) }) as unknown as Fetcher;

function store(metrics: boolean): ServerSettingsStore & { row: Partial<DeployServerSettingsRow> } {
  const server = { id: "5", uuid: SERVER, name: "prod-1" } as unknown as DeployServerRow;
  const row = { server_id: "5", is_metrics_enabled: metrics, sentinel_token: "enc:server_settings.sentinel_token:fake-sentinel-token-0001" } as unknown as DeployServerSettingsRow;
  return {
    row,
    findServer: async (uuid) => (uuid === SERVER ? server : null),
    settings: async (id) => (id === "5" ? { ...row } : null),
    update: async (_id, changes: ServerSettingsPageChanges) => (Object.assign(row, changes), true),
    usesSwarm: async () => false,
  };
}

const cipher: FieldCipher = {
  encrypt: async (column, p) => `enc:${column}:${p}`,
  decrypt: async (column, s) => s.slice(`enc:${column}:`.length),
};

function setup(o: { resource?: Partial<MetricsResource>; metrics?: boolean; answer?: string | null; read?: boolean; ssh?: boolean } = {}) {
  const asked: string[] = [];
  const batches: string[][] = [];
  const env = {
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(async (req) => {
      const body = (await req.json()) as { action: string };
      asked.push(body.action);
      const allow = o.read ?? true;
      return json({ data: { decision: allow ? "allow" : "deny", allow } });
    }),
  } as unknown as Env;
  const remote: ServerRemoteOf = async () => ({
    run: async (commands) => {
      batches.push(commands);
      if (o.answer === null) throw new Error("ssh failed");
      return o.answer ?? "";
    },
    exec: async () => ({ stdout: [], stderr: [], exitCode: 0, hostKey: null, error: null }),
  });
  const resource: MetricsResource = { kind: "application", uuid: APP, buildPack: "nixpacks", status: "running:healthy", serverUuid: SERVER, ...o.resource };
  const runner: ResourceMetricsRunner = async (_env, _org, fn) =>
    fn({
      frame: async (kind, uuid) => (uuid === resource.uuid ? { [kind]: { uuid, name: "web" }, canUpdate: true } : null),
      resource: async (_kind, uuid) => (uuid === resource.uuid ? resource : null),
      ctx: { store: store(o.metrics ?? true), cipher, remote: o.ssh === false ? null : remote },
    });
  const get = async (path: string, kind: "application" | "database" = "application") => {
    const res = await handleResourceMetrics(env, "req_1", actor, ORG_UUID, kind, path.split("?")[0]!.split("/"), new Request(`https://x/${path}`), runner);
    return { status: res.status, body: (await res.json()) as { data?: Record<string, any>; error?: { code: string } } };
  };
  return { get, asked, batches };
}

describe("a resource's Metrics page (Project/Shared/Metrics)", () => {
  it("routes …/{uuid}/metrics only", () => {
    expect(isResourceMetricsRoute([APP, "metrics"])).toBe(true);
    expect(isResourceMetricsRoute([APP, "metrics", "more"])).toBe(false);
    expect(isResourceMetricsRoute([APP])).toBe(false);
  });

  it("metrics.blade.php's branches: a Compose application, metrics off, a container that is not running", () => {
    const r: MetricsResource = { kind: "application", uuid: APP, buildPack: "dockercompose", status: "running", serverUuid: SERVER };
    expect(metricsState(r, true)).toBe("compose");
    expect(metricsState({ ...r, kind: "database" }, true)).toBe("ready");
    expect(metricsState({ ...r, buildPack: "nixpacks" }, false)).toBe("disabled");
    expect(metricsState({ ...r, buildPack: "nixpacks", status: "exited" }, true)).toBe("not_running");
  });

  it("reads the container's CPU and memory (MB) from Sentinel over SSH, the token in the batch", async () => {
    const rows = JSON.stringify([
      { time: 1000, percent: 12.5, used: 104857600 },
      { time: 2000, percent: 20, used: 209715200 },
    ]);
    const t = setup({ answer: `${rows}\x1e${rows}` });
    const page = await t.get(`${APP}/metrics?interval=60`);
    expect(page.status).toBe(200);
    expect(page.body.data).toMatchObject({
      application: { uuid: APP },
      metrics: { state: "ready", serverUuid: SERVER, isMetricsEnabled: true, interval: 60, error: null, series: { cpu: [[1000, 12.5], [2000, 20]], memory: [[1000, 100], [2000, 200]] } },
    });
    expect(t.batches).toHaveLength(1);
    expect(t.batches[0]![0]).toContain(`http://localhost:8888/api/container/${APP}/cpu/history?from=`);
    expect(t.batches[0]![0]).toContain("Authorization: Bearer fake-sentinel-token-0001\nCOOLIFY_SENTINEL_AUTH");
    // view to read the page; update only for canUpdate.
    expect(t.asked).toEqual(["deploy.resource.read", "deploy.resource.write"]);
  });

  it("does not ask Sentinel for a Compose application, with metrics off or a stopped container", async () => {
    for (const [o, state] of [
      [{ resource: { buildPack: "dockercompose" } }, "compose"],
      [{ metrics: false }, "disabled"],
      [{ resource: { status: "exited:unhealthy" } }, "not_running"],
      [{ resource: { serverUuid: null } }, "disabled"],
    ] as const) {
      const t = setup(o);
      const page = await t.get(`${APP}/metrics`);
      expect(page.body.data?.metrics).toMatchObject({ state, series: null, interval: 5 });
      expect(t.batches).toEqual([]);
    }
  });

  it("Sentinel's error, no answer, and no SSH executor are the page's error", async () => {
    expect((await setup({ answer: '{"error":"Unauthorized"}\x1e[]' }).get(`${APP}/metrics`)).body.data?.metrics.error).toBe("Unauthorized, please check your metrics token or restart Sentinel to set a new token.");
    expect((await setup({ answer: null }).get(`${APP}/metrics`)).body.data?.metrics.error).toBe("Sentinel did not answer. It may still be starting; try again in a minute.");
    expect((await setup({ ssh: false }).get(`${APP}/metrics`)).body.data?.metrics.error).toBe("Reading the metrics from Sentinel needs the SSH executor, which is not available yet.");
  });

  it("another org's resource and a denied read answer 404; only GET", async () => {
    expect((await setup().get("appbbbbbbbbbbbbbbbbbbbbb/metrics")).status).toBe(404);
    expect((await setup({ read: false }).get(`${APP}/metrics`)).status).toBe(404);
    const t = setup();
    const res = await handleResourceMetrics({} as Env, "req_1", actor, ORG_UUID, "application", [APP, "metrics"], new Request("https://x/", { method: "POST" }));
    expect(res.status).toBe(405);
    expect(t.asked).toEqual([]);
  });

  it("handleApplications and handleDatabases dispatch …/metrics to it", async () => {
    // Without a database the runner fails inside the transaction: the page's 503, not the application router's 404.
    const env = { POLICY_WORKER: fetcher(() => json({ data: { decision: "allow", allow: true } })), MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })) } as unknown as Env;
    for (const handle of [handleApplications, handleDatabases]) {
      const res = await handle(env, "req_1", actor, ORG_UUID, [APP, "metrics"], new Request("https://x/", { method: "PUT" }));
      expect(res.status).toBe(405);
    }
  });
});
