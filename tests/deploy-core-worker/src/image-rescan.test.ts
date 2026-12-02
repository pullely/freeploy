// DP-216: ImageRescanJob replayed against Coolify's own runs of it — fixtures/image-rescan/goldens.json, emitted by
// emit.php from cases.json (see its README): the per-server cron slot, the failed-day count over a sequence of days, and
// for each world (two servers, applications with previews, deployments and an additional destination, a service's parts,
// a database, scan rows) the running containers parsed from the `docker inspect` lines, the owner of each, the image refs
// each owner runs and the scan rows retention leaves. The world is made as the engine's models and rows; the dispatch from
// the cron tick runs over a fake Workflow.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RetentionScanRow, ServerToRescanRow } from "@saas/db/deploy";
import { MORPH, type ApplicationModel, type DatabaseModel, type ScanOwner, type ScanServer, type ServiceModel, type ServicePartModel } from "@deploy-core-worker/image-scan/model";
import {
  dispatchImageRescans,
  failedDays,
  imageRescanCron,
  isFailureNotified,
  markFailureNotified,
  parseRunningContainers,
  planRetention,
  recordRescanResult,
  resolveTargets,
  serverOwnersOf,
  type RescanListing,
  type RetentionApplication,
} from "@deploy-core-worker/image-scan/rescan-job";
import { targetOf } from "@deploy-core-worker/image-scan/scan-jobs";
import type { ScanStore } from "@deploy-core-worker/image-scan/scan-image";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (name: string): unknown => JSON.parse(readFileSync(resolve(HERE, "../fixtures/image-rescan", name), "utf8"));

interface AppCase {
  name: string;
  uuid: string;
  server?: string;
  additional?: boolean;
  previews?: number[];
  keep?: number;
  image?: string;
  build_pack?: string;
  deployments?: Array<{ commit: string; minutes_ago: number; pr?: number; status?: string }>;
}
interface WorldCase {
  id: string;
  applications: AppCase[];
  services?: Array<{ name: string; uuid: string; applications?: Array<{ name: string; uuid: string }>; databases?: Array<{ name: string; uuid: string }> }>;
  databases?: Array<{ name: string; uuid: string }>;
  scans?: Array<{ uuid: string; owner: string; image: string; ref: string; minutes_ago: number; deployment?: number; server?: string }>;
  containers: Array<string | { image: string; ref?: string; labels: Record<string, unknown> }>;
  listing?: string;
  pad?: number;
  retention_disabled?: boolean;
}
interface Cases {
  cron: number[];
  failures: Array<{ id: string; steps: Array<[string, string]> }>;
  worlds: WorldCase[];
}
interface Goldens {
  now: string;
  cron: Record<string, string>;
  failures: Record<string, Array<{ state: unknown; failedDays: number; notified: boolean }>>;
  worlds: Record<
    string,
    {
      listed: { count: number; truncated: boolean; labels: Array<{ id: string; ref: string; labels: Record<string, string> }> | null } | null;
      targets?: Array<{ image: string; owners: Array<[string, string]> }>;
      runningRefs?: Record<string, string[]> | [];
      kept?: string[];
    }
  >;
}

const CASES = read("cases.json") as Cases;
const GOLDENS = read("goldens.json") as Goldens;
const SERVERS: Record<string, ScanServer> = {
  main: { id: 1, uuid: "s1mainserveruuid0000000", name: "main", isImageScanEnabled: true, serverMetadata: null },
  other: { id: 2, uuid: "s1otherserveruuid0000000", name: "other", isImageScanEnabled: true, serverMetadata: null },
};

/** The world's owners as the engine's models, by the case's names. */
function models(c: WorldCase): { resources: Array<ApplicationModel | ServiceModel | DatabaseModel>; byName: Map<string, ScanOwner>; additional: number[]; previews: Array<{ application_id: number; pull_request_id: number }> } {
  const byName = new Map<string, ScanOwner>();
  const resources: Array<ApplicationModel | ServiceModel | DatabaseModel> = [];
  const additional: number[] = [];
  const previews: Array<{ application_id: number; pull_request_id: number }> = [];
  let id = 0;
  for (const a of c.applications) {
    const app: ApplicationModel = {
      kind: "application",
      morphClass: MORPH.application,
      id: ++id,
      uuid: a.uuid,
      name: a.name,
      buildPack: a.build_pack ?? "dockerfile",
      dockerRegistryImageName: a.image ?? null,
      dockerRegistryImageTag: null,
      dockerfile: null,
      dockerCompose: null,
      dockerComposeRaw: null,
      dockerComposeImageOverrides: null,
      composeParsingVersion: null,
      dockerComposeCustomBuildCommand: null,
      dockerComposeCustomStartCommand: null,
      settings: { isImageScanEnabled: true, isRawComposeDeploymentEnabled: false },
      destinationServer: SERVERS[a.server ?? "main"]!,
      environment: null,
      variables: new Map(),
    };
    if (a.additional) additional.push(app.id);
    for (const pr of a.previews ?? []) previews.push({ application_id: app.id, pull_request_id: pr });
    resources.push(app);
    byName.set(a.name, app);
  }
  for (const s of c.services ?? []) {
    const service: ServiceModel = { kind: "service", morphClass: MORPH.service, id: ++id, uuid: s.uuid, name: s.name, destinationServer: SERVERS.main!, server: SERVERS.main!, environment: null, applications: [], databases: [], variables: new Map() };
    const part = (kind: ServicePartModel["kind"], p: { name: string; uuid: string }): ServicePartModel => {
      const m: ServicePartModel = { kind, morphClass: kind === "serviceApplication" ? MORPH.serviceApplication : MORPH.serviceDatabase, id: ++id, uuid: p.uuid, name: p.name, humanName: null, image: null, excludeFromStatus: false, serviceId: service.id, service };
      byName.set(`${s.name}/${p.name}`, m);
      return m;
    };
    service.applications = (s.applications ?? []).map((p) => part("serviceApplication", p));
    service.databases = (s.databases ?? []).map((p) => part("serviceDatabase", p));
    resources.push(service);
  }
  for (const d of c.databases ?? []) {
    const database: DatabaseModel = { kind: "database", morphClass: "App\\Models\\StandalonePostgresql", id: ++id, uuid: d.uuid, name: d.name, engine: "postgresql", image: "postgres:16", destinationServer: SERVERS.main!, environment: null };
    resources.push(database);
    byName.set(d.name, database);
  }
  return { resources, byName, additional, previews };
}

/** The output of the `docker inspect` batch, as emit.php writes it. */
function listingOf(c: WorldCase): string {
  if (c.listing !== undefined) return c.listing;
  const lines = c.containers.map((x) => (typeof x === "string" ? x : JSON.stringify({ id: `sha256:${x.image.repeat(64)}`, ref: x.ref ?? "", labels: x.labels })));
  if (c.pad !== undefined) for (let i = 0; i < c.pad; i++) lines.push(lines[lines.length - 1]!);
  return `coolify-scan-exit containers 0\ncoolify-scan-payload\n${lines.join("\n")}`;
}

const nameOf = (byName: Map<string, ScanOwner>, owner: { morphClass: string; id: number }): string => [...byName].find(([, m]) => m.morphClass === owner.morphClass && m.id === owner.id)?.[0] ?? "?";

describe("ServerManagerJob::imageRescanCron (DP-216)", () => {
  it.each(CASES.cron)("server %i", (id) => {
    expect(imageRescanCron(id)).toBe(GOLDENS.cron[String(id)]);
  });
});

describe("ImageRescanJob's failed-day count (DP-216)", () => {
  it.each(CASES.failures)("$id", async (c) => {
    const cache = new Map<string, unknown>();
    const store = {
      cacheGet: async (key: string) => cache.get(key) ?? null,
      cachePut: async (key: string, value: unknown) => void cache.set(key, JSON.parse(JSON.stringify(value))),
      cacheForget: async (key: string) => void cache.delete(key),
    } as unknown as ScanStore;
    const got = [];
    for (const [date, what] of c.steps) {
      const at = new Date(`${date.replace(" ", "T")}Z`);
      if (what === "notify") await markFailureNotified(store, 7);
      else await recordRescanResult(store, 7, what === "ok", at);
      const state = cache.get("image-rescan:failures:7") ?? null;
      got.push({ state, failedDays: failedDays(state), notified: isFailureNotified(state) });
    }
    expect(got).toEqual(GOLDENS.failures[c.id]);
  });
});

describe("ImageRescanJob's running containers, their owners and retention (DP-216)", () => {
  it.each(CASES.worlds)("$id", (c) => {
    const golden = GOLDENS.worlds[c.id]!;
    const parsed = parseRunningContainers(listingOf(c));
    expect(parsed === null ? null : { count: parsed.containers.length, truncated: parsed.truncated, labels: parsed.containers.length > 50 ? null : parsed.containers }).toEqual(golden.listed);
    if (parsed === null || c.pad !== undefined) return;

    const w = models(c);
    const owners = serverOwnersOf(w.resources, SERVERS.main!.id, w.additional, w.previews);
    const resolved = resolveTargets(parsed.containers, owners);
    expect(resolved.targets.map((t) => ({ image: t.imageId, owners: t.owners.map((o) => [nameOf(w.byName, o.owner), o.ref]) }))).toEqual(golden.targets);
    const refs = Object.fromEntries(Object.entries(resolved.runningRefs).map(([key, list]) => [nameOf(w.byName, { morphClass: key.slice(0, key.lastIndexOf(":")), id: Number(key.slice(key.lastIndexOf(":") + 1)) }), list]));
    expect(refs).toEqual(Array.isArray(golden.runningRefs) ? {} : golden.runningRefs);

    // applyRetention(): the rows of this server in the order the store reads them.
    const scans = (c.scans ?? []).map((s, index) => ({ ...s, id: index + 1 }));
    const rows: RetentionScanRow[] = scans
      .filter((s) => (s.server ?? "main") === "main")
      .map((s) => {
        const owner = w.byName.get(s.owner)!;
        const deployment = s.deployment === undefined ? undefined : c.applications.find((a) => a.name === s.owner)!.deployments![s.deployment]!;
        return { id: s.id, resource_type: owner.morphClass, resource_id: owner.id, image_id: `sha256:${s.image.repeat(64)}`, image_ref: s.ref, deployment_queue_id: s.deployment === undefined ? null : 100 + s.deployment, deployment_pull_request_id: deployment === undefined ? null : (deployment.pr ?? 0), minutes: s.minutes_ago };
      })
      .sort((a, b) => a.resource_type.localeCompare(b.resource_type) || a.resource_id - b.resource_id || a.minutes - b.minutes || b.id - a.id);
    const applications = new Map<number, RetentionApplication>();
    for (const a of c.applications) {
      const model = w.byName.get(a.name)!;
      const deployments = (a.deployments ?? []).map((d, i) => ({ ...d, id: 100 + i })).filter((d) => (d.pr ?? 0) === 0 && (d.status ?? "finished") === "finished");
      applications.set(model.id, {
        uuid: a.uuid,
        docker_registry_image_name: a.image ?? null,
        docker_images_to_keep: a.keep ?? 2,
        deployments: deployments.sort((x, y) => x.minutes_ago - y.minutes_ago || y.id - x.id).map((d) => ({ id: d.id, commit: d.commit })),
        previews: a.previews ?? [],
      });
    }
    const listed: Pick<RescanListing, "targets" | "runningRefs"> = {
      targets: resolved.targets.map((t) => ({ imageId: t.imageId, owners: t.owners.map((o) => ({ owner: targetOf(o.owner), imageRef: o.ref, scanEnabled: true, buildsImage: false })) })),
      runningRefs: resolved.runningRefs,
    };
    const deleted = new Set(planRetention(rows, listed, applications, c.retention_disabled === true));
    expect(scans.filter((s) => !deleted.has(s.id)).map((s) => s.uuid).sort()).toEqual(golden.kept);
  });
});

describe("the daily rescan's dispatch from the cron tick (DP-216)", () => {
  const server = (id: number, over: Partial<ServerToRescanRow> = {}): ServerToRescanRow => ({ id: String(id), uuid: `srv${id}`, org_id: "org", server_timezone: "UTC", can_run: true, ...over });

  it("starts a server's rescan once per occurrence of its slot, in its timezone, and none for a server that cannot run", async () => {
    const created: string[] = [];
    const workflow = {
      create: async (options: { id: string; params: unknown }) => {
        if (created.includes(options.id)) throw new Error("exists");
        created.push(options.id);
      },
    };
    // Server 61: 1 3 * * * — due at 03:01, within the catch-up window until 03:11.
    const servers = [server(61), server(62, { can_run: false }), server(121, { server_timezone: "Europe/Berlin" })];
    expect(await dispatchImageRescans(servers, workflow, new Date("2026-11-20T03:00:00Z"))).toEqual({ due: 0, dispatched: 0, failed: 0 });
    expect(await dispatchImageRescans(servers, workflow, new Date("2026-11-20T03:02:00Z"))).toEqual({ due: 2, dispatched: 2, failed: 0 });
    expect(await dispatchImageRescans(servers, workflow, new Date("2026-11-20T03:04:00Z"))).toEqual({ due: 2, dispatched: 0, failed: 2 });
    // Server 121: 1 4 * * * in Berlin (UTC+1) is 03:01 UTC.
    expect(created).toEqual([`image-rescan-srv61-${Date.parse("2026-11-20T03:01:00Z").toString(36)}`, `image-rescan-srv121-${Date.parse("2026-11-20T03:01:00Z").toString(36)}`]);
    expect(await dispatchImageRescans(servers, workflow, new Date("2026-11-20T03:20:00Z"))).toEqual({ due: 0, dispatched: 0, failed: 0 });
  });
});
