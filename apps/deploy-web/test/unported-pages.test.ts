// DP-310: the menu links that led to "This page is not available in Freeploy yet". The global Metrics page is ported;
// Analytics is left out of the menus, and its addresses still show the not-available page; DP-336 ported Files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pageFor } from "../src/routes.ts";
import { resourcePageShown, sidebarLinkShown } from "../src/lib/unported.ts";
import { fleetPollSeconds, fleetServerOptions, metricsServers } from "../src/lib/fleet-metrics.ts";

test("/metrics is the team's Metrics page; /analytics is not ported", () => {
  assert.equal(pageFor("/metrics"), "metrics");
  assert.equal(pageFor("/metrics/"), "metrics");
  assert.equal(pageFor("/metrics/more"), "not-ported");
  assert.equal(pageFor("/analytics"), "not-ported");
});

test("the sidebar leaves out Analytics and keeps Metrics and Security", () => {
  assert.equal(sidebarLinkShown("/analytics"), false);
  assert.equal(sidebarLinkShown("/metrics"), true);
  assert.equal(sidebarLinkShown("/vulnerabilities"), true);
});

test("a resource's menu leaves out Analytics; its address stays not-ported", () => {
  assert.equal(resourcePageShown("/analytics"), false);
  for (const path of ["/metrics", "/logs", "/terminal", "/vulnerabilities", "/files"]) assert.equal(resourcePageShown(path), true, path);
  const env = "/project/p1/environment/e1";
  assert.equal(pageFor("/server/abc123/analytics"), "not-ported");
  assert.equal(pageFor(`${env}/application/r1/analytics`), "not-ported");
  // A service's …/analytics is a reserved name, not one of its applications or databases.
  assert.notEqual(pageFor(`${env}/service/s1/analytics`), "project.service.index");
});

test("the Metrics page lists every server by name, refreshes every minute while live", () => {
  const servers = metricsServers([{ uuid: "b", name: "web" }, { uuid: "a", name: "db" }]);
  assert.deepEqual(servers.map((s) => s.uuid), ["a", "b"]);
  assert.deepEqual(fleetServerOptions(servers), [{ value: "", label: "All servers" }, { value: "a", label: "db" }, { value: "b", label: "web" }]);
  assert.equal(fleetPollSeconds(true), 60);
  assert.equal(fleetPollSeconds(false), null);
});
