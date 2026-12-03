import { test } from "node:test";
import assert from "node:assert/strict";
import { connectErrorMessage, defaultPickerSource, pickerSources, platformConnectApi, platformConnectionApi, popupFeatures } from "../src/lib/platform-github.ts";

const platform = { kind: "github", uuid: "p", platform: true, registered: true };
const own = { kind: "github", uuid: "o", platform: false, registered: true };
const unregistered = { kind: "github", uuid: "u", platform: false, registered: false };
const gitlab = { kind: "gitlab", uuid: "g", platform: false, registered: false };

test("connecting is integrations-worker's flow through the edge; disconnecting deletes the connection", () => {
  assert.equal(platformConnectApi("org_1"), "/v1/organizations/org_1/integrations/github/connect");
  assert.equal(platformConnectionApi("org_1", "int_abc"), "/v1/organizations/org_1/integrations/int_abc");
});

test("the repository picker offers registered GitHub Apps, the Freeploy GitHub App first", () => {
  assert.deepEqual(pickerSources([own, gitlab, unregistered, platform]).map((s) => s.uuid), ["p", "o"]);
});

test("the picker opens on the only source, or the only Freeploy GitHub App source when it is all there is; otherwise the person chooses", () => {
  assert.equal(defaultPickerSource([platform, gitlab])?.uuid, "p");
  assert.equal(defaultPickerSource([own])?.uuid, "o");
  assert.equal(defaultPickerSource([platform, own]), null);
  assert.equal(defaultPickerSource([platform, { ...platform, uuid: "p2" }]), null);
  assert.equal(defaultPickerSource([]), null);
});

test("a refused connect says why", () => {
  assert.equal(connectErrorMessage({ status: 412, messages: [], details: { reason: "not_configured" } }), "The Freeploy GitHub App is not available in this environment yet.");
  assert.equal(connectErrorMessage({ status: 412, messages: [], details: { reason: "not_included" } }), "Your plan does not include the GitHub integration.");
  assert.equal(connectErrorMessage({ status: 409, messages: [] }), "This GitHub account is already connected to your organization.");
  assert.equal(connectErrorMessage({ status: 404, messages: ["Not found"] }), "You don't have permission to connect GitHub for this organization.");
  assert.equal(connectErrorMessage({ status: 503, messages: ["Service unavailable"] }), "Service unavailable");
});

test("the install popup is centred", () => {
  assert.equal(popupFeatures({ width: 1920, height: 1080 }), "popup=yes,width=1020,height=760,left=450,top=160");
  assert.equal(popupFeatures({ width: 800, height: 600 }), "popup=yes,width=1020,height=760,left=0,top=0");
});
