import postgres from "postgres";
import { currentTimingSink, type TimingSink } from "./timing.js";

/** DP-274: run one round trip, its duration recorded under `name` in `sink` (when the request has one). */
async function timedQuery<R>(sink: TimingSink | undefined, name: string, run: () => PromiseLike<R>): Promise<R> {
  if (!sink) return await run();
  const started = Date.now();
  try {
    return await run();
  } finally {
    sink.add(name, Date.now() - started);
  }
}

export interface SqlRow {
  [column: string]: unknown;
}

export interface SqlExecutorResult<T extends SqlRow = SqlRow> {
  rows: T[];
  rowCount: number;
}

export interface SqlExecutor {
  execute<T extends SqlRow = SqlRow>(
    text: string,
    params?: unknown[],
  ): Promise<SqlExecutorResult<T>>;
}

export interface TransactionOptions {
  /**
   * Statements without parameters run right after BEGIN, before fn's first query (DP-259). An executor that says
   * `supportsTransactionSetup` sends BEGIN, these and fn's first query in one flight (one round trip, where the
   * three separate statements of withOrg cost four); any other executor never sees this option.
   */
  setup?: readonly string[];
  /**
   * DP-259: a comment added to every query of the transaction (letters, digits, spaces and hyphens only), so two
   * transactions that differ only in their setup never send the same query text. Hyperdrive's query cache keys on
   * the text and its parameters, not on SET LOCAL ROLE or set_config: withOrg tags its queries with the org, and a
   * read that row-level security confines to one org could then never be answered with another org's cached rows.
   * (Hyperdrive is not expected to cache inside a transaction at all; this holds even if it did.)
   */
  tag?: string;
}

const TAG_RE = /^[A-Za-z0-9 -]{1,100}$/;

export interface TransactionalSqlExecutor extends SqlExecutor {
  transaction<T>(fn: (executor: SqlExecutor) => Promise<T>, options?: TransactionOptions): Promise<T>;
  /** True when transaction() runs `options.setup` (DP-259). Callers fall back to running the statements themselves. */
  readonly supportsTransactionSetup?: boolean;
}

export interface SqlExecutorFactory {
  create(binding: { connectionString: string }): SqlExecutor & { dispose(): Promise<void> };
}

/**
 * A Postgres array literal for a JS array parameter ('{"a","b"}', NULL for null). The client runs with
 * fetch_types: false, so postgres.js cannot serialize an array by its type and sends it as "a,b", which
 * Postgres rejects as a malformed array literal for `= ANY($1::text[])` (PGlite accepts it, so tests did
 * not see it). Nested arrays are written as nested literals.
 */
export function toPgArrayLiteral(values: readonly unknown[]): string {
  const item = (v: unknown): string => {
    if (v === null || v === undefined) return "NULL";
    if (Array.isArray(v)) return toPgArrayLiteral(v);
    const s = v instanceof Date ? v.toISOString() : String(v);
    return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  };
  return `{${values.map(item).join(",")}}`;
}

/** The parameters as postgres.js sends them: JS arrays as Postgres array literals. */
export function toPgParams(params: readonly unknown[] | undefined): never[] {
  return (params ?? []).map((p) => (Array.isArray(p) ? toPgArrayLiteral(p) : p)) as never[];
}

/**
 * The json/jsonb serializer postgres.js uses for a parameter Postgres describes as json or jsonb (a `$n::json`
 * cast, or a json column's INSERT/UPDATE value). postgres.js's own serializer is JSON.stringify(x), so the JSON
 * text every caller passes (JSON.stringify(value), the convention here, which PGlite stores as it is) reached
 * Postgres encoded twice: a JSON string holding the text (json_typeof 'string'), read back as a string, so a
 * server's proxy read as {} (DP-131). JSON text goes as it is; any other value is encoded once.
 */
export const serializeJsonParam = (x: unknown): string => (typeof x === "string" ? x : JSON.stringify(x));

/** postgres.js's `types` option: json and jsonb parameters through serializeJsonParam, parsed as postgres.js parses them. */
export const PG_JSON_TYPES = {
  json: { to: 114, from: [114, 3802], serialize: serializeJsonParam, parse: (x: string): unknown => JSON.parse(x) },
} as const;

/**
 * DP-259: a transaction whose setup statements go out pipelined with fn's first query, in one flight after BEGIN.
 * Awaited one by one, withOrg's two setup statements cost three round trips (set_config's parameter made postgres.js
 * describe it first); written without parameters and not awaited, they cost none of their own. (BEGIN stays its own
 * round trip: sql.begin() awaits it, and sql.reserve() — which would let it be pipelined too — never resolves on a
 * pool with no open connection in postgres.js 3.4, which is every request's first transaction.)
 *
 * Safety is Postgres's: the statements run in order on the transaction's one connection, so when one fails the
 * transaction is aborted and every later query of fn fails (25P02) — nothing of fn runs without the setup. sql.begin()
 * records the first failed query of the scope (the setup's, then) and rolls back with it, even when fn caught it.
 */
async function pipelinedTransaction<T>(sql: postgres.Sql, setup: readonly string[], fn: (executor: SqlExecutor) => Promise<T>, tag: string | undefined, began: () => void, sink: TimingSink | undefined): Promise<T> {
  const suffix = tag ? `\n/* ${tag} */` : "";
  return sql.begin(async (txSql) => {
    began();
    const opening = setup.map((text) => txSql.unsafe(text).execute());
    const txExecutor: SqlExecutor = {
      async execute<R extends SqlRow = SqlRow>(text: string, params?: unknown[]): Promise<SqlExecutorResult<R>> {
        const result = await timedQuery(sink, "db_tx_q", () => txSql.unsafe(text + suffix, toPgParams(params)));
        return { rows: result as unknown as R[], rowCount: result.length };
      },
    };
    const outcome = await fn(txExecutor).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    // The setup's own error, ahead of the 25P02 it caused in fn (sql.begin() then rolls back).
    const failed = (await Promise.allSettled(opening)).find((s): s is PromiseRejectedResult => s.status === "rejected");
    if (failed) throw failed.reason;
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }) as Promise<T>;
}

// NOTE: Per-request client. A module-scoped reuse pool was attempted (task 0134)
// but the Cloudflare Workers runtime rejects reusing a postgres client/socket
// opened in one request from another ("Cannot perform I/O on behalf of a
// different request"), which broke membership/billing on stage and the
// self-heal retry did not reliably recover. Reverted to per-request creation.
// Any future reuse attempt MUST be canary-verified on stage before rollout.
// DP-259 kept it that way: the I/O-context rule is the runtime's, and Hyperdrive's
// own pool (next to the database) is what saves the origin handshake — a client's
// connect only reaches Hyperdrive at the Worker's colo. The round trips saved are
// inside a request: withOrg's setup (pipelinedTransaction) and the auth caches.
export function createSqlExecutor(
  binding: { connectionString: string },
  clientFactory?: (connectionString: string) => postgres.Sql,
): TransactionalSqlExecutor & { dispose(): Promise<void> } {
  const factory =
    clientFactory ??
    ((cs: string) =>
      postgres(cs, {
        max: 5,
        fetch_types: false,
        prepare: true,
        types: PG_JSON_TYPES as never,
      }));

  const sql = factory(binding.connectionString);

  // DP-274: the client's first round trip carries its connect (to Hyperdrive at the colo, which keeps the pool to the
  // database): it is recorded as `db_connect`, every later one as what it is.
  let opened = false;
  const firstTrip = (name: string): string => {
    if (opened) return name;
    opened = true;
    return "db_connect";
  };

  return {
    async execute<T extends SqlRow = SqlRow>(
      text: string,
      params?: unknown[],
    ): Promise<SqlExecutorResult<T>> {
      const sink = currentTimingSink();
      const result = await timedQuery(sink, sink ? firstTrip("db_q") : "db_q", () => sql.unsafe(text, toPgParams(params)));
      return {
        rows: result as unknown as T[],
        rowCount: result.length,
      };
    },

    supportsTransactionSetup: true,

    async transaction<T>(fn: (executor: SqlExecutor) => Promise<T>, options?: TransactionOptions): Promise<T> {
      if (options?.tag !== undefined && !TAG_RE.test(options.tag)) throw new Error("a transaction tag is letters, digits, spaces and hyphens");
      // DP-274: `db_begin` (or `db_connect`) up to BEGIN's answer, `db_tx_q` per query, `db_tx` up to COMMIT's.
      const sink = currentTimingSink();
      const startedAt = Date.now();
      let beginLabel: string | null = sink ? firstTrip("db_begin") : null;
      const began = (): void => {
        if (sink && beginLabel) sink.add(beginLabel, Date.now() - startedAt);
        beginLabel = null;
      };
      const run = (): Promise<T> => {
        if ((options?.setup && options.setup.length > 0) || options?.tag) return pipelinedTransaction(sql, options.setup ?? [], fn, options.tag, began, sink);
        return sql.begin(async (txSql) => {
          began();
          const txExecutor: SqlExecutor = {
            async execute<R extends SqlRow = SqlRow>(
              text: string,
              params?: unknown[],
            ): Promise<SqlExecutorResult<R>> {
              const result = await timedQuery(sink, "db_tx_q", () => txSql.unsafe(text, toPgParams(params)));
              return {
                rows: result as unknown as R[],
                rowCount: result.length,
              };
            },
          };
          return fn(txExecutor);
        }) as Promise<T>;
      };
      if (!sink) return run();
      try {
        return await run();
      } finally {
        sink.add("db_tx", Date.now() - startedAt);
      }
    },

    async dispose(): Promise<void> {
      try {
        await sql.end({ timeout: 3 });
      } catch {
        // Disposal failure must not leak errors.
      }
    },
  };
}
