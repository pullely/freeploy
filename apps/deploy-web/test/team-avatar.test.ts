// DP-268: the team switcher's <x-team.avatar>: the team's avatar (GET /team's data URL), else its initial.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { changesTeamAvatar, teamAvatarOf, teamAvatarPath } from "../src/lib/team-avatar.ts";

test("the avatar is GET /team's data URL of an image; anything else shows the initial", () => {
  assert.equal(teamAvatarPath("org_1"), "/v1/organizations/org_1/team");
  assert.equal(teamAvatarOf({ team: { avatar: "data:image/jpeg;base64,AAAA" } }), "data:image/jpeg;base64,AAAA");
  assert.equal(teamAvatarOf({ team: { avatar: null } }), null);
  assert.equal(teamAvatarOf({ team: {} }), null);
  assert.equal(teamAvatarOf(null), null);
  assert.equal(teamAvatarOf({ team: { avatar: "javascript:alert(1)" } }), null);
});

test("only uploadAvatar() and removeAvatar() read it again", () => {
  assert.equal(changesTeamAvatar("/v1/organizations/org_1/team/avatar", "org_1"), true);
  assert.equal(changesTeamAvatar("/v1/organizations/org_1/team/avatar?x=1", "org_1"), true);
  assert.equal(changesTeamAvatar("/v1/organizations/org_1/team", "org_1"), false);
  assert.equal(changesTeamAvatar("/v1/organizations/org_2/team/avatar", "org_1"), false);
});

test("every <x-team.avatar> of the switcher shows the image when there is one (Coolify's classes), else the initial", () => {
  const markup = readFileSync(new URL("../src/layout/generated/LayoutMarkup.tsx", import.meta.url), "utf8");
  const avatars = markup.match(/\{props\.teamAvatar \? <img src=\{props\.teamAvatar\} alt=\{props\.teamName\} className="shrink-0 rounded-md object-cover size-\d+ text-\[\d+px\]" \/> : <span [^>]*>(?:\{" "\})?\{props\.teamInitial\}(?:\{" "\})?<\/span>\}/g) ?? [];
  // The expanded switcher (button and list) and the collapsed one, on the desktop and the mobile navbar.
  assert.equal(avatars.length, 8);
  assert.equal((markup.match(/\{props\.teamInitial\}/g) ?? []).length, 8);
  const patches = JSON.parse(readFileSync(new URL("../../../tools/parity/port/patches/AppShellMarkup.json", import.meta.url), "utf8")) as Array<{ props?: string[] }>;
  assert.ok(patches.some((p) => p.props?.includes("teamAvatar: string | null")));
});
