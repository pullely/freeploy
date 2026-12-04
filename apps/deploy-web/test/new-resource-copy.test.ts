// DP-299: the New Resource forms announce no save before the application exists, and the console's copy names
// Freeploy, not Coolify.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = (page: string) => readFileSync(new URL(`../src/pages/${page}`, import.meta.url), "utf8");

test("choosing the output type on a New Resource form shows no 'Application settings updated!' toast", () => {
  for (const page of ["ResourceCreateBuilt.tsx", "ResourceCreatePrivate.tsx"]) {
    assert.doesNotMatch(source(page), /Application settings updated!/, page);
  }
});

test("the user-visible copy names Freeploy", () => {
  const transfer = source("ServerTransfer.tsx");
  assert.match(transfer, /Enter the target Freeploy URL/);
  assert.doesNotMatch(transfer, /target Coolify URL|helper="Base URL of the other Coolify instance|coolify\.example\.com/);
  assert.doesNotMatch(source("IntegrationTokens.tsx"), /Coolify (reads|should)|Coolify database/);
  assert.doesNotMatch(source("ServerSecurity.tsx"), /Coolify upgrade/);
});
