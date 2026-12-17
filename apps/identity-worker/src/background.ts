// Work that must not hold up the response: the running request's
// ExecutionContext, kept per request (the same AsyncLocalStorage pattern as
// @saas/db's timing sink), so a handler can hand a promise to waitUntil
// without every route threading `ctx` through.
//
// The workers' type set has no Node modules; nodejs_compat provides this one at
// run time, and the tests run on Node. Typed by hand below, as @saas/db does.
// @ts-ignore -- node:async_hooks is untyped under @cloudflare/workers-types, typed under @types/node.
import { AsyncLocalStorage } from "node:async_hooks";

interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

interface Store {
  run<R>(ctx: WaitUntil, fn: () => R): R;
  getStore(): WaitUntil | undefined;
}

const store = new AsyncLocalStorage() as Store;

/** Run `fn` with `ctx` as the request's background scope. */
export function runWithBackground<T>(ctx: WaitUntil | undefined, fn: () => T): T {
  return ctx ? store.run(ctx, fn) : fn();
}

/**
 * Let `promise` finish after the response is sent. Its rejection is swallowed:
 * background work never fails the request. Outside a scope (tests, a caller
 * with no ExecutionContext) the promise still runs, just untracked.
 */
export function inBackground(promise: Promise<unknown>): void {
  const settled = promise.catch(() => undefined);
  store.getStore()?.waitUntil(settled);
}
