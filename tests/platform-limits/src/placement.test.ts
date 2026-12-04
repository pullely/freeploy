/**
 * DP-275: where the workers run.
 *
 * A Worker runs, by default, in the data centre that received the request. The workers that query Postgres on every
 * request (through Hyperdrive) make several round trips to the database per request, so each of those workers carries
 * a Placement Hint for the database's cloud region and runs next to it; api-edge stays at the edge, next to the
 * caller, so a request crosses the distance once (api-edge → the placed worker) instead of once per query.
 *
 * Structural assertions over the committed wrangler templates: the hint must name the region Supabase is provisioned
 * in (infra/terraform/supabase/component.yaml), so moving the database without moving the workers fails here.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(process.cwd(), "..", "..");
const APPS_DIR = join(REPO_ROOT, "apps");

interface WorkerConfig {
  app: string;
  config: Record<string, unknown>;
}

/** Strip full-line JSONC comments and the `@@wiring(...)@@` placeholders so the template parses as JSON. */
function parseTemplate(source: string): Record<string, unknown> {
  const withoutComments = source
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  return JSON.parse(withoutComments.replace(/@@[^@]+@@/g, "PLACEHOLDER")) as Record<string, unknown>;
}

function loadWorkerConfigs(): WorkerConfig[] {
  const configs: WorkerConfig[] = [];
  for (const app of readdirSync(APPS_DIR).sort()) {
    for (const name of ["wrangler.template.jsonc", "wrangler.jsonc"]) {
      const file = join(APPS_DIR, app, name);
      if (!existsSync(file)) continue;
      configs.push({ app, config: parseTemplate(readFileSync(file, "utf8")) });
      break;
    }
  }
  return configs;
}

const environmentsOf = (config: Record<string, unknown>): Record<string, Record<string, unknown>> =>
  (config.env as Record<string, Record<string, unknown>> | undefined) ?? {};

/** Whether the worker binds Hyperdrive (the platform database) at the top level or in any environment. */
function usesDatabase(config: Record<string, unknown>): boolean {
  const scopes = [config, ...Object.values(environmentsOf(config))];
  return scopes.some((s) => Array.isArray(s.hyperdrive) && (s.hyperdrive as unknown[]).length > 0);
}

/** The Supabase region the database is provisioned in (the component's `supabaseRegion` parameter). */
function supabaseRegion(): string {
  const source = readFileSync(join(REPO_ROOT, "infra/terraform/supabase/component.yaml"), "utf8");
  const match = /^\s*supabaseRegion:\s*([a-z0-9-]+)\s*$/m.exec(source);
  if (!match) throw new Error("supabaseRegion not found in infra/terraform/supabase/component.yaml");
  return match[1]!;
}

/** The worker at the edge: authenticates and routes, next to the caller. */
const EDGE_WORKERS = ["api-edge"];

const WORKERS = loadWorkerConfigs();

describe("placement next to the database (DP-275)", () => {
  const region = `aws:${supabaseRegion()}`;
  const placed = WORKERS.filter((w) => usesDatabase(w.config) && !EDGE_WORKERS.includes(w.app));

  it("finds the database's region and the workers that query it", () => {
    expect(region).toBe("aws:ap-southeast-1");
    expect(placed.map((w) => w.app)).toEqual(expect.arrayContaining(["deploy-core-worker", "identity-worker", "membership-worker"]));
  });

  it("places every worker that queries the database in the database's region, in every environment", () => {
    const offenders = placed
      .filter((w) => {
        const top = w.config.placement as Record<string, unknown> | undefined;
        const overridden = Object.values(environmentsOf(w.config)).some((env) => "placement" in env);
        return overridden || JSON.stringify(top) !== JSON.stringify({ region });
      })
      .map((w) => w.app);
    expect(offenders).toEqual([]);
  });

  it("keeps the edge at the edge", () => {
    for (const app of EDGE_WORKERS) {
      const w = WORKERS.find((x) => x.app === app)!;
      expect(w.config.placement).toBeUndefined();
      expect(Object.values(environmentsOf(w.config)).some((env) => "placement" in env)).toBe(false);
    }
  });

  it("places policy-worker with deploy-core-worker, its caller on every request (DP-278)", () => {
    const policy = WORKERS.find((w) => w.app === "policy-worker");
    expect(policy).toBeDefined();
    expect(policy!.config.placement).toEqual({ region });
  });

  it("uses a hint shape wrangler accepts: one of mode, region, host or hostname", () => {
    for (const w of WORKERS) {
      const p = w.config.placement as Record<string, unknown> | undefined;
      if (!p) continue;
      const keys = Object.keys(p).filter((k) => k !== "mode");
      expect([w.app, keys.length <= 1]).toEqual([w.app, true]);
      if ("region" in p) expect(p.region).toMatch(/^(aws|gcp|azure):[a-z0-9-]+$/);
    }
  });
});
