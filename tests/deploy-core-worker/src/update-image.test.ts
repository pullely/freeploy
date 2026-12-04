// DP-238: UpdateResourceImage replayed against Coolify's own runs of it — fixtures/update-image/goldens.json, emitted by
// emit.php from cases.json (see its README). Each case's resource, scans and variables are built as the scan model
// loads them; the update runs over in-memory effects; what it refuses (word for word), the tag, the Compose overrides,
// the database image, the service's compose file and part images, the variables, the start pins, the deploys and the
// restarts must be Coolify's.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ImageUpdateRefused, updateResourceImage, updateResourceImageParts, type UpdateImageEffects, type VariableRow } from "@deploy-core-worker/image-scan/update-image";
import type { ApplicationModel, DatabaseModel, ImageScanRow, ScanData, ScanOwner, ScanServer, ServiceModel, ServicePartModel } from "@deploy-core-worker/image-scan/model";
import { forgetStartPins, putStartPin, startPinKey, type PinCache } from "@deploy-core-worker/image-scan/start-pin";
import { dumpYaml } from "@deploy-core-worker/compose/yaml";
import { PhpArray, type PhpValue } from "@deploy-core-worker/compose/php";
import { productName } from "./product-name.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (name: string): unknown => JSON.parse(readFileSync(resolve(HERE, "../fixtures/update-image", name), "utf8"));

interface Case {
  id: string;
  transferred?: boolean;
  app?: { buildPack: string; image: string | null; tag: string | null };
  compose?: { services: Record<string, string>; environment?: Record<string, Record<string, string>>; raw?: boolean; parsingVersion?: string; startCommand?: string };
  database?: { image: string };
  service?: { parts: Record<string, { image: string; compose?: string; database?: boolean }> };
  variables?: Record<string, string>;
  locked?: string[];
  scans: Array<{ owner: string; ref: string; entries: Array<Record<string, unknown>> }>;
  ref?: string;
  target?: string;
  parts?: Array<{ owner: string; ref: string }>;
  restart?: string;
}
type Golden = Record<string, unknown> & { thrown: string | null };

const CASES = (read("cases.json") as { runs: Case[] }).runs;
const GOLDENS = (read("goldens.json") as { now: string; runs: Record<string, Golden> }).runs;
const NOW = new Date("2026-11-20T10:11:12Z");

/** Yaml::dump($compose, 10, 2) of {services: {name: {image, environment?}}}. */
function composeOf(services: Record<string, string>, environment: Record<string, Record<string, string>> = {}): string {
  const entries = new PhpArray<PhpValue>();
  for (const [name, image] of Object.entries(services)) {
    const service = new PhpArray<PhpValue>().set("image", image);
    if (environment[name]) service.set("environment", PhpArray.from<PhpValue>(Object.entries(environment[name]!)));
    entries.set(name, service);
  }
  return dumpYaml(new PhpArray<PhpValue>().set("services", entries), 10, 2);
}

function world(c: Case) {
  const server: ScanServer = { id: 1, uuid: "srv0000000000000000000001", name: "main-server", isImageScanEnabled: true, serverMetadata: c.transferred ? { transfer: { status: "transferred" } } : null };
  const variables = new Map<string, VariableRow & { key: string }>();
  let nextVariable = 1;
  for (const [key, value] of Object.entries(c.variables ?? {})) variables.set(key, { id: nextVariable++, key, value, isShownOnce: (c.locked ?? []).includes(key) });
  const values = () => new Map([...variables].map(([k, v]) => [k, v.value]));
  const owners: Record<string, ScanOwner> = {};
  let resource: ApplicationModel | DatabaseModel | ServiceModel;
  if (c.app || c.compose) {
    const app: ApplicationModel = {
      kind: "application", morphClass: "App\\Models\\Application", id: 1, uuid: "app0000000000000000000001", name: "app",
      buildPack: c.app?.buildPack ?? "dockercompose", dockerRegistryImageName: c.app?.image ?? null, dockerRegistryImageTag: c.app?.tag ?? null, dockerfile: null, dockerCompose: null,
      dockerComposeRaw: c.compose ? composeOf(c.compose.services, c.compose.environment) : null, dockerComposeImageOverrides: null, composeParsingVersion: c.compose?.parsingVersion ?? "5",
      dockerComposeCustomBuildCommand: null, dockerComposeCustomStartCommand: c.compose?.startCommand ?? null, settings: { isImageScanEnabled: true, isRawComposeDeploymentEnabled: c.compose?.raw === true },
      destinationServer: server, environment: null, variables: values(),
    };
    resource = owners.app = app;
  } else if (c.database) {
    const db: DatabaseModel = { kind: "database", morphClass: "App\\Models\\StandalonePostgresql", id: 1, uuid: "pg00000000000000000000001", name: "pg", engine: "postgresql", image: c.database.image, destinationServer: server, environment: null };
    resource = owners.database = db;
  } else {
    const parts = Object.entries(c.service!.parts);
    const service: ServiceModel = {
      kind: "service", morphClass: "App\\Models\\Service", id: 1, uuid: "svc0000000000000000000001", name: "svc", destinationServer: server, server, environment: null, applications: [], databases: [], variables: values(),
      dockerComposeRaw: composeOf(Object.fromEntries(parts.map(([name, p]) => [name, p.compose ?? p.image]))),
    };
    parts.forEach(([name, p], i) => {
      const part: ServicePartModel = { kind: p.database ? "serviceDatabase" : "serviceApplication", morphClass: p.database ? "App\\Models\\ServiceDatabase" : "App\\Models\\ServiceApplication", id: i + 1, uuid: `part${i + 1}`, name, humanName: null, image: p.image, excludeFromStatus: false, serviceId: 1, service };
      (p.database ? service.databases : service.applications).push(part);
      owners[name] = part;
    });
    resource = service;
  }
  const scans: ImageScanRow[] = c.scans.map((s, i) => ({
    id: i + 1, uuid: `scan${i + 1}`, serverId: 1, imageId: "sha256:" + "c".repeat(64), repoDigest: "sha256:" + "a".repeat(64), resourceType: owners[s.owner]!.morphClass, resourceId: owners[s.owner]!.id,
    imageRef: s.ref, deploymentQueueId: null, status: "completed", errorCode: null, errorContext: null, summary: {}, findings: [],
    candidates: { status: "ok", entries: s.entries.map((e) => ({ digest: null, fixed_ids: [], ...e })) } as never, baseImageRef: null, buildsImage: false, isBaseline: false, grypeDbBuiltAt: null, scannedAt: NOW,
  }));
  const data: ScanData = { now: NOW, scans, deployments: new Map(), latestFinishedCommit: new Map(), ignores: [], policies: [], servers: new Map([[1, server]]), owners: new Map() };
  const cache = new Map<string, unknown>();
  const pinCache: PinCache = {
    cacheGet: async (key) => cache.get(key) ?? null,
    cachePut: async (key, value) => void cache.set(key, value),
    cacheAdd: async () => true,
    cacheForget: async (key) => void cache.delete(key),
  };
  const state = { deployments: 0, restarts: 0 };
  const fail = () => {
    state.restarts++;
    if (c.restart === "throw") throw new Error("ssh: connect to host failed");
    return c.restart === undefined || c.restart === "ok" ? null : c.restart;
  };
  const fx: UpdateImageEffects = {
    setApplicationTag: async (a, tag) => void (a.dockerRegistryImageTag = tag),
    setComposeOverrides: async (a, overrides) => void (a.dockerComposeImageOverrides = overrides),
    setDatabaseImage: async (d, image) => void (d.image = image),
    setServiceCompose: async (s, raw) => void (s.dockerComposeRaw = raw),
    setPartImage: async (p, image) => void (p.image = image),
    findVariable: async (_r, key) => variables.get(key) ?? null,
    updateVariable: async (_r, v, value) => void (variables.get((v as VariableRow & { key: string }).key)!.value = value),
    createVariable: async (_r, key, value) => {
      const row = { id: nextVariable++, key, value, isShownOnce: false };
      variables.set(key, row);
      return row;
    },
    deleteVariable: async (_r, v) => void variables.delete((v as VariableRow & { key: string }).key),
    putPin: (owner, ref, digest) => putStartPin(pinCache, owner, ref, digest),
    forgetPins: (owner) => forgetStartPins(pinCache, owner),
    deploy: async () => (state.deployments++, { status: "queued" }),
    restartDatabase: async () => fail(),
    restartService: async () => void fail(),
    serviceStartRunning: async () => false,
  };
  return { resource, owners, data, fx, state, variables, pins: () => cache.get(startPinKey(resource)) ?? [] };
}

describe("UpdateResourceImage (Coolify's PHP)", () => {
  it.each(CASES.map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const golden = GOLDENS[id]!;
    const w = world(c);
    let thrown: string | null = null;
    try {
      if (c.parts !== undefined) await updateResourceImageParts(w.resource as ServiceModel, c.parts.map((p) => ({ owner: w.owners[p.owner]!, ref: p.ref })), w.data, w.fx);
      else await updateResourceImage(c.target ? w.owners[c.target]! : w.resource, c.ref!, w.data, w.fx);
    } catch (e) {
      if (!(e instanceof ImageUpdateRefused)) throw e;
      thrown = `ImageUpdateRefused: ${e.message}`;
    }
    expect(thrown).toBe(productName(golden.thrown));
    expect(w.state.restarts).toBe(golden.restarts);
    expect(w.pins()).toEqual(golden.pins);
    const vars = Object.fromEntries([...w.variables].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v.value]));
    const r = w.resource;
    if (r.kind === "application") {
      expect({ tag: r.dockerRegistryImageTag, overrides: r.dockerComposeImageOverrides ?? null, deployments: w.state.deployments }).toEqual({ tag: golden.tag, overrides: golden.overrides, deployments: golden.deployments });
      // A new app's hooks add build variables in Coolify (NIXPACKS_*); the update's own are compared.
      if (c.compose) expect(vars).toEqual(Array.isArray(golden.variables) ? {} : golden.variables);
    } else if (r.kind === "database") expect(r.image).toBe(golden.image);
    else {
      expect(r.dockerComposeRaw).toBe(golden.compose);
      expect(Object.fromEntries(Object.entries(w.owners).map(([name, o]) => [name, (o as ServicePartModel).image]))).toEqual(golden.images);
      expect(vars).toEqual(Array.isArray(golden.variables) ? {} : golden.variables);
    }
  });
});
