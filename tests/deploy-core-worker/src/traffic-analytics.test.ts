// DP-323: the Analytics pages — Sentinel's traffic dashboard asked over SSH with the token on stdin, its bundles merged
// as TrafficAnalyticsAggregator merges them, Sentinel keys named by the org's resources (compose services, previews),
// the team view's filters and nudge, the resource view, the settings' validation, the proxy configuration with traffic
// analytics applied, and the routing with deploy.resource.read / write.
import type { Env } from "@deploy-core-worker/env";
import { handleResourceAnalytics, handleServerAnalytics, handleTeamAnalytics, isResourceAnalyticsRoute, isServerAnalyticsRoute, type TrafficAnalyticsRunner } from "@deploy-core-worker/handlers/traffic-analytics";
import { applyTrafficAnalyticsToProxyConfiguration, generateDefaultProxyConfiguration, type ProxyServer } from "@deploy-core-worker/servers/proxy";
import { validateTrafficSettings } from "@deploy-core-worker/servers/settings-validation";
import {
  breakdownDimensions,
  candidateOwnerUuids,
  dashboardUrl,
  domainForKey,
  ipModeForServers,
  parseBundle,
  rangeWindow,
  trafficCommand,
  TrafficError,
  type TrafficResourceModel,
} from "@deploy-core-worker/servers/traffic";
import { resourceTrafficView, toggleMessage, trafficAnalyticsUnsupportedReason, trafficView, type TrafficDeps } from "@deploy-core-worker/servers/traffic-analytics";
import type { TrafficServer } from "@deploy-core-worker/servers/traffic-sql";

const ORG_UUID = "00000000-0000-0000-0000-00000000000a";
const actor = { subjectId: "usr_1", subjectType: "user" };
const NOW = new Date("2026-12-04T10:15:30Z");

const server = (uuid: string, o: Partial<TrafficServer> = {}): TrafficServer => ({ id: uuid, uuid, name: uuid, enabled: true, ipMode: "full", swarm: false, buildServer: false, functional: true, proxyType: "TRAEFIK", ...o });

const app = (uuid: string, serverUuid: string, o: Partial<TrafficResourceModel> = {}): TrafficResourceModel => ({
  kind: "application",
  uuid,
  name: uuid,
  serverUuid,
  projectUuid: "prj1",
  projectName: "Shop",
  environmentUuid: "env1",
  fqdn: `https://${uuid}.example.com`,
  dockerComposeDomains: null,
  previews: [],
  serviceApplications: [],
  ...o,
});

const overview = (requests: number, o: Record<string, unknown> = {}) => ({ requests, bytes_in: 10, bytes_out: 100, status: { s2xx: requests, s3xx: 0, s4xx: 0, s5xx: 0 }, latency: { p50: 1, p95: 5, p99: 9 }, unique_visitors: 2, ...o });

const bundle = (o: Record<string, unknown> = {}) =>
  JSON.stringify({
    overview: overview(10),
    paths: [{ path: "/", requests: 10, bytes_out: 100, s4xx: 0, s5xx: 0, p50: 1, p95: 5, app: "app1" }],
    series: [{ bucket: 1000, s2xx: 10, requests: 10, bytes_in: 10, bytes_out: 100, unique_visitors: 2, p95: 5 }],
    breakdowns: { country: [{ value: "DE", requests: 10, bytes_out: 100 }], referer: [{ value: "https://www.google.com/search", requests: 3 }, { value: "google.com", requests: 2 }], ip: [{ value: "1.2.3.4", requests: 1 }] },
    apps: [{ uuid: "app1", overview: overview(7) }, { uuid: "app1-pr-4", overview: overview(2) }, { uuid: "stranger", overview: overview(1) }],
    attribution: "GeoLite2",
    ...o,
  });

function deps(servers: TrafficServer[], resources: TrafficResourceModel[], answers: Record<string, string | Error | undefined> = {}): TrafficDeps & { asked: Array<[string, string]> } {
  const asked: Array<[string, string]> = [];
  return {
    asked,
    servers: async () => servers,
    resources: async () => resources,
    ask: async (serverUuid, url) => {
      asked.push([serverUuid, url]);
      const a = serverUuid in answers ? answers[serverUuid] : bundle();
      if (a instanceof Error) throw a;
      return a;
    },
  };
}

describe("Sentinel's traffic API", () => {
  it("asks the dashboard bundle for the range, the window ending at the next full minute", () => {
    expect(rangeWindow("24h", NOW)).toEqual(["2026-12-03T10:16:00Z", "2026-12-04T10:16:00Z"]);
    expect(rangeWindow("7d", new Date("2026-12-04T10:16:00Z"))).toEqual(["2026-11-27T10:16:00Z", "2026-12-04T10:16:00Z"]);
    const [from, to] = rangeWindow("30d", NOW);
    expect(dashboardUrl(null, from, to, "30d")).toBe("http://localhost:8888/api/traffic/dashboard?from=2026-11-04T10:16:00Z&to=2026-12-04T10:16:00Z&range=30d&paths_limit=50&breakdown_limit=50&apps_limit=200");
    expect(dashboardUrl("app1", from, to, "30d")).toBe("http://localhost:8888/api/resource/app1/traffic/dashboard?from=2026-11-04T10:16:00Z&to=2026-12-04T10:16:00Z&range=30d&paths_limit=50&breakdown_limit=50");
    expect(() => dashboardUrl("app1;rm -rf /", from, to, "24h")).toThrow(TrafficError);
  });

  it("sends the token on curl's stdin, never as an argument", () => {
    const command = trafficCommand("tok3n", "http://localhost:8888/api/traffic/dashboard?from=a&to=b");
    expect(command).toBe(
      `docker exec -i coolify-sentinel curl -sS --connect-timeout 3 --max-time 10 -H @- "http://localhost:8888/api/traffic/dashboard?from=a&to=b" <<'COOLIFY_SENTINEL_AUTH'\nAuthorization: Bearer tok3n\nCOOLIFY_SENTINEL_AUTH`,
    );
    expect(command.split("\n")[0]).not.toContain("tok3n");
  });

  it("guard(): Sentinel's error and a body that is not JSON throw; a body without `overview` is no bundle", () => {
    expect(() => parseBundle('{"error":"Unauthorized"}')).toThrow("Unauthorized");
    expect(() => parseBundle("curl: (7) Failed to connect")).toThrow("Traffic analytics returned an invalid response.");
    expect(parseBundle("{}")).toBeNull();
    const b = parseBundle(bundle())!;
    expect(b.overview).toEqual({ requests: 10, bytesIn: 10, bytesOut: 100, s2xx: 10, s3xx: 0, s4xx: 0, s5xx: 0, latencyP50: 1, latencyP95: 5, latencyP99: 9, uniqueVisitors: 2 });
    expect(b.apps.map((a) => a.key)).toEqual(["app1", "app1-pr-4", "stranger"]);
  });

  it("TrafficIpMode: off drops the ip and city breakdowns; several servers merge to the least revealing mode", () => {
    expect(breakdownDimensions("off")).not.toContain("ip");
    expect(breakdownDimensions("off")).not.toContain("city");
    expect(breakdownDimensions("anonymized")).toContain("ip");
    expect(ipModeForServers(["off", "off"])).toBe("off");
    expect(ipModeForServers(["off", "anonymized"])).toBe("anonymized");
    expect(ipModeForServers(["anonymized", "full"])).toBe("full");
  });

  it("names a key by the resource that owns it: compose services and previews", () => {
    expect(candidateOwnerUuids("abc-pr-4-web")).toEqual(["abc-pr-4-web", "abc-pr-4", "abc-pr", "abc"]);
    const a = app("abc", "s1", {
      fqdn: null,
      dockerComposeDomains: JSON.stringify({ web: { domain: "https://web.example.com,https://alt.example.com" }, api: { domain: "https://api.example.com" } }),
      previews: [{ pullRequestId: 4, fqdn: "https://pr4.example.com", dockerComposeDomains: JSON.stringify({ web: { domain: "https://pr4-web.example.com" } }) }],
    });
    expect(domainForKey(a, "abc")).toBe("web.example.com");
    expect(domainForKey(a, "abc-api")).toBe("api.example.com");
    expect(domainForKey(a, "abc-pr-4")).toBe("pr4.example.com");
    expect(domainForKey(a, "abc-4-web")).toBe("pr4-web.example.com");
    const svc: TrafficResourceModel = { ...app("svc", "s1"), kind: "service", fqdn: null, serviceApplications: [{ name: "ghost", fqdn: "https://blog.example.com" }] };
    expect(domainForKey(svc, "svc-ghost")).toBe("blog.example.com");
  });
});

describe("the team's Analytics view", () => {
  it("merges every enabled server and folds the leaderboard's keys into their resources", async () => {
    const d = deps([server("s1"), server("s2"), server("s3", { enabled: false })], [app("app1", "s1")]);
    const view = (await trafficView(d, { range: "24h", serverUuid: "", appUuid: "" }, null, NOW))!;
    expect(d.asked.map(([s]) => s)).toEqual(["s1", "s2"]);
    expect(d.asked[0]![1]).toContain("/api/traffic/dashboard?");
    expect(view.servers.map((s) => s.uuid)).toEqual(["s1", "s2"]);
    expect(view.eligibleDisabledServers).toEqual([{ uuid: "s3", name: "s3" }]);
    const data = view.data!;
    expect(data.overview!.requests).toBe(20);
    expect(data.latencyApproximate).toBe(true);
    // app1 and its preview fold into app1 (7 + 2, twice); a key no resource of the org owns stays raw.
    expect(data.topApps.map((r) => [r.uuid, r.requests, r.kind])).toEqual([
      ["app1", 18, "application"],
      ["stranger", 2, null],
    ]);
    expect(data.topHosts.map((h) => h.host)).toEqual(["app1.example.com", ""]);
    expect(data.topPaths).toEqual([{ path: "/", domain: "app1.example.com", requests: 20, bytesOut: 200, s4xx: 0, s5xx: 0, p95: 5 }]);
    expect(data.breakdowns.referer).toEqual([{ value: "google.com", requests: 10, bytesOut: 0 }]);
    expect(data.series).toEqual([{ bucket: 1000, s2xx: 20, s3xx: 0, s4xx: 0, s5xx: 0, requests: 20, bytesIn: 20, bytesOut: 200, uniqueVisitors: 4, p95: 5 }]);
  });

  it("skips a server that cannot be read, and says why", async () => {
    const d = deps([server("s1"), server("s2"), server("s3", { functional: false })], [], { s2: new Error("ssh: connect failed"), s1: '{"error":"Unauthorized"}' });
    const data = (await trafficView(d, { range: "24h", serverUuid: "", appUuid: "" }, null, NOW))!.data!;
    expect(data.overview).toBeNull();
    expect(data.errors).toEqual([
      { server: "s1", message: "Unauthorized" },
      { server: "s2", message: "ssh: connect failed" },
      { server: "s3", message: "Server is not reachable." },
    ]);
  });

  it("an application filter asks its server in the resource scope; a stale filter is dropped", async () => {
    const d = deps([server("s1"), server("s2")], [app("app1", "s1"), app("app2", "s2")]);
    const view = (await trafficView(d, { range: "7d", serverUuid: "", appUuid: "app2" }, null, NOW))!;
    expect(view.appUuid).toBe("app2");
    expect(d.asked).toHaveLength(1);
    expect(d.asked[0]![0]).toBe("s2");
    expect(d.asked[0]![1]).toContain("/api/resource/app2/traffic/dashboard?");
    expect(view.data!.topApps).toEqual([]);
    const stale = (await trafficView(deps([server("s1")], [app("app1", "s1")]), { range: "24h", serverUuid: "gone", appUuid: "nope" }, null, NOW))!;
    expect([stale.serverUuid, stale.appUuid]).toEqual(["", ""]);
    expect(stale.appOptions).toEqual([{ project: "Shop", options: [{ uuid: "app1", label: "app1" }] }]);
  });

  it("asks nothing when no server has analytics on", async () => {
    const d = deps([server("s1", { enabled: false })], []);
    const view = (await trafficView(d, { range: "24h", serverUuid: "", appUuid: "" }, null, NOW))!;
    expect(view.data).toBeNull();
    expect(d.asked).toEqual([]);
  });

  it("a server's view is scoped to it; another org's server is not found", async () => {
    const d = deps([server("s1"), server("s2")], []);
    const view = (await trafficView(d, { range: "24h", serverUuid: "", appUuid: "" }, "s2", NOW))!;
    expect(view.serverUuid).toBe("s2");
    expect(d.asked.map(([s]) => s)).toEqual(["s2"]);
    expect(await trafficView(d, { range: "24h", serverUuid: "", appUuid: "" }, "other", NOW)).toBeNull();
  });
});

describe("a resource's Analytics view", () => {
  it("reads its server's Sentinel in the resource scope, once analytics is on", async () => {
    const d = deps([server("s1")], [app("app1", "s1")]);
    const view = (await resourceTrafficView(d, "application", "app1", "24h", NOW))!;
    expect(view.enabled).toBe(true);
    expect(d.asked[0]![1]).toContain("/api/resource/app1/traffic/dashboard?");
    expect(view.data!.overview!.requests).toBe(10);
    expect(view.data!.latencyApproximate).toBe(false);
    const off = deps([server("s1", { enabled: false })], [app("app1", "s1")]);
    expect(await resourceTrafficView(off, "application", "app1", "24h", NOW)).toEqual({ enabled: false, analyticsServerUuid: "s1", data: null, error: null });
    expect(off.asked).toEqual([]);
    expect(await resourceTrafficView(off, "service", "app1", "24h", NOW)).toBeNull();
  });

  it("shows Sentinel's error as handleError() does", async () => {
    const view = (await resourceTrafficView(deps([server("s1")], [app("app1", "s1")], { s1: undefined }), "application", "app1", "24h", NOW))!;
    expect(view.error).toBe("Reading traffic analytics from Sentinel needs the SSH executor, which is not available yet.");
  });
});

describe("the traffic analytics settings", () => {
  it("Server::trafficAnalyticsUnsupportedReason() and the toggle's messages", () => {
    expect(trafficAnalyticsUnsupportedReason({ swarm: true, buildServer: false, proxyType: "TRAEFIK" })).toBe("Traffic analytics is not supported on Swarm/Build servers.");
    expect(trafficAnalyticsUnsupportedReason({ swarm: false, buildServer: false, proxyType: "NONE" })).toBe("Traffic analytics needs the Traefik or Caddy proxy.");
    expect(trafficAnalyticsUnsupportedReason({ swarm: false, buildServer: false, proxyType: "CADDY" })).toBeNull();
    expect(toggleMessage(true, true, "TRAEFIK")).toBe("Traffic analytics enabled. Restarting proxy and Sentinel.");
    expect(toggleMessage(true, true, "CADDY")).toBe("Traffic analytics enabled. Restarting proxy and Sentinel. Caddy logs a resource only after you redeploy it.");
    expect(toggleMessage(false, false, "TRAEFIK")).toBe("Traffic analytics disabled. The proxy is stopped, so the new configuration applies the next time you start it.");
  });

  it("validates as TrafficAnalyticsSettings's #[Validate] rules", () => {
    const ok = { trafficTopn: 50, trafficSampleThreshold: 0, trafficRetention1hDays: 30, trafficRetention1dDays: 395, isGeoipEnabled: true, geoipRefreshDays: 30, geoipMaxmindLicenseKey: "", trafficIpMode: "anonymized" };
    expect(validateTrafficSettings(ok)).toEqual({ ok: true, input: { ...ok, geoipMaxmindLicenseKey: null } });
    const bad = validateTrafficSettings({ ...ok, trafficTopn: 1001, trafficRetention1hDays: 0, trafficIpMode: "partial" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(Object.keys(bad.errors).sort()).toEqual(["trafficIpMode", "trafficRetention1hDays", "trafficTopn"]);
  });

  it("applies traffic analytics to a saved proxy configuration (and takes it off again)", () => {
    const s: ProxyServer = { id: 1, uuid: "s1", user: "root", proxy: { type: "TRAEFIK" }, functional: true, swarm: false, swarmManager: false, buildServer: false, cloudflareTunnel: false, trafficAnalytics: false, dockerVersion: "27.0", destinationNetworks: ["coolify"] };
    const plain = generateDefaultProxyConfiguration(s)!;
    expect(plain).not.toContain("coolify-proxy-logrotate");
    const on = applyTrafficAnalyticsToProxyConfiguration({ ...s, trafficAnalytics: true }, plain);
    expect(on).toContain("--accesslog=true");
    expect(on).toContain("coolify-proxy-logrotate");
    const off = applyTrafficAnalyticsToProxyConfiguration({ ...s, proxy: { type: "TRAEFIK" } }, on);
    expect(off).not.toContain("coolify-proxy-logrotate");
    expect(off).not.toContain("--accesslog");
    expect(() => applyTrafficAnalyticsToProxyConfiguration(s, "services:\n  traefik:\n    command: !reset []\n")).toThrow("Compose merge tags");
    const caddy = { ...s, proxy: { type: "CADDY" }, trafficAnalytics: true };
    expect(applyTrafficAnalyticsToProxyConfiguration(caddy, generateDefaultProxyConfiguration({ ...caddy, trafficAnalytics: false })!)).toContain("/data/coolify/proxy/caddy:/traffic");
  });
});

describe("routing and permissions", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const fetcher = (fn: (req: Request) => Response | Promise<Response>) => ({ fetch: async (input: RequestInfo | URL, init?: RequestInit) => fn(new Request(input, init)) }) as unknown as Fetcher;
  function env(allow: boolean, asked: string[]): Env {
    return {
      PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
      MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
      POLICY_WORKER: fetcher(async (req) => {
        asked.push(((await req.json()) as { action: string }).action);
        return json({ data: { decision: allow ? "allow" : "deny", allow } });
      }),
    } as unknown as Env;
  }
  const never: TrafficAnalyticsRunner = async () => {
    throw new Error("the transaction must not open");
  };

  it("matches …/analytics and …/servers/{uuid}/analytics[/toggle] only", () => {
    expect(isResourceAnalyticsRoute(["app1", "analytics"])).toBe(true);
    expect(isResourceAnalyticsRoute(["app1", "analytics", "x"])).toBe(false);
    expect(isServerAnalyticsRoute(["s1", "analytics"])).toBe(true);
    expect(isServerAnalyticsRoute(["s1", "analytics", "toggle"])).toBe(true);
    expect(isServerAnalyticsRoute(["s1", "analytics", "other"])).toBe(false);
  });

  it("the pages ask deploy.resource.read, the settings and the toggle deploy.resource.write; a denial is a 404", async () => {
    const asked: string[] = [];
    const denied = env(false, asked);
    expect((await handleTeamAnalytics(denied, "r", actor, ORG_UUID, [], new Request("https://x/analytics"), never)).status).toBe(404);
    expect((await handleResourceAnalytics(denied, "r", actor, ORG_UUID, "service", ["svc", "analytics"], new Request("https://x/"), never)).status).toBe(404);
    expect((await handleServerAnalytics(denied, "r", actor, ORG_UUID, "s1", ["s1", "analytics", "toggle"], new Request("https://x/", { method: "POST" }), never)).status).toBe(404);
    // A page asks read (and write, for its canUpdate); the toggle asks write only.
    expect(asked).toEqual(["deploy.resource.read", "deploy.resource.write", "deploy.resource.read", "deploy.resource.write", "deploy.resource.write"]);
    expect((await handleServerAnalytics(denied, "r", actor, ORG_UUID, "s1", ["s1", "analytics", "toggle"], new Request("https://x/"), never)).status).toBe(405);
  });

  it("refuses invalid settings before the transaction opens", async () => {
    const res = await handleServerAnalytics(env(true, []), "r", actor, ORG_UUID, "s1", ["s1", "analytics"], new Request("https://x/", { method: "PATCH", body: JSON.stringify({ trafficTopn: 0 }) }), never);
    expect(res.status).toBe(422);
  });

  it("answers the team's view from the runner", async () => {
    const runner: TrafficAnalyticsRunner = async () => ({ servers: [], appOptions: [], eligibleDisabledServers: [], serverUuid: "", appUuid: "", data: null }) as never;
    const res = await handleTeamAnalytics(env(true, []), "r", actor, ORG_UUID, [], new Request("https://x/analytics?range=7d"), runner);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { range: string } }).data.range).toBe("7d");
  });
});
