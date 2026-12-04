// DP-274: per-hop timing of a request, as `Server-Timing` entries.
//
// A worker opens a timing scope for each request (runWithTimingSink) with the `Timings` its response's
// `Server-Timing` is rendered from; code deep inside the request — the SQL executor's connect, transactions and
// queries, a service binding's call — records into it with recordTiming() without being handed it. Outside a scope
// (tests, crons, Workflows) nothing is recorded and nothing changes.
//
// Only names and durations are ever recorded: never an id, a token or a statement's text.
//
// The workers' type set has no Node modules; nodejs_compat (every worker's wrangler config) provides this one at run
// time, and the tests run on Node. Typed by hand below.
// @ts-ignore -- node:async_hooks is untyped under @cloudflare/workers-types, typed under @types/node.
import { AsyncLocalStorage } from "node:async_hooks";

/** Where a request's phases go (a `Timings` of @saas/contracts/timing fits). */
export interface TimingSink {
  add(name: string, durationMs: number): void;
}

interface SinkStore {
  run<R>(sink: TimingSink, fn: () => R): R;
  getStore(): TimingSink | undefined;
}

const sinkStore = new AsyncLocalStorage() as SinkStore;

/** Run fn with `sink` as the request's timing sink. */
export function runWithTimingSink<T>(sink: TimingSink, fn: () => T): T {
  return sinkStore.run(sink, fn);
}

/** The running request's timing sink, if it has one. */
export function currentTimingSink(): TimingSink | undefined {
  return sinkStore.getStore();
}

/** Record one phase in the running request's sink (nothing outside a scope). */
export function recordTiming(name: string, durationMs: number): void {
  sinkStore.getStore()?.add(name, durationMs);
}

/** Time fn under `name` in the running request's sink; fn runs as it is outside a scope. */
export async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const sink = sinkStore.getStore();
  if (!sink) return fn();
  const started = Date.now();
  try {
    return await fn();
  } finally {
    sink.add(name, Date.now() - started);
  }
}

/** A sink that records into `sink` with every name prefixed (a worker's own entries, e.g. deploy-core's `dc_`). */
export function prefixedSink(sink: TimingSink, prefix: string): TimingSink {
  return { add: (name, durationMs) => sink.add(`${prefix}${name}`, durationMs) };
}
