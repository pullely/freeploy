// DP-310: the menu links that led to "This page is not available in Freeploy yet". The global Metrics page is ported;
// DP-336 ported Files and DP-334 the Analytics pages, so no menu entry is left out any more.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pageFor } from "../src/routes.ts";
import { resourcePageShown, sidebarLinkShown } from "../src/lib/unported.ts";
import { compactNumber, FLEET_RANGE_OPTIONS, fleetHealth, fleetPollSeconds, fleetServerOptions, metricsServers, pressureLevel, rowMemoryPercent, sortFleetRows } from "../src/lib/fleet-metrics.ts";

test("/metrics is the team's Metrics page; /analytics the team's Analytics (DP-334)", () => {
  assert.equal(pageFor("/metrics"), "metrics");
  assert.equal(pageFor("/metrics/"), "metrics");
  assert.equal(pageFor("/metrics/more"), "not-ported");
  assert.equal(pageFor("/analytics"), "analytics");
  assert.equal(pageFor("/analytics/more"), "not-ported");
});

test("the sidebar shows Analytics, Metrics and Security", () => {
  assert.equal(sidebarLinkShown("/analytics"), true);
  assert.equal(sidebarLinkShown("/metrics"), true);
  assert.equal(sidebarLinkShown("/vulnerabilities"), true);
});

test("no resource menu entry is left out: Analytics (DP-334) and Files (DP-336) are ported", () => {
  for (const path of ["/analytics", "/metrics", "/logs", "/terminal", "/vulnerabilities", "/files"]) assert.equal(resourcePageShown(path), true, path);
  const env = "/project/p1/environment/e1";
  assert.equal(pageFor("/server/abc123/analytics"), "server.analytics");
  assert.equal(pageFor(`${env}/application/r1/analytics`), "project.application.analytics");
  assert.equal(pageFor(`${env}/service/s1/analytics`), "project.service.analytics");
  assert.equal(pageFor(`${env}/database/d1/analytics`), "not-ported");
});

test("the Metrics page lists every server by name, refreshes every minute while live", () => {
  const servers = metricsServers([{ uuid: "b", name: "web" }, { uuid: "a", name: "db" }]);
  assert.deepEqual(servers.map((s) => s.uuid), ["a", "b"]);
  assert.deepEqual(fleetServerOptions(servers), [{ value: "", label: "All servers" }, { value: "a", label: "db" }, { value: "b", label: "web" }]);
  assert.equal(fleetPollSeconds(true), 60);
  assert.equal(fleetPollSeconds(false), null);
});

test("DP-330: the Overview's health bar, the pressure levels and the Servers table's order are Coolify's", () => {
  // 5 servers: 4 online, 3 reporting, 2 needing attention → 1 healthy, 2 attention, 1 no metrics, 1 offline.
  assert.deepEqual(fleetHealth({ serversTotal: 5, serversOnline: 4, serversReporting: 3, needsAttention: 2 }), { total: 5, healthy: 1, attention: 2, noMetrics: 1, offline: 1 });
  assert.deepEqual(fleetHealth({ serversTotal: 0, serversOnline: 0, serversReporting: 0, needsAttention: 0 }), { total: 1, healthy: 0, attention: 0, noMetrics: 0, offline: 1 });
  assert.equal(pressureLevel(69.9, "cpu"), "ok");
  assert.equal(pressureLevel(70, "memory"), "warning");
  assert.equal(pressureLevel(85, "disk"), "warning");
  assert.equal(pressureLevel(90, "disk"), "error");
  assert.equal(pressureLevel(null, "cpu"), "ok");
  assert.equal(rowMemoryPercent({ memUsed: 1, memTotal: 3 }), 33.3);
  assert.equal(rowMemoryPercent({ memUsed: null, memTotal: null }), null);
  const row = (uuid: string, cpu: number | null) => ({ uuid, name: uuid, online: true, reporting: cpu !== null, cpu, memUsed: null, memTotal: null, diskPercent: null, load1: null, netRx: null, netTx: null, containers: null });
  assert.deepEqual(sortFleetRows([row("a", 10), row("none", null), row("b", 80)]).map((r) => r.uuid), ["b", "a", "none"]);
  assert.deepEqual(FLEET_RANGE_OPTIONS.map((o) => o.value), ["24h", "7d", "30d"]);
  assert.equal(compactNumber(999), "999");
  assert.equal(compactNumber(1234), "1.2K");
});
