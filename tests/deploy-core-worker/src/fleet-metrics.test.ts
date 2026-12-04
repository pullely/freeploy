// DP-330: the global Metrics page's fleet endpoint. The KPIs and bucket sums below are what Coolify's own
// FleetMetricsAggregator (coollabsio/coolify@91b7e3e, with PressureLevel) printed for these rows under php 8.3; the
// batch and its answers follow SentinelMetricsClient (pageUrls, startBatch, guard, summary, containersCurrent,
// seriesRows, rangeFrom, bucketMs).
import type { Env } from "@deploy-core-worker/env";
import { fleetMetricsRoute, FLEET_CONCURRENCY, type ServerSettingsRunner } from "@deploy-core-worker/handlers/server-settings";
import { bucketMs, fleetCommand, fleetKpis, fleetRange, fleetServerRead, fleetUrls, mapBounded, rangeFrom, seriesRows, sumSeriesByBucket, type FleetServerRow } from "@deploy-core-worker/servers/fleet-metrics";
import type { ServerSettingsContext } from "@deploy-core-worker/servers/settings";

const NOW = new Date("2026-12-04T10:15:42Z");
const row = (uuid: string, name: string, over: Partial<FleetServerRow>): FleetServerRow => ({
  uuid, name, online: true, reporting: true, cpu: null, memUsed: null, memTotal: null, diskUsed: null, diskTotal: null, diskPercent: null, load1: null, netRx: null, netTx: null, containers: null, ...over,
});
const none = { online: true, reporting: false };

describe("FleetMetricsAggregator (DP-330)", () => {
  it("fleetKpis(): Coolify's totals, averages and health over online, reporting and offline servers", () => {
    const rows = [
      row("a", "web", { cpu: 75.5, memUsed: 3e9, memTotal: 4e9, diskUsed: 5e10, diskTotal: 1e11, diskPercent: 50, load1: 1.25, netRx: 1000, netTx: 500, containers: 4 }),
      row("b", "db", { cpu: 12.25, memUsed: 1e9, memTotal: 8e9, diskUsed: 8.5e10, diskTotal: 1e11, diskPercent: 85, load1: 0.5, netRx: 200, netTx: 100, containers: 2 }),
      row("c", "idle", { cpu: 3, memUsed: 5e8, memTotal: 2e9, diskUsed: 1e10, diskTotal: 4e10, diskPercent: 25, load1: 0.05, netRx: 0, netTx: 0, containers: 1 }),
      row("d", "quiet", none),
      row("e", "down", { online: false, reporting: false }),
    ];
    expect(fleetKpis(rows)).toEqual({
      serversOnline: 4, serversReporting: 3, serversTotal: 5, needsAttention: 2, cpuAvg: 30.3, cpuApproximate: true, cpuBusiest: { name: "web", percent: 75.5 },
      memUsed: 4500000000, memTotal: 14000000000, memPercent: 32.1, diskUsed: 145000000000, diskTotal: 240000000000, diskPercent: 60.4,
      netRx: 1200, netTx: 600, loadBusiest: 1.25, loadAvg: 0.6, containers: 7,
    });
    expect(fleetKpis([])).toEqual({
      serversOnline: 0, serversReporting: 0, serversTotal: 0, needsAttention: 0, cpuAvg: 0, cpuApproximate: false, cpuBusiest: null,
      memUsed: 0, memTotal: 0, memPercent: 0, diskUsed: 0, diskTotal: 0, diskPercent: 0, netRx: 0, netTx: 0, loadBusiest: 0, loadAvg: 0, containers: 0,
    });
  });

  it("sumSeriesByBucket(): per bucket across servers, summed or averaged", () => {
    const series: Array<Array<[number, number]>> = [[[1000, 10], [2000, 20]], [[1000, 30.5], [3000, 1]]];
    expect(sumSeriesByBucket(series, "sum")).toEqual([[1000, 40.5], [2000, 20], [3000, 1]]);
    expect(sumSeriesByBucket(series, "avg")).toEqual([[1000, 20.25], [2000, 20], [3000, 1]]);
  });
});

describe("SentinelMetricsClient's fleet batch (DP-330)", () => {
  it("asks the summary, the containers and five histories for the range, the token on stdin", () => {
    expect(fleetRange("7d")).toBe("7d");
    expect(fleetRange("1h")).toBe("24h");
    expect([bucketMs("24h"), bucketMs("7d"), bucketMs("30d")]).toEqual([300_000, 1_800_000, 7_200_000]);
    expect(rangeFrom("24h", NOW)).toBe("2026-12-03T10:15:00Z");
    expect(fleetUrls("7d", NOW)).toEqual([
      "http://localhost:8888/api/summary",
      "http://localhost:8888/api/containers/current",
      ...["cpu", "memory", "disk", "load", "network"].map((m) => `http://localhost:8888/api/${m}/history?from=2026-11-27T10:15:00Z&bucket_ms=1800000`),
    ]);
    const command = fleetCommand("tok.en", "24h", NOW);
    expect(command.startsWith("docker exec -i coolify-sentinel sh -s <<'COOLIFY_SENTINEL_SCRIPT'\ncurl -s --connect-timeout 3 --max-time 10 -H @- \"http://localhost:8888/api/summary\" <<'COOLIFY_SENTINEL_AUTH'\nAuthorization: Bearer tok.en\nCOOLIFY_SENTINEL_AUTH\nprintf '\\036'\n")).toBe(true);
    expect(command.endsWith("\ntrue\nCOOLIFY_SENTINEL_SCRIPT")).toBe(true);
    expect(command.split("printf '\\036'")).toHaveLength(7);
    expect(command).not.toMatch(/curl[^\n]*tok\.en/);
  });

  it("reads a server's answers: the summary's root disk, the running containers, the series bucketed", () => {
    const summary = JSON.stringify({ cpu: { percent: 41.5 }, memory: { used: 2e9, total: 4e9 }, disk: [{ mount: "/boot", used: 1, total: 2, usedPercent: 50 }, { mount: "/", used: 3e10, total: 6e10, usedPercent: 50.5 }], load: { load1: 0.75 }, network: { rxBytesPerSec: 10, txBytesPerSec: 5 } });
    const containers = JSON.stringify([{ id: "x", status: { state: "running" } }, { id: "y", status: { state: "exited" } }, { id: "z", status: { state: "running" } }]);
    const cpu = JSON.stringify([{ time: 1_000, percent: 10 }, { time: 200_000, percent: 20 }, { time: 300_000, percent: 33 }]);
    const disk = JSON.stringify([{ time: 1_000, mount: "/", usedPercent: 50 }, { time: 1_000, mount: "/boot", usedPercent: 99 }]);
    const net = JSON.stringify([{ time: 1_000, rxBytesPerSec: 7, txBytesPerSec: 3 }]);
    const output = [summary, containers, cpu, JSON.stringify([{ time: 1_000, used: 2e9 }]), disk, JSON.stringify({ error: "nope" }), net].join("\x1e");
    const read = fleetServerRead({ uuid: "a", name: "web", functional: true }, output, "24h");
    expect(read.row).toEqual({ uuid: "a", name: "web", online: true, reporting: true, cpu: 41.5, memUsed: 2e9, memTotal: 4e9, diskUsed: 3e10, diskTotal: 6e10, diskPercent: 50.5, load1: 0.75, netRx: 10, netTx: 5, containers: 2 });
    expect(read.series).toEqual({ cpu: [[0, 15], [300_000, 33]], memory: [[0, 2e9]], disk: [[0, 50]], load: [], networkRx: [[0, 7]], networkTx: [[0, 3]] });
    expect(seriesRows("not json", "percent", "24h")).toEqual([]);
  });

  it("a server without a summary has no values; its CPU and memory history still count; an unreachable one is offline", () => {
    const cpu = JSON.stringify([{ time: 1_000, percent: 10 }]);
    const output = ["", "", cpu, "[]", "[]", "[]", "[]"].join("\x1e");
    const quiet = fleetServerRead({ uuid: "q", name: "quiet", functional: true }, output, "24h");
    expect(quiet.row).toMatchObject({ online: true, reporting: false, cpu: null, containers: null });
    expect(quiet.series.cpu).toEqual([[0, 10]]);
    expect(fleetServerRead({ uuid: "d", name: "down", functional: false }, null, "24h").row).toMatchObject({ online: false, reporting: false });
    // Answers that do not split into seven are no answer.
    expect(fleetServerRead({ uuid: "q", name: "quiet", functional: true }, "garbage", "24h").series.cpu).toEqual([]);
  });
});

describe("GET …/servers/fleet-metrics (DP-330)", () => {
  const env = {} as Env;
  function runnerOf(servers: Array<{ uuid: string; name: string; enabled: boolean; functional?: boolean }>) {
    let inFlight = 0;
    let most = 0;
    const commands: string[] = [];
    const runner: ServerSettingsRunner = async (_env, _org, fn) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      try {
        const ctx = {
          store: {
            metricsServers: async () => servers.filter((s) => s.enabled).map(({ uuid, name }) => ({ uuid, name })),
            findServer: async (uuid: string) => {
              const s = servers.find((x) => x.uuid === uuid);
              return s ? { id: uuid, uuid, name: s.name, ip: "203.0.113.10", is_reachable: s.functional ?? true, is_usable: true, force_disabled: false } : null;
            },
            settings: async (id: string) => ({ is_metrics_enabled: servers.find((s) => s.uuid === id)?.enabled ?? false, sentinel_token: "stored" }),
            update: async () => true,
          },
          cipher: { decrypt: async () => "tok.en", encrypt: async (_c: string, v: string) => v },
          remote: async () => ({
            run: async (cmd: string[]) => {
              commands.push(cmd[0]!);
              await new Promise((r) => setTimeout(r, 5));
              return [JSON.stringify({ cpu: { percent: 20 }, memory: { used: 1, total: 4 } }), "[]", "[]", "[]", "[]", "[]", "[]"].join("\x1e");
            },
          }),
        } as unknown as ServerSettingsContext;
        return await fn(ctx);
      } finally {
        inFlight -= 1;
      }
    };
    return { runner, commands, most: () => most };
  }

  it("reads every metrics-enabled server, at most FLEET_CONCURRENCY at a time, and answers the fleet's totals", async () => {
    const servers = Array.from({ length: 10 }, (_, i) => ({ uuid: `s${i}`, name: `server-${i}`, enabled: i !== 3, functional: i !== 5 }));
    const r = runnerOf(servers);
    const res = await fleetMetricsRoute(env, "org", "req", new URLSearchParams("range=7d"), r.runner, NOW);
    const body = (await res.json()) as { data: { servers: unknown[]; range: string; serverUuid: string; kpis: Record<string, unknown>; serverRows: Array<{ uuid: string; online: boolean }> } };
    expect(res.status).toBe(200);
    expect(body.data.servers).toHaveLength(9);
    expect(body.data.range).toBe("7d");
    expect(body.data.serverUuid).toBe("");
    expect(body.data.kpis).toMatchObject({ serversTotal: 9, serversOnline: 8, serversReporting: 8, cpuAvg: 20, memPercent: 25 });
    expect(body.data.serverRows.find((s) => s.uuid === "s5")).toMatchObject({ online: false });
    // The unreachable server is not asked; each batch names the 7-day range.
    expect(r.commands).toHaveLength(8);
    expect(r.commands.every((c) => c.includes("bucket_ms=1800000"))).toBe(true);
    // The listing's transaction, then at most four servers at a time.
    expect(r.most()).toBeLessThanOrEqual(FLEET_CONCURRENCY);
  });

  it("scopes the page to one server, and an unknown one is all servers", async () => {
    const servers = [{ uuid: "a", name: "web", enabled: true }, { uuid: "b", name: "db", enabled: true }];
    const one = await (await fleetMetricsRoute(env, "org", "req", new URLSearchParams("server=b"), runnerOf(servers).runner, NOW)).json() as { data: { serverUuid: string; serverRows: Array<{ uuid: string }> } };
    expect(one.data.serverUuid).toBe("b");
    expect(one.data.serverRows.map((s) => s.uuid)).toEqual(["b"]);
    const all = await (await fleetMetricsRoute(env, "org", "req", new URLSearchParams("server=zzz"), runnerOf(servers).runner, NOW)).json() as { data: { serverUuid: string; serverRows: unknown[] } };
    expect(all.data.serverUuid).toBe("");
    expect(all.data.serverRows).toHaveLength(2);
  });

  it("mapBounded() keeps the order", async () => {
    expect(await mapBounded([3, 1, 2], 2, async (n) => n * 2)).toEqual([6, 2, 4]);
  });
});
