import type { Env } from "./env.js";
import { appendTimingsToResponse, createTimings } from "@saas/contracts/timing";
import { runWithTimingSink } from "@saas/db/hyperdrive";
import { route } from "./router.js";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // DP-274: the database's connect, transactions and queries, and the worker's total, after the handler's own
    // Server-Timing entries; the caller records them under its prefix for this hop.
    const timings = createTimings();
    const started = Date.now();
    const response = await runWithTimingSink(timings, () => route(request, env));
    timings.add("worker_total", Date.now() - started);
    return appendTimingsToResponse(response, timings, (r) => new Response(r.body, r));
  },
} satisfies ExportedHandler<Env>;

// perf(db): the per-request DB client is deliberate, not an oversight.
// Cross-request socket reuse is forbidden on Workers — a module-scoped pool
// fails with "Cannot perform I/O on behalf of a different request", and when
// it was tried it broke membership (500) and billing (flaky 503) on stage.
// It is also unnecessary: Hyperdrive pools the upstream connection, so this
// client talks to a local socket. Do not retry without a stage canary.
// See specs/epics/saas-performance/risks-and-open-questions.md.
// fix(db): members list batched role lookup uses a scalar IN-list (was ANY($array), which 500'd under fetch_types:false).
