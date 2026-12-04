// DP-309: the environment page's notice of the never-started duplicates of DP-296's bug: its path, title and lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { duplicateLine, duplicatesPath, duplicatesTitle } from "../src/lib/duplicates.ts";

test("the duplicates of an environment are asked of deploy-core below the environment", () => {
  assert.equal(duplicatesPath("/v1/organizations/org_1/deploy/projects/p1/environments/e1"), "/v1/organizations/org_1/deploy/projects/p1/environments/e1/duplicates");
});

test("the notice says how many unused duplicates the earlier bug created", () => {
  assert.equal(duplicatesTitle(1), "1 unused duplicate resource was created by an earlier bug");
  assert.equal(duplicatesTitle(3), "3 unused duplicate resources were created by an earlier bug");
});

test("each line names the copy that goes and the resource that stays", () => {
  const line = duplicateLine({ kind: "service", uuid: "s2", name: "uptime-kuma-b", template: "uptime-kuma", createdAt: "2026-11-01T10:00:02.000Z", duplicateOf: { uuid: "s1", name: "uptime-kuma-a", started: true } });
  assert.equal(line, 'Service "uptime-kuma-b" (uptime-kuma), never started — a copy of "uptime-kuma-a", which stays.');
  assert.match(duplicateLine({ kind: "database", uuid: "d2", name: "pg", template: "postgresql", createdAt: "", duplicateOf: { uuid: "d1", name: "pg0", started: false } }), /^Database "pg"/);
});
