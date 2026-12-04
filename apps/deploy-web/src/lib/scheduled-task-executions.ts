// DP-300: when the scheduled task dialog's Executions read the task again — Coolify's
// scheduled-task/executions.blade.php polls (wire:poll) while an execution is running. "Execute now" dispatches a
// Workflow that inserts the execution row a moment later, so after a click the list is also read until a new
// execution has appeared and finished, or AWAIT_MS has passed. Pure, so it is tested in Node.

export interface ExecutionLike {
  id: string;
  status: string;
}

/** How often the dialog reads the task while it polls (ms). */
export const POLL_MS = 3000;
/** How long after "Execute now" the dialog waits for the new execution to appear and finish (ms). */
export const AWAIT_MS = 120_000;

/** A request to wait for the execution "Execute now" started: the ids listed at the click, and when it was. */
export interface AwaitedRun {
  known: ReadonlySet<string>;
  since: number;
}

export function awaitRun(executions: readonly ExecutionLike[], now: number): AwaitedRun {
  return { known: new Set(executions.map((e) => e.id)), since: now };
}

export const hasRunning = (executions: readonly ExecutionLike[]) => executions.some((e) => e.status === "running");

/** Whether the awaited run is over: an execution not listed at the click has appeared and is no longer running, or time ran out. */
export function runSettled(awaited: AwaitedRun, executions: readonly ExecutionLike[], now: number): boolean {
  if (now - awaited.since >= AWAIT_MS) return true;
  return executions.some((e) => !awaited.known.has(e.id) && e.status !== "running");
}

/** Poll while an execution is running, or while a run started by "Execute now" has not settled. */
export function shouldPoll(executions: readonly ExecutionLike[], awaited: AwaitedRun | null, now: number): boolean {
  return hasRunning(executions) || (awaited !== null && !runSettled(awaited, executions, now));
}
