// The slug of a new team (src/lib/team-slug.ts): what membership-worker's SLUG_RE accepts, unique by its random end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { teamSlug } from "../src/lib/team-slug.ts";

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

test("the name, lower-cased and hyphenated, with the random end", () => {
  assert.equal(teamSlug("Acme Ops", "a1b2c3"), "acme-ops-a1b2c3");
  assert.equal(teamSlug("  Rahul's   Team!! ", "000aaa"), "rahul-s-team-000aaa");
  assert.equal(teamSlug("Café Crew", "abcdef"), "cafe-crew-abcdef");
});

test("a name with no letters or digits still gives a valid slug", () => {
  assert.equal(teamSlug("🚀🚀", "abcdef"), "team-abcdef");
});

test("long names stay within 63 characters and match the server's pattern", () => {
  for (const name of ["x".repeat(200), "a - ".repeat(40), "Team", "日本語 team"]) {
    const s = teamSlug(name);
    assert.ok(s.length >= 2 && s.length <= 63, s);
    assert.match(s, SLUG_RE);
  }
});
