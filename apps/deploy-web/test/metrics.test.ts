// DP-212: the metrics pages' routes, and what their charts compute (charts.blade.php's and metrics.blade.php's
// formatters, the time ranges, the live refresh rate of Charts::pollSeconds(), the legend's last value, the y axis).
import { test } from "node:test";
import assert from "node:assert/strict";
import { pageFor } from "../src/routes.ts";
import { formatBytes, formatMemory, formatPercent, formatRate, lastValue, liveFor, METRIC_INTERVALS, nearestIndex, pollSeconds, xDomain, yScale } from "../src/lib/metrics.ts";

test("the server's and a resource's Metrics routes", () => {
  assert.equal(pageFor("/server/abc123/metrics"), "server.metrics");
  assert.equal(pageFor("/server/abc123/metrics/"), "server.metrics");
  assert.equal(pageFor("/server/abc123/metrics/more"), "not-ported");
  const env = "/project/p1/environment/e1";
  assert.equal(pageFor(`${env}/application/a1/metrics`), "project.application.metrics");
  assert.equal(pageFor(`${env}/database/d1/metrics`), "project.database.metrics");
  // Coolify has no metrics page for a service.
  assert.notEqual(pageFor(`${env}/service/s1/metrics`), "project.application.metrics");
});

test("the time ranges and the live refresh (updatedInterval, pollSeconds)", () => {
  assert.deepEqual(
    METRIC_INTERVALS.map((o) => o.value),
    [5, 10, 30, 60, 720, 10080, 43200],
  );
  assert.equal(liveFor(60), true);
  assert.equal(liveFor(720), false);
  assert.equal(pollSeconds(5, true), 5);
  assert.equal(pollSeconds(60, true), 5);
  assert.equal(pollSeconds(720, true), 60);
  assert.equal(pollSeconds(5, false), null);
});

test("the formatters", () => {
  assert.equal(formatPercent(0.123), "0.12%");
  assert.equal(formatPercent(12.34), "12.3%");
  assert.equal(formatPercent(50), "50%");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatRate(1048576), "1 MB/s");
  assert.equal(formatMemory(512.4), "512 MB");
  assert.equal(formatMemory(1536), "1.5 GB");
});

test("the legend's last value, the y axis and the hovered point", () => {
  assert.equal(lastValue([[1, 2], [2, Number.NaN]]), 2);
  assert.equal(lastValue([]), null);
  assert.equal(lastValue(null), null);
  // 0 to max × 1.2, in four nice steps.
  assert.deepEqual(yScale([[[1, 40]]]), { max: 80, ticks: [0, 20, 40, 60, 80] });
  assert.deepEqual(yScale([[[1, 80]]]).max, 100);
  assert.deepEqual(yScale([]), { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] });
  assert.deepEqual(xDomain([[[1000, 1], [5000, 2]]]), [1000, 5000]);
  assert.deepEqual(xDomain([[[60_000, 1]]]), [30_000, 90_000]);
  assert.equal(xDomain([[]]), null);
  const data: Array<[number, number]> = [[0, 1], [10, 2], [20, 3]];
  assert.equal(nearestIndex(data, 4), 0);
  assert.equal(nearestIndex(data, 6), 1);
  assert.equal(nearestIndex(data, 99), 2);
  assert.equal(nearestIndex([], 1), null);
});
