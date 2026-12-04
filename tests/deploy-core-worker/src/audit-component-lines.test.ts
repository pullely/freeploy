/// <reference types="@cloudflare/workers-types" />
// DP-317: the console's lines that a Livewire component writes itself — the server settings' changed fields, the
// previews, database backups and storage backups pages — decided from the row a route names, read before and after
// the request (audit/component-lines.ts); contexts held to Coolify's goldens (fixtures/audit/goldens.json,
// AuditEvent::attributesFor()).
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { manifest } from "@saas/db";
import type { AuditContext } from "@deploy-core-worker/audit/audit-log";
import { changedColumns, readAuditState, type AuditStateQuery } from "@deploy-core-worker/audit/component-lines";
import { UI_AUDIT_ROUTES, withRequestAudit, type AuditLookupTable, type AuditRow } from "@deploy-core-worker/audit/request-audit";
import type { SqlExecutor } from "@saas/db/hyperdrive";

type Golden = { event: string; context: Record<string, unknown> };
const goldens = (JSON.parse(readFileSync(join(process.cwd(), "fixtures", "audit", "goldens.json"), "utf8")) as { cases: Golden[] }).cases;
/** The DP-317 golden of an event (the `nth` when there are two). */
const golden = (event: string, nth = 0) => goldens.slice(goldens.findIndex((g) => g.event === "ui.server.docker_cleanup.updated")).filter((g) => g.event === event)[nth]!.context;

const APP = "app0000000000000000000001";
const SVC = "svc000000000000000000001";
const SRV = "srv000000000000000000001";
const DB = "db00000000000000000000001";
const BKP = "bkp0000000000000000000001";
const VBK = "vbk0000000000000000000001";
const ROWS: Record<string, AuditRow> = { [SRV]: { type: "server", name: "my-server" }, [APP]: { type: "application", name: "fixture-app" }, [DB]: { type: "standalone_postgresql", name: "pg" } };
const FIELDS: Record<string, unknown> = {
  [`applications.name:${APP}`]: "fixture-app",
  [`services.name:${SVC}`]: "fixture-svc",
  "scheduled_volume_backup_executions.uuid:7": "vbx0000000000000000000001",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify({ data: body }), { status, headers: { "content-type": "application/json" } });

type Row = Record<string, unknown>;
interface Run {
  body?: unknown;
  /** The state row before and after the request, by the query's key. */
  before?: Record<string, Row>;
  after?: Record<string, Row | null>;
  status?: number;
}

async function written(method: string, path: string, answer: unknown, run: Run = {}) {
  const lines: Array<{ event: string; context: AuditContext }> = [];
  const reads: string[] = [];
  let ran = false;
  const states = async (query: AuditStateQuery, key: string) => {
    reads.push(`${query}:${key}:${ran ? "after" : "before"}`);
    const t = ran && run.after ? { ...run.before, ...run.after } : run.before;
    return t?.[key] ?? null;
  };
  await withRequestAudit(
    new Request(`https://x/${path}`, { method, ...(run.body !== undefined ? { body: JSON.stringify(run.body), headers: { "content-type": "application/json" } } : {}) }),
    { routes: UI_AUDIT_ROUTES, path: path.split("?")[0]!, orgId: "org_1", actor: { subjectId: "usr_1", subjectType: "user" }, requestId: "req_1" },
    async (_a, event, context) => (lines.push({ event, context }), true),
    async (_kind, uuid) => ROWS[uuid] ?? null,
    async () => ((ran = true), json(answer, run.status ?? 200)),
    async (table: AuditLookupTable, column, _by, value) => FIELDS[`${table}.${column}:${value}`] ?? null,
    null,
    states,
  );
  return { lines, reads };
}

const settings = { id: 1, server_id: 1, force_docker_cleanup: true, docker_cleanup_frequency: "0 0 * * *", docker_cleanup_threshold: 80, delete_unused_volumes: false, is_metrics_enabled: false, sentinel_token: "c1", sentinel_custom_url: "http://a", is_sentinel_debug_enabled: false, sentinel_metrics_history_days: 7, updated_at: "x" };
const preview = { id: 5, pull_request_id: 12, docker_registry_image_tag: "v1", application_id: 1, fqdn: "https://pr-12.example.com" };
const dbBackup = { id: 3, uuid: BKP, enabled: true, save_s3: false, frequency: "0 0 * * *", database_id: 1, updated_at: "x", s3_storages: [1] };
const volBackup = { id: 4, uuid: VBK, frequency: "daily", enabled: true, save_s3: false, timeout: 3600, updated_at: "x", s3_storages: [], storage_uuid: "vol0000000000000000000001" };

describe("the lines components write themselves, through the request wrapper", () => {
  it.each([
    ["ui.server.docker_cleanup.updated", 0, "PATCH", `servers/${SRV}/docker-cleanup`, {}, { body: { instantSave: true }, before: { [SRV]: settings }, after: { [SRV]: { ...settings, docker_cleanup_frequency: "@daily", delete_unused_volumes: true, updated_at: "y" } } }],
    // Sentinel::submit() names its four fields whatever changed.
    ["ui.server.sentinel.updated", 0, "PATCH", `servers/${SRV}/sentinel`, {}, { body: { sentinelCustomUrl: "http://a" }, before: { [SRV]: settings }, after: { [SRV]: { ...settings, sentinel_token: "c2" } } }],
    ["ui.application.preview_created", 0, "POST", `applications/${APP}/previews`, {}, { body: { pullRequestId: 12, pullRequestHtmlUrl: "https://github.com/a/b/pull/12" }, before: {}, after: { [`${APP}/12`]: preview } }],
    ["ui.application.preview_updated", 0, "POST", `applications/${APP}/previews/12/deploy`, {}, { body: { dockerTag: "v2" }, before: { [`${APP}/12`]: preview }, after: { [`${APP}/12`]: { ...preview, docker_registry_image_tag: "v2" } } }],
    ["ui.application.preview_updated", 0, "PATCH", `applications/${APP}/previews/5/docker-tag`, {}, { body: { dockerTag: "v2" }, before: { "5": preview }, after: { "5": { ...preview, docker_registry_image_tag: "v2" } } }],
    ["ui.application.preview_stopped", 0, "POST", `applications/${APP}/previews/12/stop`, {}, {}],
    ["ui.application.preview_deleted", 0, "DELETE", `applications/${APP}/previews/12`, {}, {}],
    ["ui.database.backup_schedule_created", 0, "POST", `databases/${DB}/backups`, { uuid: BKP }, { body: { frequency: "daily" }, before: {}, after: { [BKP]: { ...dbBackup, frequency: "daily" } } }],
    ["ui.database.backup_schedule_updated", 0, "PATCH", `databases/${DB}/backups/${BKP}`, {}, { body: { frequency: "@hourly" }, before: { [BKP]: dbBackup }, after: { [BKP]: { ...dbBackup, frequency: "0 * * * *", s3_storages: [1, 2], updated_at: "y" } } }],
    ["ui.database.backup_started", 0, "POST", `databases/${DB}/backups/${BKP}`, { message: "Backup queued." }, {}],
    ["ui.database.backup_schedule_deleted", 0, "DELETE", `databases/${DB}/backups/${BKP}?delete_associated_backups_locally=true`, { deleted: true }, {}],
    ["ui.volume_backup.schedule_set", 0, "POST", `applications/${APP}/backups`, { backupUuid: VBK, created: true }, { body: { targetKey: "volume:7", frequency: "daily" }, before: {}, after: { "volume:7": volBackup } }],
    ["ui.volume_backup.schedule_set", 1, "PATCH", `services/${SVC}/storage-backups/${VBK}`, {}, { body: { action: "toggleEnabled" }, before: { [VBK]: volBackup }, after: { [VBK]: { ...volBackup, enabled: false, s3_storages: [3] } } }],
    ["ui.volume_backup.schedule_deleted", 0, "DELETE", `applications/${APP}/backups/${VBK}?delete_associated_backups_locally=1&delete_associated_backups_s3=0`, {}, { before: { [VBK]: volBackup }, after: { [VBK]: null } }],
    ["ui.volume_backup.started", 0, "POST", `applications/${APP}/backups/${VBK}/run`, { message: "Storage backup queued." }, {}],
    ["ui.volume_backup.recovery_retried", 0, "POST", `services/${SVC}/storage-backups/${VBK}/executions/7/retry`, { message: "Backup recovery queued." }, {}],
  ] as const)("%s (%#)", async (event, nth, method, path, answer, run) => {
    const { lines } = await written(method, path, answer, run as Run);
    expect(lines).toEqual([{ event, context: golden(event, nth) }]);
  });

  it("an instant save names only what it changed, and writes nothing when nothing changed (auditChangedFields() is empty)", async () => {
    const unchanged = { before: { [SRV]: settings }, after: { [SRV]: { ...settings, sentinel_token: "c2", updated_at: "y" } } };
    expect((await written("PATCH", `servers/${SRV}/sentinel`, {}, { body: { instantSave: true }, ...unchanged })).lines).toEqual([]);
    expect((await written("PATCH", `servers/${SRV}/docker-cleanup`, {}, unchanged)).lines).toEqual([]);
    const debug = await written("PATCH", `servers/${SRV}/sentinel`, {}, { body: { instantSave: true }, before: { [SRV]: settings }, after: { [SRV]: { ...settings, is_sentinel_debug_enabled: true, sentinel_token: "c2" } } });
    expect(debug.lines.map((l) => l.context.changed_fields)).toEqual([["is_sentinel_debug_enabled"]]);
    // Charts: the metrics settings and the toggle are Sentinel's line.
    const metrics = await written("PATCH", `servers/${SRV}/metrics`, {}, { before: { [SRV]: settings }, after: { [SRV]: { ...settings, sentinel_metrics_history_days: 30 } } });
    expect(metrics.lines).toEqual([{ event: "ui.server.sentinel.updated", context: { server_uuid: SRV, server_name: "my-server", changed_fields: ["sentinel_metrics_history_days"] } }]);
    expect((await written("POST", `servers/${SRV}/metrics/toggle`, {})).lines).toEqual([{ event: "ui.server.sentinel.updated", context: { server_uuid: SRV, server_name: "my-server", changed_fields: ["is_metrics_enabled"] } }]);
  });

  it("DP-323: TrafficAnalyticsSettings's lines — the save names its eight fields, the toggle what it stored", async () => {
    const ctx = { server_uuid: SRV, server_name: "my-server" };
    const saved = await written("PATCH", `servers/${SRV}/analytics`, {}, { before: { [SRV]: settings }, after: { [SRV]: { ...settings, traffic_topn: 60 } } });
    expect(saved.lines).toEqual([
      { event: "ui.server.traffic_analytics.updated", context: { ...ctx, changed_fields: ["traffic_topn", "traffic_sample_threshold", "traffic_retention_1h_days", "traffic_retention_1d_days", "is_geoip_enabled", "geoip_refresh_days", "geoip_maxmind_license_key", "traffic_ip_mode"] } },
    ]);
    const off = { ...settings, is_traffic_analytics_enabled: false };
    const on = { ...settings, is_traffic_analytics_enabled: true };
    expect((await written("POST", `servers/${SRV}/analytics/toggle`, {}, { before: { [SRV]: off }, after: { [SRV]: on } })).lines).toEqual([{ event: "ui.server.traffic_analytics.enabled", context: ctx }]);
    expect((await written("POST", `servers/${SRV}/analytics/toggle`, {}, { before: { [SRV]: on }, after: { [SRV]: off } })).lines).toEqual([{ event: "ui.server.traffic_analytics.disabled", context: ctx }]);
    expect((await written("POST", `servers/${SRV}/analytics/toggle`, {}, { before: { [SRV]: off }, after: { [SRV]: off } })).lines).toEqual([]);
  });

  it("a preview that existed with the same tag, an unchanged schedule and an existing storage backup's same frequency write nothing", async () => {
    const same = { before: { [`${APP}/12`]: preview }, after: { [`${APP}/12`]: preview } };
    expect((await written("POST", `applications/${APP}/previews`, {}, { body: { pullRequestId: 12 }, ...same })).lines).toEqual([]);
    expect((await written("POST", `applications/${APP}/previews/12/deploy`, {}, same)).lines).toEqual([]);
    expect((await written("PATCH", `databases/${DB}/backups/${BKP}`, {}, { before: { [BKP]: dbBackup }, after: { [BKP]: { ...dbBackup, updated_at: "y" } } })).lines).toEqual([]);
    const setAgain = await written("POST", `applications/${APP}/backups`, { backupUuid: VBK, created: false }, { body: { targetKey: "volume:7", frequency: "daily" }, before: { "volume:7": volBackup }, after: { "volume:7": volBackup } });
    expect(setAgain.lines).toEqual([]);
    const refrequency = await written("POST", `applications/${APP}/backups`, { backupUuid: VBK, created: false }, { body: { targetKey: "volume:7", frequency: "hourly" }, before: { "volume:7": volBackup }, after: { "volume:7": { ...volBackup, frequency: "hourly" } } });
    expect(refrequency.lines.map((l) => [l.context.created, l.context.changed_fields])).toEqual([[false, ["frequency"]]]);
  });

  it("reads the row before and after the request by the route's key; nothing for a refused request", async () => {
    const r = await written("PATCH", `databases/${DB}/backups/${BKP}`, {}, { before: { [BKP]: dbBackup }, after: { [BKP]: { ...dbBackup, enabled: false } } });
    expect(r.reads).toEqual([`database_backup_by_uuid:${BKP}:before`, `database_backup_by_uuid:${BKP}:after`]);
    expect(r.lines.map((l) => l.context.changed_fields)).toEqual([["enabled"]]);
    const created = await written("POST", `databases/${DB}/backups`, { uuid: BKP }, { before: {}, after: { [BKP]: dbBackup } });
    expect(created.reads).toEqual([`database_backup_by_uuid:${BKP}:after`]);
    const refused = await written("PATCH", `servers/${SRV}/docker-cleanup`, {}, { status: 422, before: { [SRV]: settings }, after: { [SRV]: { ...settings, force_docker_cleanup: false } } });
    expect(refused.lines).toEqual([]);
  });
});

describe("changedColumns() (auditChangedFields())", () => {
  it("the listed columns that differ, in the row's column order; values compared as Eloquent compares them", () => {
    const before = { frequency: "daily", enabled: true, timeout: 3600, retention_max_storage_s3: "0.0000000", s3_storages: [1] };
    expect(changedColumns(before, { ...before, timeout: "3600", enabled: false, s3_storages: [1, 2], frequency: "daily" }, ["s3_storages", "enabled", "timeout", "frequency"])).toEqual(["enabled", "s3_storages"]);
    expect(changedColumns(null, before, ["enabled"])).toEqual([]);
  });
});

describe("readAuditState(): one fixed query per state", () => {
  async function read(query: AuditStateQuery, key: string) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const tx = { execute: async (sql: string, params: unknown[]) => (calls.push({ sql, params }), { rows: [{ v: { id: 1 } }] }) } as unknown as SqlExecutor;
    const row = await readAuditState(tx, query, key);
    return { row, calls };
  }

  it("binds the key's parts; an ill-formed key reads nothing", async () => {
    expect((await read("application_preview_by_pull_request", `${APP}/12`)).calls[0]!.params).toEqual([APP, "12"]);
    expect((await read("application_preview_by_pull_request", APP)).calls).toEqual([]);
    expect((await read("application_preview_by_id", "x")).calls).toEqual([]);
    const target = await read("volume_backup_by_target", "directory:9");
    expect(target.calls[0]!.params).toEqual(["App\\Models\\LocalFileVolume", "9", "App\\Models\\LocalPersistentVolume"]);
    expect(target.calls[0]!.sql).toContain("AS s3_storages");
    expect((await read("volume_backup_by_target", "volume:0")).calls).toEqual([]);
    const server = await read("server_settings_by_server_uuid", SRV);
    expect([server.row, server.calls[0]!.params]).toEqual([{ id: 1 }, [SRV]]);
  });
});

describe("readAuditState() on Freeploy's schema (PGlite, every deploy migration)", () => {
  const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  let pg: PGlite;
  const tx = (): SqlExecutor => ({ execute: async (text: string, params?: unknown[]) => ({ rows: (await pg.query(text, params ?? [])).rows as never[], rowCount: 0 }) }) as unknown as SqlExecutor;
  beforeAll(async () => {
    pg = new PGlite();
    for (const m of manifest.migrations.filter((x) => x.context === "deploy")) await pg.exec(readFileSync(resolve(REPO_ROOT, "packages/db/src/migrations", m.path), "utf8"));
  }, 120_000);
  afterAll(async () => pg?.close());

  it.each([
    ["server_settings_by_server_uuid", SRV],
    ["application_preview_by_pull_request", `${APP}/12`],
    ["application_preview_by_id", "5"],
    ["database_backup_by_uuid", BKP],
    ["volume_backup_by_uuid", VBK],
    ["volume_backup_by_target", "volume:7"],
  ] as const)("%s runs (no such row: null)", async (query, key) => {
    expect(await readAuditState(tx(), query, key)).toBeNull();
  });

  it("a storage backup's row carries its S3 storages and its storage's uuid, after its own columns", async () => {
    const org = "00000000-0000-4000-8000-00000000000a";
    await pg.query("INSERT INTO deploy.local_persistent_volumes (id, uuid, name, mount_path, resource_type, resource_id, org_id) VALUES (7, $1, 'data', '/data', 'App\\Models\\Application', 1, $2)", ["vol0000000000000000000001", org]);
    await pg.query("INSERT INTO deploy.scheduled_volume_backups (id, uuid, backupable_type, backupable_id, frequency, org_id) VALUES (4, $1, $2, 7, 'daily', $3)", [VBK, "App\\Models\\LocalPersistentVolume", org]);
    const row = await readAuditState(tx(), "volume_backup_by_target", "volume:7");
    expect(row).toMatchObject({ uuid: VBK, frequency: "daily", s3_storages: [], storage_uuid: "vol0000000000000000000001" });
    expect(Object.keys(row!).slice(-2)).toEqual(["s3_storages", "storage_uuid"]);
    expect(await readAuditState(tx(), "volume_backup_by_uuid", VBK)).toMatchObject({ storage_uuid: "vol0000000000000000000001" });
  });
});
