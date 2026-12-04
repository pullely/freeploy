// DP-297: the Danger Zone of a deployed application, service or database no longer says that deleting it is not
// available: the API hands it to DeleteResourceJob over the SSH executor, as Coolify does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the Danger Zone shows no 'Not available yet' notice for a deployed resource", () => {
  const page = readFileSync(new URL("../src/pages/ApplicationDanger.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /title="Not available yet"/);
  assert.doesNotMatch(page, /Deleting this \{resourceLabel\} needs the SSH executor/);
});
