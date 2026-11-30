// Derived from coollabsio/coolify@91b7e3e:app/Models/ApplicationDeploymentQueue.php (addLogEntry) (Apache-2.0),
// modified.
//
// DP-137: the deployment log, written in batches. Coolify appends every line of a command's output to the stored log
// as it arrives: one query on a database next to the job. Freeploy's database is reached over Hyperdrive, where one
// addLogEntry() transaction (BEGIN, the org's role and id, the read under the row's lock, the write, COMMIT) took about
// two seconds on stage — and a deployment waited for each line: a `docker pull` of a few hundred progress lines alone
// took minutes. Here the entries wait in memory, in their order, and are written together (appendDeploymentLogs():
// one read and one write, the stored log the same as one by one) when `maxEntries` are waiting, `maxDelayMs` after the
// first of them, before any other write of the deployment (so a status is never stored before the lines that came
// before it), together with the cancellation check's read of the status, and when the step ends (`flush()`).
import type { NewDeploymentLogEntry, PendingDeploymentLogEntry } from "@saas/db/deploy";
import type { DeploymentStore } from "./engine.js";

/** Where the batches go: appendDeploymentLogs(), alone or with the deployment's status read in the same transaction. */
export interface DeploymentLogSink {
  appendLogs(deploymentId: string | number, entries: PendingDeploymentLogEntry[]): Promise<void>;
  appendLogsAndReadStatus(deploymentId: string | number, entries: PendingDeploymentLogEntry[]): Promise<string | null>;
}

export interface LogBufferOptions {
  /** A batch is written once this many entries wait. */
  maxEntries?: number;
  /** …or this long after the first of them arrived. */
  maxDelayMs?: number;
  /** setTimeout; a test passes its own. Answers how to cancel the timer. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

export const DEFAULT_LOG_BATCH = { maxEntries: 50, maxDelayMs: 2000 } as const;

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

export type BufferedDeploymentStore = DeploymentStore & {
  /** Writes what waits, and anything a timer's write failed with. */
  flush(): Promise<void>;
};

/** The store, with its appendLog() buffered and every other write after the waiting entries. */
export function bufferedDeploymentStore(store: DeploymentStore, sink: DeploymentLogSink, options: LogBufferOptions = {}): BufferedDeploymentStore {
  const maxEntries = options.maxEntries ?? DEFAULT_LOG_BATCH.maxEntries;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_LOG_BATCH.maxDelayMs;
  const schedule = options.schedule ?? defaultSchedule;
  // A store writes one deployment's log; the id is kept with the entries all the same.
  let waiting: Array<{ id: string | number; item: PendingDeploymentLogEntry }> = [];
  let cancelTimer: (() => void) | null = null;
  // Writes run one after the other, in the order they were asked for.
  let chain: Promise<unknown> = Promise.resolve();
  let failure: unknown = null;

  const take = (): Map<string | number, PendingDeploymentLogEntry[]> => {
    cancelTimer?.();
    cancelTimer = null;
    const byId = new Map<string | number, PendingDeploymentLogEntry[]>();
    for (const { id, item } of waiting) byId.set(id, [...(byId.get(id) ?? []), item]);
    waiting = [];
    return byId;
  };
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn);
    chain = run.catch(() => undefined);
    return run;
  };
  const rethrow = (): void => {
    if (failure === null) return;
    const e = failure;
    failure = null;
    throw e;
  };
  const flush = (): Promise<void> =>
    serial(async () => {
      rethrow();
      for (const [id, entries] of take()) await sink.appendLogs(id, entries);
    });

  const appendLog = async (id: string | number, entry: NewDeploymentLogEntry, hint: NewDeploymentLogEntry | null): Promise<void> => {
    rethrow();
    waiting.push({ id, item: { entry, hint } });
    if (waiting.length >= maxEntries) return flush();
    if (cancelTimer === null) {
      cancelTimer = schedule(() => {
        cancelTimer = null;
        flush().catch((e: unknown) => {
          failure = e;
        });
      }, maxDelayMs);
    }
  };

  // The cancellation check: what waits for this deployment is written in the same transaction as the status read.
  const status = (id: string | number): Promise<string | null> =>
    serial(async () => {
      rethrow();
      const byId = take();
      const own = byId.get(id) ?? [];
      byId.delete(id);
      for (const [other, entries] of byId) await sink.appendLogs(other, entries);
      return own.length > 0 ? sink.appendLogsAndReadStatus(id, own) : store.status(id);
    });

  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(store)) {
    wrapped[key] =
      typeof value === "function"
        ? async (...args: unknown[]) => {
            await flush();
            return (value as (...a: unknown[]) => unknown).apply(store, args);
          }
        : value;
  }
  return { ...(wrapped as unknown as DeploymentStore), appendLog, status, flush };
}
