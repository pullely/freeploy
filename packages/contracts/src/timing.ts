// Server-Timing observability helper (PERF4 / task 0133).
//
// A tiny, dependency-free phase timer used to make per-hop and per-query cost
// measurable in production. Each hot-path worker builds a `Timings`, records its
// phases (auth, authz, db, …), and emits both a `Server-Timing` response header
// and a structured timing log line. api-edge measures its own edge phases and
// appends them to the downstream worker's header so a single response carries
// the end-to-end breakdown.
//
// No secrets/PII: phase names are static labels and values are durations only.

export interface PhaseTiming {
  name: string;
  durationMs: number;
  description?: string;
}

export interface Timings {
  /** Start a phase; returns a function that records its elapsed duration. */
  start(name: string, description?: string): () => void;
  /** Time an async function under a phase name. */
  measure<T>(name: string, fn: () => Promise<T>, description?: string): Promise<T>;
  /** Record a precomputed duration (e.g. parsed from a downstream header). */
  add(name: string, durationMs: number, description?: string): void;
  /** All recorded phases, in insertion order. */
  phases(): PhaseTiming[];
  /** Render the `Server-Timing` header value (empty string if no phases). */
  header(): string;
  /** Flat `{ phase: ms }` snapshot for structured logging. */
  toJSON(): Record<string, number>;
}

// DP-274: room for every hop's entries (api-edge's, identity's, the gate's, deploy-core's with membership's and
// its database round trips).
const MAX_PHASES = 100;

function sanitizeName(name: string): string {
  // Server-Timing names are tokens; keep them header-safe and label-only.
  const cleaned = name.replace(/[^A-Za-z0-9_]/g, "_");
  return cleaned.length > 0 ? cleaned : "phase";
}

function roundMs(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round(ms * 1000) / 1000;
}

export function createTimings(now: () => number = () => Date.now()): Timings {
  const recorded: PhaseTiming[] = [];
  const seen = new Map<string, number>();

  function record(name: string, durationMs: number, description?: string): void {
    if (recorded.length >= MAX_PHASES) return;
    // DP-274: a name recorded again (a second transaction, a second binding call) gets `_2`, `_3`, … so that every
    // entry stays readable on its own in the header and in the log line.
    const base = sanitizeName(name);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const phase: PhaseTiming = { name: count === 1 ? base : `${base}_${count}`, durationMs: roundMs(durationMs) };
    if (description) phase.description = description;
    recorded.push(phase);
  }

  return {
    start(name, description) {
      const startedAt = now();
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        record(name, now() - startedAt, description);
      };
    },
    async measure(name, fn, description) {
      const startedAt = now();
      try {
        return await fn();
      } finally {
        record(name, now() - startedAt, description);
      }
    },
    add(name, durationMs, description) {
      record(name, durationMs, description);
    },
    phases() {
      return recorded.map((p) => ({ ...p }));
    },
    header() {
      return recorded
        .map((p) => {
          const parts = [p.name, `dur=${p.durationMs}`];
          if (p.description) {
            // desc must be a quoted-string; strip quotes/backslashes defensively.
            parts.push(`desc="${p.description.replace(/["\\]/g, "")}"`);
          }
          return parts.join(";");
        })
        .join(", ");
    },
    toJSON() {
      const out: Record<string, number> = {};
      for (const p of recorded) out[p.name] = p.durationMs;
      return out;
    },
  };
}

/** Parse the numeric `dur=` of a named metric from a `Server-Timing` header. */
export function parseServerTimingDuration(header: string | null, name: string): number | null {
  if (!header) return null;
  const target = sanitizeName(name);
  for (const metric of header.split(",")) {
    const segments = metric.split(";").map((s) => s.trim());
    const metricName = segments[0];
    if (metricName !== target) continue;
    for (const seg of segments.slice(1)) {
      const m = /^dur=(-?\d+(?:\.\d+)?)$/.exec(seg);
      if (m) return Number(m[1]);
    }
  }
  return null;
}

/** DP-274: every `name;dur=…` metric of a `Server-Timing` header, in order (a metric without a duration is skipped). */
export function parseServerTiming(header: string | null): Array<{ name: string; durationMs: number }> {
  if (!header) return [];
  const out: Array<{ name: string; durationMs: number }> = [];
  for (const metric of header.split(",")) {
    const segments = metric.split(";").map((s) => s.trim());
    const name = segments[0];
    if (!name) continue;
    for (const seg of segments.slice(1)) {
      const m = /^dur=(-?\d+(?:\.\d+)?)$/.exec(seg);
      if (m) {
        out.push({ name, durationMs: Number(m[1]) });
        break;
      }
    }
  }
  return out;
}

/** Where a phase can be recorded: a `Timings`, or a request's timing sink (@saas/db/hyperdrive's). */
export interface TimingSink {
  add(name: string, durationMs: number): void;
}

/**
 * DP-274: a downstream hop's own `Server-Timing` entries (a service binding's answer), recorded under `prefix` — so
 * one response shows what each hop spent, e.g. identity's `total` as `idn_total`. Names and durations only; the
 * descriptions are dropped.
 */
export function importServerTiming(sink: TimingSink | undefined, header: string | null, prefix: string): void {
  if (!sink) return;
  for (const { name, durationMs } of parseServerTiming(header)) sink.add(`${prefix}${name}`, durationMs);
}

/**
 * DP-274: append `timings`' phases to a response's `Server-Timing` (after the ones already there). A response whose
 * headers cannot change (a service binding's answer passed on) is copied first with `copy` (`(r) => new Response(r.body,
 * r)`); a WebSocket upgrade is left as it is.
 */
export function appendTimingsToResponse<R extends ResponseLike>(response: R, timings: Timings, copy: (response: R) => R): R {
  const addition = timings.header();
  if (!addition || response.status === 101) return response;
  const value = appendServerTiming(response.headers.get("Server-Timing"), addition);
  try {
    response.headers.set("Server-Timing", value);
    return response;
  } catch {
    const copied = copy(response);
    copied.headers.set("Server-Timing", value);
    return copied;
  }
}

/** The part of a fetch Response appendTimingsToResponse uses (this package has no DOM types). */
export interface ResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null; set(name: string, value: string): void };
}

/** Append additional `Server-Timing` metrics to an existing header value. */
export function appendServerTiming(existing: string | null, addition: string): string {
  if (!addition) return existing ?? "";
  if (!existing) return addition;
  return `${existing}, ${addition}`;
}

/**
 * Sampling gate for the structured timing LOG line (PERF14 cost guard).
 *
 * The `Server-Timing` *header* is always emitted (free, per-response). The
 * structured `console.log` line, by contrast, is what hits Workers Logs
 * ingestion — at ~2–3 lines per request across the worker chain it is a real,
 * traffic-scaling cost. This gate keeps the log volume bounded while never
 * dropping a signal that matters: it ALWAYS emits when any recorded phase is
 * slow (so regressions are never sampled away), and otherwise emits at `rate`
 * (0..1, default 1-in-10). `random` is injectable for tests.
 */
export function shouldEmitTimingLog(
  phases: Record<string, number>,
  opts?: { rate?: number; slowMs?: number; random?: () => number },
): boolean {
  const slowMs = opts?.slowMs ?? 1000;
  for (const v of Object.values(phases)) {
    if (v >= slowMs) return true;
  }
  const rate = opts?.rate ?? 0.1;
  const r = (opts?.random ?? Math.random)();
  return r < rate;
}
