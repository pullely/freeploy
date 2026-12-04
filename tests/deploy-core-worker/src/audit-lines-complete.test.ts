/// <reference types="@cloudflare/workers-types" />
// DP-328: the rest of the audit lines — the field changes of /api/v1's updated lines (audit/api-lines.ts), a service
// database's backup lines, the tags a resource's Tags page and the shared variables the developer view create (one line
// per row), and Update image's line (audit/component-lines.ts) — each through the request wrapper and held to the
// golden Coolify's AuditEvent::attributesFor() printed for its context (fixtures/audit/goldens.json, emit.php's DP-328
// cases); the new state queries on the migrated schema (PGlite).
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { manifest } from "@saas/db";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { AuditContext } from "@deploy-core-worker/audit/audit-log";
import { readAuditState, resourceTagNames, type AuditStateQuery } from "@deploy-core-worker/audit/component-lines";
import { requestFields } from "@deploy-core-worker/audit/api-lines";
import { API_AUDIT_ROUTES, UI_AUDIT_ROUTES, withRequestAudit, type AuditLookupTable, type AuditRow } from "@deploy-core-worker/audit/request-audit";

type Golden = { event: string; context: Record<string, unknown> };
const goldens = (JSON.parse(readFileSync(join(process.cwd(), "fixtures", "audit", "goldens.json"), "utf8")) as { cases: Golden[] }).cases;
const DP328 = goldens.findIndex((g) => g.event === "api.application.updated" && "changed_fields" in g.context);
/** The DP-328 golden of an event (the `nth` when there are two). */
const golden = (event: string, nth = 0) => goldens.slice(DP328).filter((g) => g.event === event)[nth]!.context;

const APP = "app0000000000000000000001";
const DB = "db00000000000000000000001";
const SVC = "svc000000000000000000001";
const SRV = "srv000000000000000000001";
const SDB = "sdb000000000000000000001";
const BKP = "bkp0000000000000000000002";
const ROWS: Record<string, AuditRow> = {
  [APP]: { type: "application", name: "fixture-app" },
  [DB]: { type: "standalone_postgresql", name: "pg" },
  [SVC]: { type: "service", name: "plausible" },
  [SRV]: { type: "server", name: "my-server" },
  key000000000000000000001: { type: "private_key", name: "deploy key" },
  tok000000000000000000001: { type: "cloud_token", name: "Hetzner", provider: "hetzner" },
};
const FIELDS: Record<string, unknown> = { [`service_databases.name:${SDB}`]: "postgresql", "s3_storages.name:s3s0000000000000000000001": "backups" };

type Row = Record<string, unknown>;
interface Run {
  body?: unknown;
  before?: Record<string, Row>;
  after?: Record<string, Row | null>;
  status?: number;
  headers?: Record<string, string>;
}

async function written(api: boolean, method: string, path: string, answer: unknown, run: Run = {}) {
  const lines: Array<{ event: string; context: AuditContext }> = [];
  let ran = false;
  const states = async (_query: AuditStateQuery, key: string) => {
    const t = ran && run.after ? { ...run.before, ...run.after } : run.before;
    return t?.[key] ?? null;
  };
  await withRequestAudit(
    new Request(`https://x/${path}`, { method, ...(run.body !== undefined ? { body: JSON.stringify(run.body), headers: { "content-type": "application/json", ...(run.headers ?? {}) } } : { headers: run.headers ?? {} }) }),
    { routes: api ? API_AUDIT_ROUTES : UI_AUDIT_ROUTES, path: path.split("?")[0]!, orgId: "org_1", actor: { subjectId: "usr_1", subjectType: "user" }, requestId: "req_1" },
    async (_a, event, context) => (lines.push({ event, context }), true),
    async (_kind, uuid) => ROWS[uuid] ?? null,
    async () => ((ran = true), new Response(JSON.stringify(api ? answer : { data: answer }), { status: run.status ?? 200, headers: { "content-type": "application/json" } })),
    async (table: AuditLookupTable, column, _by, value) => FIELDS[`${table}.${column}:${value}`] ?? null,
    null,
    states,
  );
  return lines;
}

const strip = (c: AuditContext): AuditContext => Object.fromEntries(Object.entries(c).filter(([k]) => k !== "audit_changes"));
const app = { id: 1, uuid: APP, name: "old", fqdn: "https://a", is_static: false, http_basic_auth_password: "c1", created_at: "x", updated_at: "x", org_id: "o" };
const appSettings = { id: 1, application_id: 1, is_static: false, is_debug_enabled: false, updated_at: "x" };

describe("the API's updated lines name their changed fields (DP-328)", () => {
  it.each([
    // update_by_uuid(): the application's saved fields, then the settings' (an encrypted column's new ciphertext is not one).
    [
      "api.application.updated",
      `applications/${APP}`,
      { uuid: APP },
      {
        body: { name: "fixture-app", is_static: true },
        before: { [APP]: { application: app, settings: appSettings } },
        after: { [APP]: { application: { ...app, name: "fixture-app", http_basic_auth_password: "c2", updated_at: "y" }, settings: { ...appSettings, is_static: true, updated_at: "y" } } },
      },
    ],
    ["api.database.updated", `databases/${DB}`, { message: "Database updated." }, { body: { is_log_drain_enabled: true, health_check_enabled: true, postgres_conf: "x", name: "pg" } }],
    ["api.service.updated", `services/${SVC}`, { uuid: SVC }, { body: { docker_compose_raw: "x", name: "plausible", unknown: 1 } }],
    ["api.server.updated", `servers/${SRV}`, { uuid: SRV }, { body: { concurrent_builds: 2, port: 22, name: "my-server" } }],
    ["api.private_key.updated", "security/keys", { uuid: "key000000000000000000001" }, { body: { uuid: "key000000000000000000001", private_key: "-----BEGIN", name: "deploy key" } }],
    ["api.cloud_token.updated", "cloud-tokens/tok000000000000000000001", { uuid: "tok000000000000000000001" }, { body: { name: "Hetzner" } }],
    ["api.s3_storage.updated", "s3-storages/s3s0000000000000000000001", { uuid: "s3s0000000000000000000001" }, { body: { secret: "s", bucket: "b", name: "backups" } }],
    ["api.server.docker_cleanup.updated", `servers/${SRV}/docker-cleanup`, {}, { body: { delete_unused_volumes: true, docker_cleanup_frequency: "daily" } }],
  ] as const)("%s", async (event, path, answer, run) => {
    expect((await written(true, "PATCH", path, answer, run as Run)).map((l) => ({ event: l.event, context: strip(l.context) }))).toEqual([{ event, context: golden(event) }]);
  });

  it("an application update that changed nothing writes no line (update_by_uuid()'s `$changedFields !== []`)", async () => {
    const same = { before: { [APP]: { application: app, settings: appSettings } }, after: { [APP]: { application: { ...app, updated_at: "y" }, settings: { ...appSettings, updated_at: "y" } } } };
    expect(await written(true, "PATCH", `applications/${APP}`, { uuid: APP }, { body: { name: "old" }, ...same })).toEqual([]);
  });

  it("array_intersect(): the allowed fields present, in the allowed list's order, whatever their values", () => {
    expect(requestFields(["a", "b", "c"], { c: null, a: false, z: 1 })).toEqual(["a", "c"]);
  });
});

describe("a service database's backup lines (DP-328)", () => {
  const backup = { id: 9, uuid: BKP, enabled: true, save_s3: false, frequency: "daily", updated_at: "x", s3_storages: [] };
  it.each([
    ["ui.database.backup_schedule_created", "POST", `services/${SVC}/databases/${SDB}/backups`, { uuid: BKP }, { body: { frequency: "daily" }, before: {}, after: { [BKP]: backup } }],
    ["ui.database.backup_schedule_updated", "PATCH", `services/${SVC}/databases/${SDB}/backups/${BKP}`, {}, { body: { action: "toggleEnabled" }, before: { [BKP]: backup }, after: { [BKP]: { ...backup, enabled: false, updated_at: "y" } } }],
    ["ui.database.backup_started", "POST", `services/${SVC}/databases/${SDB}/backups/${BKP}`, { message: "Backup queued." }, {}],
    ["ui.database.backup_schedule_deleted", "DELETE", `services/${SVC}/databases/${SDB}/backups/${BKP}`, { deleted: true }, {}],
  ] as const)("%s", async (event, method, path, answer, run) => {
    expect(await written(false, method, path, answer, run as Run)).toEqual([{ event, context: golden(event) }]);
  });
});

describe("rows created several at a time: one created line each (DP-328)", () => {
  it("a resource's Tags page: each tag Tag::create() made, not the ones that existed", async () => {
    const existing = { id: 1, uuid: "tag0000000000000000000001", name: "production", org_id: "o" };
    const key = resourceTagNames({ newTags: "  production staging x web " })!;
    expect(JSON.parse(key)).toEqual(["production", "staging", "web"]);
    const lines = await written(false, "POST", `applications/${APP}/tags`, { tags: [] }, {
      body: { newTags: "  production staging x web " },
      before: { [key]: { rows: [existing] } },
      after: { [key]: { rows: [existing, { id: 2, uuid: "tag0000000000000000000002", name: "staging" }, { id: 3, uuid: "tag0000000000000000000003", name: "web" }] } },
    });
    expect(lines.map((l) => ({ event: l.event, context: strip(l.context) }))).toEqual([
      { event: "ui.tag.created", context: golden("ui.tag.created", 0) },
      { event: "ui.tag.created", context: golden("ui.tag.created", 1) },
    ]);
    expect(await written(false, "POST", `services/${SVC}/tags`, {}, { body: { newTags: "production" }, before: { '["production"]': { rows: [existing] } }, after: { '["production"]': { rows: [existing] } } })).toEqual([]);
  });

  it("the shared variables' developer view: each variable it created", async () => {
    const old = { id: 4, key: "OLD", value: "c1", type: "project" };
    const lines = await written(false, "POST", "shared-variables/project/prj1/bulk", { message: "ok" }, {
      body: { variables: "OLD=1\nAPI_URL=x\nLOG_LEVEL=debug" },
      before: { "project/prj1": { rows: [old] } },
      after: { "project/prj1": { rows: [old, { id: 5, key: "API_URL", value: "c2", type: "project" }, { id: 6, key: "LOG_LEVEL", value: "c3", type: "project" }] } },
    });
    expect(lines.map((l) => ({ event: l.event, context: strip(l.context) }))).toEqual([
      { event: "ui.shared_environment_variable.created", context: golden("ui.shared_environment_variable.created", 0) },
      { event: "ui.shared_environment_variable.created", context: golden("ui.shared_environment_variable.created", 1) },
    ]);
    // The encrypted value is never in the changes.
    expect(JSON.stringify(lines)).not.toContain("c2");
  });
});

describe("Update image's line (DP-328)", () => {
  const headers = { "x-actor-email": "dev@example.com" };
  it("is written when the update started, with the page's resource and each change", async () => {
    const one = { resourceType: "App\\Models\\Application", resourceUuid: APP, resourceName: "fixture-app", updatedUuids: [APP], changes: [{ old_ref: "nginx:1.27.3-alpine", new_ref: "nginx:1.27.4-alpine", kind: "patch" }] };
    expect(await written(false, "PATCH", `applications/${APP}/vulnerabilities`, { toasts: [], imageUpdated: one }, { body: { action: "updateImage" }, headers })).toEqual([{ event: "ui.image_scan.image_updated", context: golden("ui.image_scan.image_updated", 0) }]);
    const parts = {
      resourceType: "App\\Models\\Service",
      resourceUuid: SVC,
      resourceName: "n8n",
      updatedUuids: ["sap000000000000000000001", "sap000000000000000000002"],
      changes: [
        { old_ref: "n8nio/n8n:2.10.3", new_ref: "n8nio/n8n:2.10.4", kind: "patch" },
        { old_ref: "n8nio/runners:2.10.3", new_ref: "n8nio/runners:2.10.4", kind: "patch" },
      ],
    };
    expect(await written(false, "PATCH", `services/${SVC}/vulnerabilities`, { toasts: [], imageUpdated: parts }, { body: { action: "updateImages" }, headers })).toEqual([{ event: "ui.image_scan.image_updated", context: golden("ui.image_scan.image_updated", 1) }]);
  });

  it("writes nothing for a refusal toast or another action of the page", async () => {
    expect(await written(false, "PATCH", `applications/${APP}/vulnerabilities`, { toasts: [{ type: "error", message: "no" }] }, { body: { action: "updateImage" } })).toEqual([]);
    expect(await written(false, "PATCH", `applications/${APP}/vulnerabilities`, { toasts: [] }, { body: { action: "saveRule" } })).toEqual([]);
  });
});

describe("the DP-328 state queries on Freeploy's schema (PGlite, every deploy migration)", () => {
  const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const ORG = "00000000-0000-4000-8000-00000000000a";
  let pg: PGlite;
  const tx = (): SqlExecutor => ({ execute: async (text: string, params?: unknown[]) => ({ rows: (await pg.query(text, params ?? [])).rows as never[], rowCount: 0 }) }) as unknown as SqlExecutor;
  beforeAll(async () => {
    pg = new PGlite();
    for (const m of manifest.migrations.filter((x) => x.context === "deploy")) await pg.exec(readFileSync(resolve(REPO_ROOT, "packages/db/src/migrations", m.path), "utf8"));
  }, 120_000);
  afterAll(async () => pg?.close());

  it("reads tags by name, a scope's shared variables and an application with its settings", async () => {
    expect(await readAuditState(tx(), "tags_by_names", '["web"]')).toEqual({ rows: [] });
    await pg.query("INSERT INTO deploy.tags (uuid, name, org_id) VALUES ('tag0000000000000000000003', 'web', $1), ('tag0000000000000000000004', 'db', $1)", [ORG]);
    expect(((await readAuditState(tx(), "tags_by_names", '["web","api"]')) as { rows: Array<{ name: string }> }).rows.map((r) => r.name)).toEqual(["web"]);
    expect(await readAuditState(tx(), "tags_by_names", "not json")).toBeNull();

    await pg.query("INSERT INTO deploy.shared_environment_variables (key, value, type, org_id) VALUES ('API_URL', 'c1', 'team', $1)", [ORG]);
    expect(((await readAuditState(tx(), "shared_variables_by_scope", "team")) as { rows: Array<{ key: string }> }).rows.map((r) => r.key)).toEqual(["API_URL"]);
    expect(await readAuditState(tx(), "shared_variables_by_scope", "project/nope")).toEqual({ rows: [] });
    expect(await readAuditState(tx(), "shared_variables_by_scope", "galaxy/x")).toBeNull();

    expect(await readAuditState(tx(), "application_with_settings_by_uuid", APP)).toBeNull();
  });
});

