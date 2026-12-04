// DP-269: the Sysbox installation's activity monitor stops once the activity ended.
import { test } from "node:test";
import assert from "node:assert/strict";
import { activityDone } from "../src/lib/sysbox-activity.ts";

test("ActivityMonitor::polling(): queued and in progress go on; finished, error and killed end it", () => {
  assert.equal(activityDone({ status: "queued", output: "", done: false }), false);
  assert.equal(activityDone({ status: "in_progress", output: "x", done: false }), false);
  assert.equal(activityDone({ status: "finished", output: "", done: true }), true);
  assert.equal(activityDone({ status: "error", output: "", done: false }), true);
  assert.equal(activityDone({ status: "killed", output: "", done: true }), true);
});
