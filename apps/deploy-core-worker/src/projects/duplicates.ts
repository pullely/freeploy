// DP-309: the never-started duplicates an earlier bug left in an environment, and their removal.
//
// Before DP-296, one click on Configure on the New Resource page sent two create requests: every service and every
// database was created twice, seconds apart, and the copy the user did not open stayed Exited, never started. This
// finds them and removes them through the delete path for a resource that never ran, which needs no server:
//
//   - a group is the environment's services of one template (service_type), or its databases of one engine, whose
//     created_at follow each other within DUPLICATE_WINDOW_SECONDS;
//   - in a group of two or more, one is kept: the first that was ever started, else the oldest;
//   - every other member that was never started is a candidate. A started member never is.
//
// "Never started": a database still 'exited' with no started_at and not public (DP-57's rule, deleteDatabaseNow());
// a service whose parts serviceHasRun() finds nothing of, and that serviceWasEverStarted() finds no start of.
// removeDuplicates() deletes exactly the uuids it is given, each of which must still be a candidate when it runs; the
// delete paths check again (deleteServiceNow() without a queue, deleteDatabaseNow()) and refuse a resource that ran.
import type { DeployDatabaseRow, DeployEnvironmentRow, DeployProjectRow, DeployServiceRow } from "@saas/db/deploy";
import { DELETE_DEFAULTS } from "../applications/danger.js";
import { deleteDatabaseNow, type DatabaseContext } from "../databases/service.js";
import { deleteServiceNow, type ServiceResourcesContext } from "../services/resources.js";

/** How close two creations of one template must be to count as the same click (DP-296's two requests). */
export const DUPLICATE_WINDOW_SECONDS = 10;

export const DUPLICATE_MESSAGES = {
  uuidsRequired: "Choose the duplicates to remove.",
  notACandidate: (name: string) => `${name} is no longer an unused duplicate. Nothing was removed.`,
  removed: (n: number) => `${n} unused duplicate ${n === 1 ? "resource" : "resources"} removed.`,
} as const;

/** One service or database of the environment, as the grouping reads it. */
export interface DuplicateEntry {
  kind: "service" | "database";
  uuid: string;
  name: string;
  /** The service's template (service_type) or the database's engine; null groups with nothing. */
  template: string | null;
  /** created_at in milliseconds; null groups with nothing. */
  createdAt: number | null;
  /** Whether it was ever started (or anything of it may be on a server). */
  started: boolean;
  /** The row's id, to order two creations within the same second. */
  id: number;
}

/** A never-started duplicate, with the resource it duplicates. */
export interface DuplicateCandidate {
  kind: "service" | "database";
  uuid: string;
  name: string;
  template: string;
  createdAt: string;
  duplicateOf: { uuid: string; name: string; started: boolean };
}

/** The candidates among an environment's services and databases, by the rule above; oldest first. */
export function neverStartedDuplicates(entries: readonly DuplicateEntry[], windowSeconds = DUPLICATE_WINDOW_SECONDS): DuplicateCandidate[] {
  const byTemplate = new Map<string, DuplicateEntry[]>();
  for (const e of entries) {
    if (e.template === null || e.template === "" || e.createdAt === null || !Number.isFinite(e.createdAt)) continue;
    const key = `${e.kind}:${e.template}`;
    byTemplate.set(key, [...(byTemplate.get(key) ?? []), e]);
  }
  const out: DuplicateCandidate[] = [];
  for (const list of byTemplate.values()) {
    const sorted = [...list].sort((a, b) => a.createdAt! - b.createdAt! || a.id - b.id);
    const groups: DuplicateEntry[][] = [];
    for (const e of sorted) {
      const group = groups[groups.length - 1];
      if (group && e.createdAt! - group[group.length - 1]!.createdAt! <= windowSeconds * 1000) group.push(e);
      else groups.push([e]);
    }
    for (const group of groups) {
      if (group.length < 2) continue;
      const kept = group.find((e) => e.started) ?? group[0]!;
      for (const e of group) {
        if (e === kept || e.started) continue;
        out.push({ kind: e.kind, uuid: e.uuid, name: e.name, template: e.template!, createdAt: new Date(e.createdAt!).toISOString(), duplicateOf: { uuid: kept.uuid, name: kept.name, started: kept.started } });
      }
    }
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

/** A TIMESTAMP(0) WITHOUT TIME ZONE as the database stores it (UTC), in milliseconds; null when absent or unreadable. */
export function createdAtMillis(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  const text = value.trim();
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text.replace(" ", "T") : `${text.replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** DP-57's rule for a database: nothing of it can be on a server. */
export const databaseNeverStarted = (row: Pick<DeployDatabaseRow, "status" | "started_at" | "is_public">): boolean =>
  String(row.status ?? "").startsWith("exited") && row.started_at === null && row.is_public !== true;

export interface DuplicateStore {
  findProject(uuid: string): Promise<DeployProjectRow | null>;
  findEnvironment(projectId: DeployProjectRow["id"], uuid: string): Promise<DeployEnvironmentRow | null>;
  services(environmentId: DeployEnvironmentRow["id"]): Promise<DeployServiceRow[]>;
  databases(environmentId: DeployEnvironmentRow["id"]): Promise<DeployDatabaseRow[]>;
  /** serviceHasRun() || serviceWasEverStarted() */
  serviceStarted(serviceId: DeployServiceRow["id"]): Promise<boolean>;
}

export interface DuplicateContext {
  store: DuplicateStore;
  /** The service delete path, without a job queue: a service that ran is refused (501). */
  service: ServiceResourcesContext;
  /** The database delete path. */
  database: DatabaseContext;
}

export class DuplicateError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The environment's candidates; null when the project or environment is not the org's. */
export async function findDuplicates(ctx: DuplicateContext, projectUuid: string, environmentUuid: string): Promise<{ candidates: DuplicateCandidate[]; windowSeconds: number } | null> {
  const project = await ctx.store.findProject(projectUuid);
  if (!project) return null;
  const environment = await ctx.store.findEnvironment(project.id, environmentUuid);
  if (!environment) return null;
  const entries: DuplicateEntry[] = [];
  for (const s of await ctx.store.services(environment.id)) {
    entries.push({ kind: "service", uuid: s.uuid, name: s.name, template: s.service_type ?? null, createdAt: createdAtMillis(s.created_at), started: await ctx.store.serviceStarted(s.id), id: Number(s.id) });
  }
  for (const d of await ctx.store.databases(environment.id)) {
    entries.push({ kind: "database", uuid: d.uuid, name: d.name, template: d.engine, createdAt: createdAtMillis(d.created_at), started: !databaseNeverStarted(d), id: Number(d.id) });
  }
  return { candidates: neverStartedDuplicates(entries), windowSeconds: DUPLICATE_WINDOW_SECONDS };
}

/** The uuids of a removal request: a non-empty list of strings, each once. */
export function validateDuplicateUuids(body: Record<string, unknown>): string[] | null {
  const uuids = body.uuids;
  if (!Array.isArray(uuids) || uuids.length === 0 || uuids.length > 100 || !uuids.every((u) => typeof u === "string" && /^[A-Za-z0-9-]{1,255}$/.test(u))) return null;
  return [...new Set(uuids as string[])];
}

/**
 * Removes exactly these duplicates: each must be a candidate now, else nothing is removed (409). Each goes through
 * its own delete path, which checks again that nothing of it can be on a server. Null when the project or
 * environment is not the org's. The caller runs this in one transaction, so a refusal leaves everything in place.
 */
export async function removeDuplicates(ctx: DuplicateContext, projectUuid: string, environmentUuid: string, uuids: readonly string[]): Promise<{ deleted: string[]; message: string } | null> {
  const found = await findDuplicates(ctx, projectUuid, environmentUuid);
  if (!found) return null;
  const byUuid = new Map(found.candidates.map((c) => [c.uuid, c]));
  for (const uuid of uuids) if (!byUuid.has(uuid)) throw new DuplicateError(DUPLICATE_MESSAGES.notACandidate(uuid), 409);
  for (const uuid of uuids) {
    const candidate = byUuid.get(uuid)!;
    const deleted = candidate.kind === "service" ? await deleteServiceNow(ctx.service, uuid) : await deleteDatabaseNow(ctx.database, uuid, DELETE_DEFAULTS);
    if (!deleted) throw new DuplicateError(DUPLICATE_MESSAGES.notACandidate(candidate.name), 409);
  }
  return { deleted: [...uuids], message: DUPLICATE_MESSAGES.removed(uuids.length) };
}
