// The deploy schema at head on PGlite, for the tests whose subject is SQL (as tests/db/src/deploy-schema.ts builds it):
// every deploy migration of the manifest, in order, and PGlite as the executor withOrg() takes.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { manifest } from "@saas/db";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";

const MIGRATIONS = resolve(process.cwd(), "../../packages/db/src/migrations");

export async function deployDatabase(): Promise<PGlite> {
  const db = new PGlite();
  for (const m of manifest.migrations.filter((x) => x.context === "deploy")) await db.exec(readFileSync(resolve(MIGRATIONS, m.path), "utf8"));
  return db;
}

export function executor(db: PGlite): TransactionalSqlExecutor {
  const wrap = (q: { query: PGlite["query"] }): SqlExecutor => ({
    async execute(text, params) {
      const r = await q.query(text, params ?? []);
      return { rows: r.rows as never[], rowCount: r.rows.length };
    },
  });
  return { ...wrap(db), transaction: (fn) => db.transaction((tx) => fn(wrap(tx as never))) };
}
