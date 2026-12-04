// DP-334: what the Analytics pages make of deploy-core's traffic view (DP-323): the KPI numbers, the sparklines and the
// requests chart's series, the device and city rows, the IP breakdown's label, the leaderboard's links and the query.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appAnalyticsHref,
  breakdownLabel,
  cityRows,
  compactNumber,
  deviceRows,
  errorRate,
  formatLatency,
  hasRequestSeries,
  ipBreakdown,
  isContainerToolingUserAgent,
  sparklines,
  statusSeries,
  trafficQuery,
  type TrafficOverview,
  type TrafficSeriesBucket,
} from "../src/lib/traffic.ts";

const overview = (o: Partial<TrafficOverview>): TrafficOverview => ({ requests: 0, bytesIn: 0, bytesOut: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, latencyP50: 0, latencyP95: 0, latencyP99: 0, uniqueVisitors: 0, ...o });
const bucket = (b: number, o: Partial<TrafficSeriesBucket>): TrafficSeriesBucket => ({ bucket: b, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, requests: 0, bytesIn: 0, bytesOut: 0, uniqueVisitors: 0, p95: 0, ...o });

test("the overview's numbers: error rate, compact counts, latency", () => {
  assert.equal(errorRate(overview({ requests: 300, s4xx: 2, s5xx: 1 })), 1);
  assert.equal(errorRate(overview({ requests: 0 })), 0);
  assert.equal(errorRate(null), 0);
  assert.equal(compactNumber(999), "999");
  assert.equal(compactNumber(1234), "1.2K");
  assert.equal(compactNumber(3_400_000), "3.4M");
  assert.equal(formatLatency(0), "0 ms");
  assert.equal(formatLatency(4.25), "4.3 ms");
  assert.equal(formatLatency(250), "250 ms");
  assert.equal(formatLatency(1520), "1.52 s");
});

test("the sparklines and the requests chart: one point per bucket", () => {
  const series = [bucket(1000, { requests: 5, s2xx: 4, s5xx: 1, bytesIn: 1, bytesOut: 2, uniqueVisitors: 3, p95: 12.34 }), bucket(2000, {})];
  const s = sparklines(series);
  assert.deepEqual(s.requests, [
    [1000, 5],
    [2000, 0],
  ]);
  assert.deepEqual(s.errors[0], [1000, 1]);
  assert.deepEqual(s.bandwidth[0], [1000, 3]);
  assert.deepEqual(s.latency[0], [1000, 12.3]);
  assert.deepEqual(
    statusSeries(series).map((x) => [x.name, x.data[0]![1]]),
    [
      ["2xx", 4],
      ["3xx", 0],
      ["4xx", 0],
      ["5xx", 1],
    ],
  );
  assert.equal(hasRequestSeries(series), true);
  assert.equal(hasRequestSeries([bucket(1, {})]), false);
});

test("devices fold into Coolify's labels; cities read CC|subdivision|City", () => {
  assert.deepEqual(
    deviceRows([
      { value: "pc", requests: 3, bytesOut: 0 },
      { value: "smartphone", requests: 2, bytesOut: 0 },
      { value: "mobilephone", requests: 2, bytesOut: 0 },
      { value: "__other__", requests: 1, bytesOut: 0 },
    ]),
    [
      { label: "Mobile", requests: 4 },
      { label: "Desktop", requests: 3 },
      { label: "Other", requests: 1 },
    ],
  );
  assert.deepEqual(
    cityRows([
      { value: "__other__", requests: 9, bytesOut: 0 },
      { value: "DE|BE|Berlin", requests: 5, bytesOut: 0 },
      { value: "us||", requests: 7, bytesOut: 0 },
    ]).map((r) => r.label),
    ["Unknown, US", "Berlin, BE, DE", "Other"],
  );
  assert.deepEqual(cityRows([{ value: "DE||", requests: 3, bytesOut: 0 }]), []);
});

test("the IP breakdown, the row labels and the container tooling", () => {
  assert.equal(ipBreakdown("anonymized").label, "Top networks");
  assert.equal(ipBreakdown("full").label, "Top IPs");
  assert.equal(breakdownLabel("referer", ""), "Direct / none");
  assert.equal(breakdownLabel("browser", "__other__"), "Other");
  assert.equal(isContainerToolingUserAgent("docker/27.0.3 go/go1.22"), true);
  assert.equal(isContainerToolingUserAgent("Mozilla/5.0"), false);
});

test("a leaderboard row links to its resource's Analytics page; the query keeps the set filters", () => {
  assert.equal(appAnalyticsHref({ kind: "service", uuid: "s1", projectUuid: "p1", environmentUuid: "e1" }), "/project/p1/environment/e1/service/s1/analytics");
  assert.equal(appAnalyticsHref({ kind: null, uuid: "raw-key", projectUuid: null, environmentUuid: null }), null);
  assert.equal(trafficQuery("7d", "", ""), "range=7d");
  assert.equal(trafficQuery("24h", "srv", "app"), "range=24h&server=srv&app=app");
});
