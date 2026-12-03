// DP-178: Sentinel — StartSentinel's and StopSentinel's batches and the metrics reads held to Coolify's own PHP
// (fixtures/sentinel/goldens.json, emitted by emit.php), the token, the push URL, the CheckAndStartSentinelJob decision,
// and the push endpoint (POST /api/v1/sentinel/push): its token authentication and its processing of the containers.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  edgeOriginOf,
  generateSentinelToken,
  hashEquals,
  openSentinelToken,
  sentinelNeedsStart,
  sentinelPushUrl,
  startSentinelCommands,
  STOP_SENTINEL_COMMAND,
  tokenNamesServer,
  type SentinelStartInput,
} from "@deploy-core-worker/servers/sentinel";
import { CANVAS_USAGE_MINUTES, CANVAS_USAGE_TYPES, canvasUsage, chartSeries, metricRows, metricsCommand, RESOURCE_METRIC_TYPES, resourceSeries, SERVER_METRIC_TYPES } from "@deploy-core-worker/servers/sentinel-metrics";
import { pushedContainers, pushExtras, sentinelOutdated, sentinelPush, storageCheckAction, type SentinelPushDeps, type SentinelPushOrgStore } from "@deploy-core-worker/servers/sentinel-push";
import { handleSentinelPush, sqlSentinelPushDeps } from "@deploy-core-worker/handlers/sentinel-push";
import { dispatchSentinel, runSentinelJob, sentinelInstanceId } from "@deploy-core-worker/servers/sentinel-job";
import { sudoCommands } from "@deploy-core-worker/executor";
import type { StatusUpdate } from "@deploy-core-worker/servers/status-check";
import type { Env } from "@deploy-core-worker/env";
import type { MonitoredResourceRow, SentinelServerRow } from "@saas/db/deploy";

const here = dirname(fileURLToPath(import.meta.url));

interface Golden {
  now: string;
  token: string;
  pushUrl: string;
  version: string;
  start: Record<string, { server: { uuid: string; user: string }; settings: Record<string, unknown>; proxy: string | null; batches: string[] }>;
  stop: string[];
  metrics: Record<string, unknown> & Record<"m5" | "m1440" | "m2880", { mins: number; count: number; stepMs: number; startMs: number; prefetchBatches: string[]; singleBatches: string[]; single: unknown; result: Record<string, unknown> }> & { unauthorized: string; error: string };
  resourceMetrics: Record<"r5" | "r1440", { mins: number; count: number; stepMs: number; startMs: number; batches: string[]; cpu: unknown; memory: unknown }>;
  usage: Record<"ok" | "error" | "none", { startMs: number; batches: string[]; usage: unknown }>;
}
const GOLDENS = JSON.parse(readFileSync(resolve(here, "../fixtures/sentinel/goldens.json"), "utf8")) as Golden;
const SECRET = "test-deploy-encryption-key-0000000000";

/** ServerSetting's column defaults with a case's settings. */
function input(settings: Record<string, unknown>, proxy: string | null): SentinelStartInput {
  return {
    token: GOLDENS.token,
    pushUrl: GOLDENS.pushUrl,
    proxyType: proxy,
    isBuildServer: false,
    isSwarm: false,
    isLocalhost: false,
    version: GOLDENS.version,
    settings: {
      is_metrics_enabled: false,
      is_sentinel_debug_enabled: false,
      sentinel_metrics_refresh_rate_seconds: 10,
      sentinel_metrics_history_days: 7,
      sentinel_push_interval_seconds: 60,
      is_traffic_analytics_enabled: false,
      traffic_topn: 50,
      traffic_sample_threshold: 0,
      traffic_retention_1h_days: 30,
      traffic_retention_1d_days: 395,
      is_geoip_enabled: true,
      geoip_refresh_days: 30,
      geoip_maxmind_license_key: null,
      traffic_ip_mode: "full",
      ...(settings as Partial<SentinelStartInput["settings"]>),
    },
  };
}

describe("StartSentinel and StopSentinel (goldens)", () => {
  for (const [id, c] of Object.entries(GOLDENS.start)) {
    it(`${id}: the batch Coolify runs`, () => {
      const commands = startSentinelCommands(input(c.settings, c.proxy));
      expect(c.batches).toHaveLength(1);
      // DP-162: a non-root SSH user's batch with sudo, as the session sends it.
      expect(sudoCommands({ user: c.server.user }, commands).join("\n")).toBe(c.batches[0]);
    });
  }

  it("StopSentinel", () => {
    expect(GOLDENS.stop).toEqual([STOP_SENTINEL_COMMAND]);
  });

  it("a setting with a line break is refused (envFileContent)", () => {
    expect(() => startSentinelCommands({ ...input({}, "TRAEFIK"), pushUrl: "https://x\nEVIL=1" })).toThrow("The Sentinel setting PUSH_ENDPOINT must not contain a line break.");
  });
});

/** The rows emit.php made up. */
function rows(count: number, stepMs: number, startMs: number, mounts = false): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < count; i++) {
    const row = { time: startMs + i * stepMs, percent: ((i * 37) % 1000) / 10, usedPercent: ((i * 13) % 100) + 0.25, used: 1048576 * (100 + (i % 50)), load1: (i % 7) / 4, rxBytesPerSec: i * 3, txBytesPerSec: i * 5 };
    if (mounts) for (const mount of ["/", "/boot"]) out.push({ ...row, mount });
    else out.push(row);
  }
  return out;
}

describe("the metrics (HasMetrics goldens)", () => {
  const now = new Date(`${GOLDENS.now.replace(" ", "T")}Z`);
  for (const id of ["m5", "m1440", "m2880"] as const) {
    const g = GOLDENS.metrics[id];
    it(`${id}: the batch, and the series made of Sentinel's answers`, () => {
      expect([metricsCommand(SERVER_METRIC_TYPES, GOLDENS.token, now, g.mins)]).toEqual(g.prefetchBatches);
      expect([metricsCommand(["cpu"], GOLDENS.token, now, g.mins)]).toEqual(g.singleBatches);
      const answers = SERVER_METRIC_TYPES.map((t) => JSON.stringify(rows(g.count, g.stepMs, g.startMs, t === "disk"))).join("\x1e");
      const series = chartSeries(answers, g.mins)!;
      expect(series.cpu).toEqual(g.result.cpu);
      expect(series.memory).toEqual(g.result.memory);
      expect(series.disk).toEqual(g.result.disk);
      expect(series.load).toEqual(g.result.load);
      expect(series.network).toEqual(g.result.network);
      expect(series.cpu).toEqual(g.single);
    });
  }

  // DP-212: a resource's metrics (Project/Shared/Metrics::loadData()) and the canvas's usage (ServerCanvas::usage()).
  for (const id of ["r5", "r1440"] as const) {
    const g = GOLDENS.resourceMetrics[id];
    it(`${id}: a container's batch, its CPU and its memory in megabytes`, () => {
      expect([metricsCommand(RESOURCE_METRIC_TYPES, GOLDENS.token, now, g.mins, "app0000000000000000000001")]).toEqual(g.batches);
      const answers = RESOURCE_METRIC_TYPES.map(() => JSON.stringify(rows(g.count, g.stepMs, g.startMs, false))).join("\x1e");
      expect(resourceSeries(answers, g.mins)).toEqual({ cpu: g.cpu, memory: g.memory });
    });
  }
  it("the canvas's usage: the latest of each, null for what Sentinel did not give", () => {
    const g = GOLDENS.usage;
    expect([metricsCommand(CANVAS_USAGE_TYPES, GOLDENS.token, now, CANVAS_USAGE_MINUTES)]).toEqual(g.ok.batches);
    const answer = (error: boolean) => CANVAS_USAGE_TYPES.map((t) => (error && t === "memory" ? '{"error":"database is locked"}' : JSON.stringify(rows(6, 10_000, g.ok.startMs, t === "disk")))).join("\x1e");
    expect(canvasUsage(answer(false))).toEqual(g.ok.usage);
    expect(canvasUsage(answer(true))).toEqual(g.error.usage);
    expect(canvasUsage("")).toEqual(g.none.usage);
    expect(canvasUsage(null)).toEqual(g.none.usage);
  });

  it("Sentinel's errors", () => {
    expect(() => metricRows('{"error":"Unauthorized"}')).toThrow(GOLDENS.metrics.unauthorized);
    expect(() => metricRows('{"error":"database is locked"}')).toThrow(GOLDENS.metrics.error);
    expect(chartSeries("[]\x1e[]", 5)).toBeNull();
    expect(chartSeries(null, 5)).toBeNull();
  });
});

describe("the token and the push URL", () => {
  it("names its server, and opens only with the key it was sealed with", async () => {
    const token = await generateSentinelToken(SECRET, "srv-1");
    expect(token).toMatch(/^[a-zA-Z0-9._\-+=/]+$/);
    expect(await openSentinelToken(SECRET, token)).toEqual({ server_uuid: "srv-1" });
    expect(await openSentinelToken("another-key", token)).toBeNull();
    expect(await openSentinelToken(SECRET, "fake-token-0001")).toBeNull();
    expect(await tokenNamesServer(SECRET, token, "srv-1")).toBe(true);
    expect(await tokenNamesServer(SECRET, token, "srv-2")).toBe(false);
    expect(await generateSentinelToken(SECRET, "srv-1")).not.toBe(token);
    expect(hashEquals(token, token)).toBe(true);
    expect(hashEquals(token, `${token}x`)).toBe(false);
  });

  it("is the API's origin of the console's (edgeBase()), unless the server has its own", () => {
    expect(edgeOriginOf("https://stage.freeploy.io")).toBe("https://api-stage.freeploy.io");
    expect(edgeOriginOf("https://app.freeploy.io/")).toBe("https://api.freeploy.io");
    expect(edgeOriginOf("https://freeploy-deploy-web-stage.nexo.workers.dev")).toBe("https://freeploy-api-edge-stage.nexo.workers.dev");
    expect(edgeOriginOf(undefined)).toBeNull();
    expect(edgeOriginOf("http://localhost:3000")).toBeNull();
    expect(sentinelPushUrl("https://sentinel.example.com", "https://app.freeploy.io")).toBe("https://sentinel.example.com");
    expect(sentinelPushUrl(null, "https://app.freeploy.io")).toBe("https://api.freeploy.io");
  });
});

describe("CheckAndStartSentinelJob's decision", () => {
  const now = Date.parse("2026-12-01T10:00:00Z");
  const fresh = { sentinel_waiting_since: null, sentinel_updated_at: "2026-12-01 09:59:00", sentinel_push_interval_seconds: 60 };
  it("starts a missing, stopped or unhealthy Sentinel; restarts a stalled one at most hourly", () => {
    expect(sentinelNeedsStart(null, fresh, now)).toBe("missing");
    expect(sentinelNeedsStart({ Status: "exited" }, fresh, now)).toBe("missing");
    expect(sentinelNeedsStart({ Status: "running", Health: { Status: "unhealthy" } }, fresh, now)).toBe("unhealthy");
    expect(sentinelNeedsStart({ Status: "running", Health: { Status: "healthy" } }, fresh, now)).toBeNull();
    expect(sentinelNeedsStart({ Status: "running" }, { ...fresh, sentinel_updated_at: "2026-12-01 09:40:00" }, now)).toBe("stalled");
    expect(sentinelNeedsStart({ Status: "running" }, { ...fresh, sentinel_waiting_since: "2026-12-01 09:40:00" }, now)).toBeNull();
    expect(sentinelNeedsStart({ Status: "running" }, { ...fresh, sentinel_waiting_since: "2026-12-01 08:50:00" }, now)).toBe("stalled");
  });
});

describe("the sentinel Workflow instance", () => {
  it("one per server, action and minute; nothing without the Workflow", async () => {
    const at = new Date("2026-12-01T10:00:30Z");
    const created: unknown[] = [];
    const params = { kind: "sentinel" as const, orgId: "org", serverId: "5", action: "restart" as const };
    expect(await dispatchSentinel({ create: async (o) => void created.push(o) }, "srv-1", params, at)).toBe(true);
    expect(created).toEqual([{ id: sentinelInstanceId("srv-1", "restart", at), params }]);
    expect(await dispatchSentinel(undefined, "srv-1", params, at)).toBe(false);
    expect(await dispatchSentinel({ create: async () => Promise.reject(new Error("exists")) }, "srv-1", params, at)).toBe(false);
  });

  it("a missing server is no start, and the step answers no secret", async () => {
    const result = await runSentinelJob(
      { do: async (_n, fn) => fn() },
      { db: () => ({ execute: async () => ({ rows: [] }), transaction: async (fn: (tx: unknown) => unknown) => fn({ execute: async () => ({ rows: [] }) }), dispose: async () => undefined }) as never, executorFetch: () => async () => new Response("{}"), secret: SECRET, consoleUrl: "https://app.freeploy.io" },
      { kind: "sentinel", orgId: "00000000-0000-0000-0000-00000000000a", serverId: "5", action: "start" },
    );
    expect(result).toEqual({ action: "start", ran: false, reason: "Server not found." });
  });
});

// ── the push endpoint ───────────────────────────────────────────────────────

const ORG = "00000000-0000-0000-0000-00000000000a";
const SERVER_UUID = "srvaaaaaaaaaaaaaaaaaaaaa";

function serverRow(over: Partial<SentinelServerRow> = {}): SentinelServerRow {
  return {
    id: "5", uuid: SERVER_UUID, name: "prod-1", ip: "203.0.113.10", user: "root", proxy: { type: "TRAEFIK" }, server_metadata: null,
    sentinel_updated_at: null, sentinel_waiting_since: "2026-12-01 09:59:00", is_reachable: true, is_usable: true, force_disabled: false, is_build_server: false,
    server_role: "both", is_swarm_manager: false, is_swarm_worker: false, is_sentinel_enabled: true, is_metrics_enabled: false, is_sentinel_debug_enabled: false,
    sentinel_token: "sealed", sentinel_custom_url: null, sentinel_metrics_refresh_rate_seconds: 10, sentinel_metrics_history_days: 7, sentinel_push_interval_seconds: 60,
    is_traffic_analytics_enabled: false, traffic_topn: 50, traffic_sample_threshold: 0, traffic_retention_1h_days: 30, traffic_retention_1d_days: 395, is_geoip_enabled: true,
    geoip_refresh_days: 30, geoip_maxmind_license_key: null, traffic_ip_mode: "full",
    server_disk_usage_notification_threshold: 80, server_disk_usage_notification_interval_hours: 24, is_logdrain_newrelic_enabled: false, is_logdrain_axiom_enabled: false,
    is_logdrain_custom_enabled: false,
    ...over,
  };
}

function application(over: Partial<MonitoredResourceRow> = {}): MonitoredResourceRow {
  return {
    kind: "application", table: "applications", morph_class: "App\\Models\\Application", id: "10", uuid: "appaaaaaaaaaaaaaaaaaaaa", name: "web", status: "exited", fqdn: null,
    restart_count: 0, max_restart_count: 10, restart_limit_reached: false, last_restart_at: null, docker_compose_raw: null, git_branch: "main", service_id: null, service_uuid: null,
    environment_uuid: null, environment_name: null, project_uuid: null, project_name: null, deploying: false, additional_servers: false,
    ...over,
  };
}

function pushWorld(token: string, over: { server?: SentinelServerRow | null; stored?: string | null; resources?: MonitoredResourceRow[] } = {}) {
  const pushes: Array<{ id: string; live: number }> = [];
  const updates: StatusUpdate[] = [];
  const confirmed: unknown[] = [];
  const store: SentinelPushOrgStore = {
    server: async (id) => (id === "5" ? (over.server === undefined ? serverRow() : over.server) : null),
    decryptToken: async () => (over.stored === undefined ? token : over.stored),
    recordPush: async (id, live) => (pushes.push({ id, live }), { wasLive: false }),
    resources: async () => over.resources ?? [],
    update: async (u) => void updates.push(u),
  };
  const deps: SentinelPushDeps = {
    secret: SECRET,
    findServerOrg: async (uuid) => (uuid === SERVER_UUID ? { org_id: ORG, id: "5" } : null),
    inOrg: async (orgId, fn) => {
      expect(orgId).toBe(ORG);
      return fn(store);
    },
    confirmStopped: async (orgId, server, stopped) => void confirmed.push({ orgId, server, stopped }),
    now: () => new Date("2026-12-01T10:00:00Z"),
  };
  return { deps, pushes, updates, confirmed };
}

const container = (over: Record<string, unknown> = {}) => ({ name: "web-1", state: "running", health_status: "healthy", restart_count: 0, labels: { "coolify.managed": "true", "coolify.applicationId": "10", "coolify.applicationUuid": "appaaaaaaaaaaaaaaaaaaaa", "com.docker.compose.service": "appaaaaaaaaaaaaaaaaaaaa" }, ...over });

describe("POST /api/v1/sentinel/push (SentinelController::push)", () => {
  let token: string;
  beforeAll(async () => {
    token = await generateSentinelToken(SECRET, SERVER_UUID);
  });

  it("refuses a push without a token, with another instance's token, or for a server that is gone", async () => {
    const w = pushWorld("");
    expect(await sentinelPush(w.deps, null, {})).toEqual({ status: 401, body: { message: "Unauthorized" } });
    expect(await sentinelPush(w.deps, "Bearer fake-token-0001", {})).toEqual({ status: 401, body: { message: "Invalid token" }, headers: { "Retry-After": "3600" } });
    const other = await generateSentinelToken("another-instance", SERVER_UUID);
    expect((await sentinelPush(w.deps, `Bearer ${other}`, {})).status).toBe(401);
    const gone = await generateSentinelToken(SECRET, "srvbbbbbbbbbbbbbbbbbbbbb");
    expect(await sentinelPush(w.deps, `Bearer ${gone}`, {})).toEqual({ status: 410, body: { message: "Server not found" }, headers: { "Retry-After": "86400" } });
    expect(w.pushes).toEqual([]);
  });

  it("refuses a server that is not functional, and a token that is not the stored one", async () => {
    const off = pushWorld(token, { server: serverRow({ is_reachable: false }) });
    expect(await sentinelPush(off.deps, `Bearer ${token}`, { containers: [] })).toEqual({ status: 401, body: { message: "Server is not functional" }, headers: { "Retry-After": "300" } });
    // A token regenerated meanwhile: the one Sentinel still sends names the server but is not the stored one.
    const regenerated = pushWorld(token, { stored: await generateSentinelToken(SECRET, SERVER_UUID) });
    expect(await sentinelPush(regenerated.deps, `Bearer ${token}`, { containers: [] })).toEqual({ status: 401, body: { message: "Unauthorized" } });
    const undecryptable = pushWorld(token, { stored: null });
    expect((await sentinelPush(undecryptable.deps, `Bearer ${token}`, { containers: [] })).status).toBe(401);
    expect([...off.pushes, ...regenerated.pushes, ...undecryptable.pushes]).toEqual([]);
  });

  it("validates the payload (containers present, an array)", async () => {
    const w = pushWorld(token);
    expect(await sentinelPush(w.deps, `Bearer ${token}`, {})).toEqual({ status: 422, body: { message: "Validation failed.", errors: { containers: ["The containers field must be present."] } } });
    expect(await sentinelPush(w.deps, `Bearer ${token}`, { containers: "x" })).toEqual({ status: 422, body: { message: "Validation failed.", errors: { containers: ["The containers field must be an array."] } } });
    expect(w.pushes).toEqual([]);
  });

  it("records the heartbeat and writes the statuses Sentinel's containers give", async () => {
    const w = pushWorld(token, { resources: [application()] });
    expect(await sentinelPush(w.deps, `Bearer ${token}`, { containers: [container(), { name: "unmanaged", state: "running", labels: {} }], filesystem_usage_root: { used_percentage: 12 } })).toEqual({ status: 200, body: { message: "ok" } });
    expect(w.pushes).toEqual([{ id: "5", live: 180 }]);
    expect(w.updates.map((u) => [u.resource.id, u.changes])).toEqual([["10", { container_present: true, status: "running:healthy" }]]);
    expect(w.confirmed).toEqual([]);
  });

  it("an application that was up and has no container: exited, and the confirmation queued", async () => {
    const w = pushWorld(token, { resources: [application({ status: "running:healthy" })] });
    await sentinelPush(w.deps, `Bearer ${token}`, { containers: [{ name: "coolify-proxy", state: "running", labels: { "coolify.managed": "true", "coolify.proxy": "true" } }] });
    expect(w.updates.map((u) => [u.resource.id, u.changes.status])).toEqual([["10", "exited"]]);
    expect(w.confirmed).toEqual([{ orgId: ORG, server: { id: "5", uuid: SERVER_UUID }, stopped: [{ kind: "application", id: "10" }] }]);
  });

  it("a partial snapshot marks nothing exited; an empty partial one changes nothing", async () => {
    const w = pushWorld(token, { resources: [application({ status: "running:healthy" })] });
    await sentinelPush(w.deps, `Bearer ${token}`, { containers: [], snapshot: { complete: false } });
    await sentinelPush(w.deps, `Bearer ${token}`, { containers: [container({ name: "other", labels: { "coolify.managed": "true" } })], snapshot: { complete: false } });
    expect(w.updates).toEqual([]);
    expect(w.pushes).toHaveLength(2);
  });

  it("Sentinel's containers as the status check reads them (state, health, coolify.managed)", () => {
    expect(pushedContainers([container({ state: "exited", health_status: null, restart_count: 3 }), "junk", { labels: { "coolify.managed": "" } }])).toEqual([
      { name: "web-1", state: { Status: "exited", Health: null }, labels: container().labels, restartCount: 3 },
      { name: "", state: { Status: "exited", Health: null }, labels: { "coolify.managed": "" }, restartCount: 0 },
    ]);
  });

  it("DP-228: updateSentinelIfOutdated() — an older x.y.z version in the header asks for the restart; anything else does not", async () => {
    expect([sentinelOutdated("1.1.4", "1.1.5"), sentinelOutdated("1.0.99", "1.1.5"), sentinelOutdated("0.9.0", "1.1.5")]).toEqual([true, true, true]);
    expect([sentinelOutdated("1.1.5", "1.1.5"), sentinelOutdated("1.2.0", "1.1.5"), sentinelOutdated("1.10.0", "1.9.0")]).toEqual([false, false, false]);
    expect([sentinelOutdated(null), sentinelOutdated("v1.0.0"), sentinelOutdated("1.0"), sentinelOutdated("1.0.0-rc1")]).toEqual([false, false, false, false]);
    const w = pushWorld(token, { resources: [] });
    const asked: unknown[] = [];
    const deps: SentinelPushDeps = { ...w.deps, updateOutdated: async (orgId, server) => void asked.push({ orgId, server }) };
    expect(await sentinelPush(deps, `Bearer ${token}`, { containers: [] }, "0.0.1")).toEqual({ status: 200, body: { message: "ok" } });
    expect(asked).toEqual([{ orgId: ORG, server: { id: "5", uuid: SERVER_UUID } }]);
    await sentinelPush(deps, `Bearer ${token}`, { containers: [] }, "99.0.0");
    await sentinelPush(deps, `Bearer ${token}`, { containers: [] });
    expect(asked).toHaveLength(1);
    // A refused push asks for nothing; a failing dispatch does not fail the push.
    await sentinelPush(deps, "Bearer nope", { containers: [] }, "0.0.1");
    expect(asked).toHaveLength(1);
    const failing: SentinelPushDeps = { ...w.deps, updateOutdated: async () => Promise.reject(new Error("workflow down")) };
    expect((await sentinelPush(failing, `Bearer ${token}`, { containers: [] }, "0.0.1")).status).toBe(200);
  });

  it("DP-228: the route hands the X-Sentinel-Version header over; the Workflow instance of the hour is the once-an-hour claim", async () => {
    const created: Array<{ id: string; params: unknown }> = [];
    const env = {
      ENVIRONMENT: "test",
      SSH_SESSION: {},
      SERVER_INSTALL_WORKFLOW: {
        create: async (o: { id: string; params: unknown }) => {
          if (created.some((c) => c.id === o.id)) throw new Error("instance exists");
          created.push(o);
        },
      },
    } as unknown as Env;
    const sql = sqlSentinelPushDeps({ ...env, PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive } as Env);
    await sql.updateOutdated!(ORG, { id: "5", uuid: SERVER_UUID });
    await sql.updateOutdated!(ORG, { id: "5", uuid: SERVER_UUID });
    expect(created).toHaveLength(1);
    expect(created[0]!.id).toMatch(new RegExp(`^sentinel-update-${SERVER_UUID}-[0-9a-z]+$`));
    expect(created[0]!.params).toEqual({ kind: "sentinel", orgId: ORG, serverId: "5", action: "restart" });
    expect(sqlSentinelPushDeps({ ENVIRONMENT: "test", PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive } as Env).updateOutdated).toBeUndefined();
    // The header reaches sentinelPush().
    const w = pushWorld(token, { resources: [] });
    const asked: unknown[] = [];
    const deps: SentinelPushDeps = { ...w.deps, updateOutdated: async (orgId, server) => void asked.push({ orgId, server }) };
    const res = await handleSentinelPush(new Request("https://x/v1/internal/sentinel/push", { method: "POST", headers: { authorization: `Bearer ${token}`, "x-sentinel-version": "0.0.1" }, body: JSON.stringify({ containers: [] }) }), env, deps);
    expect([res.status, asked.length]).toEqual([200, 1]);
  });

  it("the internal route: POST only, the JSON body, Coolify's answers", async () => {
    const w = pushWorld(token, { resources: [application()] });
    const env: Env = { ENVIRONMENT: "test" };
    const get = await handleSentinelPush(new Request("https://x/v1/internal/sentinel/push"), env, w.deps);
    expect(get.status).toBe(404);
    const ok = await handleSentinelPush(new Request("https://x/v1/internal/sentinel/push", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ containers: [container()] }) }), env, w.deps);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ message: "ok" });
    const invalid = await handleSentinelPush(new Request("https://x/v1/internal/sentinel/push", { method: "POST", headers: { authorization: "Bearer nope" }, body: "{" }), env, w.deps);
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get("retry-after")).toBe("3600");
    expect((await handleSentinelPush(new Request("https://x/v1/internal/sentinel/push", { method: "POST" }), env)).status).toBe(503);
  });
});

// ── DP-233: the push's extras ───────────────────────────────────────────────

describe("the push's storage check, proxy, log drain and TCP proxies (DP-233)", () => {
  let token: string;
  beforeAll(async () => {
    token = await generateSentinelToken(SECRET, SERVER_UUID);
  });
  const proxyContainer = (state = "running") => ({ name: "coolify-proxy", state, labels: { "coolify.managed": "true", "coolify.proxy": "true" } });
  const database = (over: Partial<MonitoredResourceRow> = {}) =>
    application({ kind: "database", table: "standalone_postgresqls", morph_class: "App\\Models\\StandalonePostgresql", id: "20", uuid: "dbaaaaaaaaaaaaaaaaaaaaaa", name: "pg", status: "running:healthy", is_public: true, ...over });
  const dbContainer = (state = "running", labels: Record<string, string> = {}) => ({
    name: "dbaaaaaaaaaaaaaaaaaaaaaa",
    state,
    health_status: "healthy",
    labels: { "coolify.managed": "true", "coolify.type": "database", "com.docker.compose.service": "dbaaaaaaaaaaaaaaaaaaaaaa", ...labels },
  });
  const tcpProxy = (version = "2", state = "running") => ({ name: "dbaaaaaaaaaaaaaaaaaaaaaa-proxy", state, labels: { "coolify.databaseProxyConfigVersion": version } });

  /** A push whose extras' deps are recorded, with the storage-check entries in memory. */
  function extrasWorld(over: { server?: SentinelServerRow; resources?: MonitoredResourceRow[]; proxyQueued?: boolean } = {}) {
    const w = pushWorld(token, { resources: over.resources ?? [] });
    const asked: string[] = [];
    const cache = { last: null as string | null, high: false };
    w.deps.inOrg = async (_org, fn) =>
      fn({
        server: async () => over.server ?? serverRow(),
        decryptToken: async () => token,
        recordPush: async () => ({ wasLive: true }),
        resources: async () => over.resources ?? [],
        update: async () => undefined,
        storageCheck: {
          last: async () => cache.last,
          put: async (_id, p) => {
            cache.last = p;
            cache.high = true;
            asked.push(`put ${p}`);
          },
          forget: async () => {
            cache.last = null;
            asked.push("forget");
          },
          pullHigh: async () => {
            const was = cache.high;
            cache.high = false;
            return was;
          },
          releaseThrottle: async () => void asked.push("release HighDiskUsage"),
        },
        setProxyRunning: async () => void asked.push("proxy status running"),
      });
    w.deps.storageCheckJob = async (_org, _server, p) => void asked.push(`ServerStorageCheckJob ${p}`);
    w.deps.startProxy = async () => void asked.push("CheckProxy+StartProxy");
    w.deps.startLogDrain = async (_org, _server, refresh) => void asked.push(`StartLogDrain${refresh ? " (refresh)" : ""}`);
    w.deps.databaseProxy = async (_org, a) => (asked.push(`${a.job} ${a.uuid}${a.refresh ? " (refresh)" : ""}`), over.proxyQueued ?? true);
    w.deps.containerRestarted = async (_org, name) => void asked.push(`ContainerRestarted ${name}`);
    return { ...w, asked };
  }
  const push = (w: ReturnType<typeof extrasWorld>, body: Record<string, unknown>) => sentinelPush(w.deps, `Bearer ${token}`, body);
  const runningProxy = { proxy: { type: "TRAEFIK", status: "running" } };

  it("storageCheckAction(): at or above the threshold once per percentage, below it the recovery", () => {
    expect(storageCheckAction(85, 80, null)).toEqual({ kind: "check", percentage: 85, key: "85" });
    expect(storageCheckAction(85, 80, "85")).toBeNull();
    expect(storageCheckAction(80, 80, null)).toEqual({ kind: "check", percentage: 80, key: "80" });
    expect(storageCheckAction(85.5, 80, "85")).toEqual({ kind: "check", percentage: 85.5, key: "85.5" });
    expect(storageCheckAction(79, 80, "85")).toEqual({ kind: "below", percentage: 79 });
    expect(storageCheckAction(null, 80, null)).toBeNull();
    expect(storageCheckAction("x", 80, null)).toBeNull();
  });

  it("runs ServerStorageCheckJob once per high percentage, and releases the throttle once the usage recovers by 5 points", async () => {
    const w = extrasWorld({ server: serverRow(runningProxy) });
    const body = (used: number) => ({ containers: [proxyContainer()], filesystem_usage_root: { used_percentage: used } });
    for (const used of [90, 90, 91, 77, 74, 74]) await push(w, body(used));
    expect(w.asked).toEqual(["put 90", "ServerStorageCheckJob 90", "put 91", "ServerStorageCheckJob 91", "forget", "forget", "release HighDiskUsage", "forget"]);
  });

  it("starts the proxy when its container is not running, and stores its status when it runs; nothing for a build server or no proxy", async () => {
    const missing = extrasWorld();
    await push(missing, { containers: [proxyContainer("exited")] });
    expect(missing.asked).toEqual(["CheckProxy+StartProxy"]);
    const stale = extrasWorld({ server: serverRow({ proxy: { type: "TRAEFIK", status: "exited" } }) });
    await push(stale, { containers: [proxyContainer()] });
    expect(stale.asked).toEqual(["proxy status running"]);
    const running = extrasWorld({ server: serverRow(runningProxy) });
    await push(running, { containers: [proxyContainer()] });
    expect(running.asked).toEqual([]);
    for (const server of [serverRow({ proxy: { type: "NONE" } }), serverRow({ server_role: "build" })]) {
      const none = extrasWorld({ server });
      await push(none, { containers: [] });
      expect(none.asked).toEqual([]);
    }
    // A partial snapshot changes nothing of it.
    const partial = extrasWorld({ resources: [database()] });
    await push(partial, { containers: [dbContainer()], snapshot: { complete: false } });
    expect(partial.asked).toEqual([]);
  });

  it("starts the log drain when coolify-log-drain is missing, refreshes an outdated one, and leaves it without a Fluent Bit drain", async () => {
    const drain = (version: string) => ({ name: "coolify-log-drain", state: "running", labels: { "coolify.managed": "true", "coolify.logDrainConfigVersion": version } });
    const cases: Array<[unknown[], string[]]> = [
      [[proxyContainer()], ["StartLogDrain"]],
      [[proxyContainer(), drain("3")], ["StartLogDrain (refresh)"]],
      [[proxyContainer(), drain("4")], []],
    ];
    for (const [containers, asked] of cases) {
      const w = extrasWorld({ server: serverRow({ ...runningProxy, is_logdrain_axiom_enabled: true }) });
      await push(w, { containers });
      expect(w.asked).toEqual(asked);
    }
    const off = extrasWorld({ server: serverRow(runningProxy) });
    await push(off, { containers: [proxyContainer()] });
    expect(off.asked).toEqual([]);
  });

  it("a public database's missing TCP proxy is started (ContainerRestarted), an outdated one refreshed, a private one's removed", async () => {
    const cases: Array<[Partial<MonitoredResourceRow>, unknown[], string[]]> = [
      [{}, [dbContainer()], ["proxy-start dbaaaaaaaaaaaaaaaaaaaaaa", "ContainerRestarted TCP Proxy for pg"]],
      [{}, [dbContainer(), tcpProxy("1")], ["proxy-start dbaaaaaaaaaaaaaaaaaaaaaa (refresh)"]],
      [{}, [dbContainer(), tcpProxy("2")], []],
      // A proxy container that is not running is not found.
      [{}, [dbContainer(), tcpProxy("2", "exited")], ["proxy-start dbaaaaaaaaaaaaaaaaaaaaaa", "ContainerRestarted TCP Proxy for pg"]],
      [{ is_public: false }, [dbContainer(), tcpProxy("2")], ["proxy-stop dbaaaaaaaaaaaaaaaaaaaaaa"]],
      [{ is_public: false }, [dbContainer()], []],
      // A database that is not running gets no proxy.
      [{}, [dbContainer("exited")], []],
    ];
    for (const [db, containers, asked] of cases) {
      const w = extrasWorld({ server: serverRow(runningProxy), resources: [database(db)] });
      await push(w, { containers: [proxyContainer(), ...containers] });
      expect(w.asked).toEqual(asked);
    }
    // A start that was not queued sends no notification.
    const notQueued = extrasWorld({ server: serverRow(runningProxy), resources: [database()], proxyQueued: false });
    await push(notQueued, { containers: [proxyContainer(), dbContainer()] });
    expect(notQueued.asked).toEqual(["proxy-start dbaaaaaaaaaaaaaaaaaaaaaa"]);
  });

  it("pushExtras() leaves out service and application containers", () => {
    const extras = pushExtras(serverRow(runningProxy), [proxyContainer(), dbContainer("running", { "coolify.serviceId": "3" }), dbContainer("running", { "coolify.applicationId": "3" })], [database()]);
    expect(extras).toEqual({ startProxy: false, proxyRunning: false, logDrain: null, databaseProxies: [] });
  });

  it("a failing extra does not fail the push", async () => {
    const w = extrasWorld({ resources: [database()] });
    w.deps.startProxy = async () => Promise.reject(new Error("workflow down"));
    w.deps.databaseProxy = async () => Promise.reject(new Error("workflow down"));
    w.deps.storageCheckJob = async () => Promise.reject(new Error("notifications down"));
    expect(await push(w, { containers: [dbContainer()], filesystem_usage_root: { used_percentage: 95 } })).toEqual({ status: 200, body: { message: "ok" } });
  });
});
