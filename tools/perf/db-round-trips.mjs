#!/usr/bin/env node
// DP-259: how many database round trips the hot path's queries cost, and what that is in wall time at a given
// latency. A TCP proxy in front of a local Postgres delays every byte by half the round-trip time each way (what a
// Worker sees between its colo and the database behind Hyperdrive) and counts the client's flights: a flight is
// what the client sends after it last heard from the server, so a flight is one round trip it waited for.
//
//   pnpm --filter @saas/db build
//   node tools/perf/db-round-trips.mjs [--url postgres://tester:tester@localhost:5432/fp] [--rtt 40] [--runs 5]
//
// The scenarios are the queries of a console GET (/deploy/projects): the bearer's session lookup (identity-worker),
// the caller's role assignments (membership-worker), and the org's projects inside withOrg (deploy-core-worker).
// Nothing here holds a secret: the token hash is random and finds no session.
import net from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "../../packages/db/dist");

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const url = new URL(arg("url", "postgres://tester:tester@localhost:5432/fp"));
const rtt = Number(arg("rtt", "40"));
const runs = Number(arg("runs", "5"));

/** A delaying proxy; `stats()` gives the client's flights and bytes since the last `reset()`. */
function startProxy(target, oneWayMs) {
  let flights = 0;
  let lastFromServer = true;
  const server = net.createServer((client) => {
    const upstream = net.connect(target.port, target.host);
    lastFromServer = true;
    client.on("data", (chunk) => {
      if (lastFromServer) flights++;
      lastFromServer = false;
      setTimeout(() => upstream.write(chunk), oneWayMs);
    });
    upstream.on("data", (chunk) => {
      setTimeout(() => {
        lastFromServer = true;
        client.write(chunk);
      }, oneWayMs);
    });
    const close = () => setTimeout(() => (client.destroy(), upstream.destroy()), oneWayMs);
    client.on("close", close);
    upstream.on("close", close);
    client.on("error", () => {});
    upstream.on("error", () => {});
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: server.address().port,
        reset: () => (flights = 0),
        flights: () => flights,
        close: () => server.close(),
      }),
    ),
  );
}

const { createSqlExecutor } = await import(path.join(dist, "hyperdrive/index.js"));
const { withOrg, listProjectsWithCounts, listDashboardServers, orgHasPrivateKeys, listDashboardDeployments } = await import(path.join(dist, "deploy/index.js"));

const proxy = await startProxy({ host: url.hostname, port: Number(url.port || 5432) }, rtt / 2);
const proxied = new URL(url);
proxied.hostname = "127.0.0.1";
proxied.port = String(proxy.port);
const binding = { connectionString: proxied.toString() };

// An org with projects, if the database has one (any uuid works: RLS then shows nothing).
const direct = createSqlExecutor({ connectionString: url.toString() });
const orgRow = await direct.execute("SELECT org_id::text AS org_id FROM deploy.projects LIMIT 1").catch(() => ({ rows: [] }));
await direct.dispose();
const orgId = orgRow.rows[0]?.org_id ?? randomUUID();

const scenarios = {
  "connect + dispose": async (db) => {
    await db.execute("SELECT 1");
  },
  "identity: session by token hash": async (db) => {
    await db.execute(
      `SELECT s.id, s.expires_at, s.revoked_at, u.* FROM identity.sessions s JOIN identity.users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL`,
      [randomBytes(32).toString("hex")],
    );
  },
  "membership: role assignments": async (db) => {
    await db.execute(`SELECT * FROM membership.role_assignments WHERE org_id = $1 AND subject_id = $2 AND revoked_at IS NULL`, [orgId, "usr_0"]);
  },
  "deploy-core: withOrg + projects list": async (db) => {
    await withOrg(db, orgId, (tx) => listProjectsWithCounts(tx));
  },
  // The dashboard's five reads, one after another (before DP-263) and asked together (after).
  "deploy-core: dashboard, reads in series": async (db) => {
    await withOrg(db, orgId, async (tx) => {
      await listProjectsWithCounts(tx);
      await listDashboardServers(tx);
      await orgHasPrivateKeys(tx);
    });
    await withOrg(db, orgId, async (tx) => {
      await listDashboardDeployments(tx, true);
      await listDashboardDeployments(tx, false);
    });
  },
  "deploy-core: dashboard, reads together": async (db) => {
    await withOrg(db, orgId, (tx) => Promise.all([listProjectsWithCounts(tx), listDashboardServers(tx), orgHasPrivateKeys(tx)]));
    await withOrg(db, orgId, (tx) => Promise.all([listDashboardDeployments(tx, true), listDashboardDeployments(tx, false)]));
  },
};

const results = [];
for (const [name, run] of Object.entries(scenarios)) {
  const times = [];
  let flights = 0;
  for (let i = 0; i < runs; i++) {
    if (process.env.DEBUG) console.error(name, i);
    proxy.reset();
    const t0 = performance.now();
    const db = createSqlExecutor(binding);
    try {
      await run(db);
    } finally {
      await db.dispose();
    }
    times.push(performance.now() - t0);
    flights = proxy.flights();
  }
  times.sort((a, b) => a - b);
  results.push({ scenario: name, roundTrips: flights, medianMs: Math.round(times[Math.floor(times.length / 2)]) });
}
proxy.close();
console.log(`round-trip time ${rtt} ms, ${runs} runs each (connect included; the startup handshake is 2-3 trips here, at Hyperdrive's edge in production)`);
console.table(results);
process.exit(0);
