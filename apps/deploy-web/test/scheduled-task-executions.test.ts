// DP-300: the scheduled task dialog's Executions are read again after "Execute now" and while one is running, as
// Coolify's scheduled-task/executions.blade.php polls (wire:poll); polling stops when nothing is running.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AWAIT_MS, awaitRun, runSettled, shouldPoll } from "../src/lib/scheduled-task-executions.ts";

const done = { id: "1", status: "success" };

test("polls while an execution is running, not when none is", () => {
  assert.equal(shouldPoll([done], null, 0), false);
  assert.equal(shouldPoll([], null, 0), false);
  assert.equal(shouldPoll([{ id: "2", status: "running" }, done], null, 0), true);
});

test("after Execute now: polls until the new execution has appeared and finished, or the wait runs out", () => {
  const awaited = awaitRun([done], 1000);
  // The Workflow has not inserted the row yet.
  assert.equal(shouldPoll([done], awaited, 2000), true);
  // It is running.
  assert.equal(shouldPoll([{ id: "2", status: "running" }, done], awaited, 4000), true);
  // It finished: the list shows it (Success) and polling stops.
  assert.equal(runSettled(awaited, [{ id: "2", status: "success" }, done], 7000), true);
  assert.equal(shouldPoll([{ id: "2", status: "success" }, done], awaited, 7000), false);
  // No row ever came: polling stops after AWAIT_MS.
  assert.equal(shouldPoll([done], awaited, 1000 + AWAIT_MS), false);
});

test("the dialog lists the executions it reads again, not the ones it was opened with", () => {
  const page = readFileSync(new URL("../src/pages/ApplicationScheduledTasks.tsx", import.meta.url), "utf8");
  assert.match(page, /<Executions executions=\{executions\} \/>/);
  assert.doesNotMatch(page, /<Executions executions=\{page\.executions\} \/>/);
  // Execute now starts the wait and reads the task again; the timer is cleared on unmount.
  assert.match(page, /if \(path === "execute"\) \{\s*setAwaited\(awaitRun\(executions, Date\.now\(\)\)\);\s*void refresh\(\);/);
  assert.match(page, /return \(\) => window\.clearTimeout\(timer\);/);
  // Polling reads from the edge, never the GET cache.
  assert.match(page, /await fetchJson<TaskPage>\(base\)/);
});
