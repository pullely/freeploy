// DP-172: the runtime log viewer's lines as Coolify's resources/js/runtime-logs.js reads them — the timestamp and the
// source of a merged stream, the level, what a streaming poll adds, the --since argument, the filters, the saved text —
// and the Logs pages' routes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  capLines,
  createTimestampFormatter,
  filterLogLines,
  getLogLevel,
  MAX_CLIENT_LOG_LINES,
  newLinesSince,
  parseLogLines,
  readLogFilters,
  sinceArgument,
  visibleText,
  DEFAULT_LOG_FILTERS,
} from "../src/lib/runtime-logs.ts";
import { pageFor } from "../src/routes.ts";

const ids = () => {
  let n = 0;
  return () => ++n;
};

test("parseLogLines(): timestamp, source and level; blank lines dropped", () => {
  const lines = parseLogLines("2026-11-20T10:00:01.5Z GET / 200\n\n  \nweb 1\t2026-11-20T10:00:02Z level=error boom\nplain text", ids());
  assert.deepEqual(
    lines.map((l) => [l.ts, l.source, l.text, l.level]),
    [
      ["2026-11-20T10:00:01.5Z", "", "GET / 200", "info"],
      ["2026-11-20T10:00:02Z", "web 1", "level=error boom", "error"],
      ["", "", "plain text", "info"],
    ],
  );
  assert.ok(Object.isFrozen(lines[0]));
});

test("getLogLevel(): the declared level wins over keywords", () => {
  assert.equal(getLogLevel("info ... 0 error events"), "info");
  assert.equal(getLogLevel("level=debug err=eof"), "debug");
  assert.equal(getLogLevel("[warn] disk"), "warning");
  assert.equal(getLogLevel("request failed"), "error");
  assert.equal(getLogLevel("hello"), "info");
});

test("newLinesSince(): what a --since poll returns again at the boundary is dropped, per source", () => {
  const next = ids();
  const existing = parseLogLines("2026-11-20T10:00:01Z a\n2026-11-20T10:00:02Z b\n2026-11-20T10:00:02Z b", next);
  const incoming = parseLogLines("2026-11-20T10:00:02Z b\n2026-11-20T10:00:02Z b\n2026-11-20T10:00:02Z b\n2026-11-20T10:00:03Z c", next);
  assert.deepEqual(newLinesSince(existing, incoming).map((l) => l.text), ["b", "c"]);
  const merged = parseLogLines("x\t2026-11-20T10:00:01Z one\ny\t2026-11-20T10:00:05Z two", next);
  const polled = parseLogLines("x\t2026-11-20T10:00:01Z one\nx\t2026-11-20T10:00:06Z three\ny\t2026-11-20T10:00:05Z two\ny\t2026-11-20T10:00:04Z old", next);
  assert.deepEqual(newLinesSince(merged, polled).map((l) => `${l.source}:${l.text}`), ["x:three"]);
});

test("sinceArgument(): the last timestamp, or each source's for a merged stream", () => {
  assert.equal(sinceArgument([]), null);
  assert.equal(sinceArgument(parseLogLines("2026-11-20T10:00:01Z a\nno time", ids())), "2026-11-20T10:00:01Z");
  assert.deepEqual(sinceArgument(parseLogLines("x\t2026-11-20T10:00:01Z a\ny\t2026-11-20T10:00:03Z b\nx\t2026-11-20T10:00:02Z c", ids())), { x: "2026-11-20T10:00:02Z", y: "2026-11-20T10:00:03Z" });
});

test("filters: saved levels, search over source and text", () => {
  assert.deepEqual(readLogFilters("not json"), DEFAULT_LOG_FILTERS);
  assert.deepEqual(readLogFilters('{"error":false,"info":"x"}'), { ...DEFAULT_LOG_FILTERS, error: false });
  const lines = parseLogLines("web\t2026-11-20T10:00:01Z error: boom\ndb\t2026-11-20T10:00:02Z ready", ids());
  assert.deepEqual(filterLogLines(lines, { ...DEFAULT_LOG_FILTERS, error: false }, "").map((l) => l.text), ["ready"]);
  assert.deepEqual(filterLogLines(lines, DEFAULT_LOG_FILTERS, " WEB ").map((l) => l.text), ["error: boom"]);
});

test("visibleText(): the time in the server's zone when shown, the source when several", () => {
  const format = createTimestampFormatter("Europe/Berlin");
  assert.equal(format("2025-12-04T10:48:39.123Z"), "2025-Dec-04 11:48:39");
  assert.equal(createTimestampFormatter("Not/AZone")("2025-12-04T10:48:39Z"), "2025-Dec-04 10:48:39");
  const lines = parseLogLines("web\t2026-11-20T10:00:01Z a\ndb\t2026-11-20T10:00:02Z b", ids());
  assert.equal(visibleText(lines, true, createTimestampFormatter("UTC")), "web | 2026-Nov-20 10:00:01 a\ndb | 2026-Nov-20 10:00:02 b");
  assert.equal(visibleText(lines.slice(0, 1), false, format), "a");
});

test("capLines(): the newest 50,000", () => {
  const many = parseLogLines(Array.from({ length: MAX_CLIENT_LOG_LINES + 2 }, (_, i) => `l${i}`).join("\n"), ids());
  const capped = capLines(many);
  assert.equal(capped.length, MAX_CLIENT_LOG_LINES);
  assert.equal(capped[0]!.text, "l2");
});

test("the Logs pages' routes", () => {
  assert.equal(pageFor("/project/p/environment/e/application/a/logs"), "project.application.logs");
  assert.equal(pageFor("/project/p/environment/e/database/d/logs/"), "project.database.logs");
  assert.equal(pageFor("/project/p/environment/e/service/s/logs"), "project.service.logs");
});

// DP-298: the lines are Coolify's plain log lines (timestamp, then the text), not the three-column explorer grid
// (timestamp, [level], text) that app.css lays out for a [data-log-line] — the markup has no level, so the grid left a
// stray "[]" in the second column, pushed the text to the third and cut long lines off. The lines' container opts into
// the text view, which drops the level column and wraps.
test("the Logs and proxy Logs pages lay their lines out as the wrapping text view", () => {
  for (const page of ["RuntimeLogs.tsx", "ServerProxy.tsx"]) {
    const markup = readFileSync(new URL(`../src/pages/${page}`, import.meta.url), "utf8");
    assert.match(markup, /<div id="logs" className="runtime-log-text-view [^"]*">/, page);
  }
  const css = readFileSync(new URL("../src/css/app.css", import.meta.url), "utf8");
  const rule = (selector: string) => {
    const at = css.indexOf(`${selector} {`);
    assert.ok(at >= 0, selector);
    return css.slice(at, css.indexOf("}", at));
  };
  assert.match(rule(".runtime-log-viewport .runtime-log-text-view [data-log-line]:not(.hidden)"), /display: flex;/);
  assert.match(css, /\.runtime-log-viewport \.runtime-log-text-view \[data-log-line\]::before,\n[^{]*\{\s*display: none;/);
  assert.match(rule(".runtime-log-viewport .runtime-log-text-view .runtime-log-message"), /white-space: pre-wrap;/);
  assert.match(rule(".runtime-log-viewport .runtime-log-text-view .runtime-log-message"), /overflow-wrap: anywhere;/);
});
