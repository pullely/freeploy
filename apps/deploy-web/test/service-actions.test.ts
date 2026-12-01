// The service heading's reads of its status after an action (DP-141, src/lib/service-actions.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { nextServicePoll, serviceActionBody, serviceActionSettled, SERVICE_POLL_AT_LEAST, SERVICE_POLL_TIMES } from "../src/lib/service-actions.ts";

test("a stop settles on exited; a start, restart or force deploy on running or degraded, never while starting", () => {
  assert.equal(serviceActionSettled("stop", "exited"), true);
  assert.equal(serviceActionSettled("stop", "running:healthy"), false);
  assert.equal(serviceActionSettled("start", "running:healthy"), true);
  assert.equal(serviceActionSettled("restart", "degraded:unhealthy"), true);
  assert.equal(serviceActionSettled("pull-restart", "starting"), false);
  assert.equal(serviceActionSettled("force-deploy", "exited"), false);
});

test("the heading reads a few times whatever the status, then until it settles", () => {
  let left = SERVICE_POLL_TIMES;
  for (let n = 0; n < SERVICE_POLL_AT_LEAST; n++) left = nextServicePoll(left, "restart", "running:healthy");
  assert.equal(left, SERVICE_POLL_TIMES - SERVICE_POLL_AT_LEAST);
  assert.equal(nextServicePoll(left, "restart", "exited"), left - 1);
  assert.equal(nextServicePoll(left, "restart", "running:healthy"), 0);
  assert.equal(nextServicePoll(1, "stop", "running"), 0);
  assert.equal(nextServicePoll(0, "stop", "running"), 0);
});

test("Stop sends its Docker cleanup checkbox; the other actions nothing", () => {
  assert.deepEqual(serviceActionBody("stop", ["docker_cleanup"]), { docker_cleanup: true });
  assert.deepEqual(serviceActionBody("stop", []), { docker_cleanup: false });
  assert.deepEqual(serviceActionBody("stop", null), {});
  assert.deepEqual(serviceActionBody("start", ["docker_cleanup"]), {});
});
