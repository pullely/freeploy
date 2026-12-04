// DP-310: the menu links that led to "This page is not available in Freeploy yet". The global Metrics page is ported;
// DP-336 ported Files and DP-334 the Analytics pages, so no menu entry is left out any more.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pageFor } from "../src/routes.ts";
import { resourcePageShown, sidebarLinkShown } from "../src/lib/unported.ts";
import { fleetPollSeconds, fleetServerOptions, metricsServers } from "../src/lib/fleet-metrics.ts";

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
