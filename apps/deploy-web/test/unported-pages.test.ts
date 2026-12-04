// DP-310: the menu links that led to "This page is not available in Freeploy yet". The global Metrics page is ported;
// Analytics and the Files browser are left out of the menus, and their addresses still show the not-available page.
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

test("a resource's menu leaves out Analytics and Files; their addresses stay not-ported", () => {
  for (const path of ["/analytics", "/files"]) assert.equal(resourcePageShown(path), false, path);
  for (const path of ["/metrics", "/logs", "/terminal", "/vulnerabilities"]) assert.equal(resourcePageShown(path), true, path);
  const env = "/project/p1/environment/e1";
  assert.equal(pageFor("/server/abc123/analytics"), "not-ported");
  for (const kind of ["application", "database"]) assert.equal(pageFor(`${env}/${kind}/r1/files`), "not-ported", kind);
  assert.equal(pageFor(`${env}/application/r1/analytics`), "not-ported");
  // A service's …/analytics and …/files are reserved names, not one of its applications or databases.
  assert.notEqual(pageFor(`${env}/service/s1/analytics`), "project.service.index");
  assert.notEqual(pageFor(`${env}/service/s1/files`), "project.service.index");
});

test("the Metrics page lists every server by name, refreshes every minute while live", () => {
  const servers = metricsServers([{ uuid: "b", name: "web" }, { uuid: "a", name: "db" }]);
  assert.deepEqual(servers.map((s) => s.uuid), ["a", "b"]);
  assert.deepEqual(fleetServerOptions(servers), [{ value: "", label: "All servers" }, { value: "a", label: "db" }, { value: "b", label: "web" }]);
  assert.equal(fleetPollSeconds(true), 60);
  assert.equal(fleetPollSeconds(false), null);
});
