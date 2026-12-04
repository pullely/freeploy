// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Server/{Sentinel,Charts,DockerCleanup}.php (their
// ui.server.sentinel.updated and ui.server.docker_cleanup.updated), app/Livewire/Project/Application/Previews.php
// (auditPreviewEvent(), ui.application.preview_stopped), app/Livewire/Project/Database/{CreateScheduledBackup,
// BackupEdit}.php and app/Livewire/Concerns/ManagesDatabaseBackup.php (ui.database.backup_schedule_*, backup_started),
// app/Livewire/Project/{Application/Backup,Service/VolumeBackup}/Create.php and
// app/Livewire/Project/Shared/Storages/VolumeBackups.php (ui.volume_backup.*) and bootstrap/helpers/audit.php
// (auditChangedFields) (Apache-2.0), modified.
//
// DP-317: the console's lines that a Livewire component writes itself with its own changed fields, or only when it
// created a row. Coolify decides them inside the component (auditChangedFields() before the save, wasRecentlyCreated);
// here the request wrapper (request-audit.ts) reads the row a route names before and after the request (`state`,
// readAuditState() below: fixed queries, through withOrg()) and the route's `line` decides from both — the columns
// that differ are the ones the handler changed, so no handler is rewritten for its line. A pivot Coolify compares on
// its own (a backup's S3 storages) is read as one more column, `s3_storages`, after the row's own.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { FILE_VOLUME_MORPH_CLASS, PERSISTENT_VOLUME_MORPH_CLASS } from "@saas/db/deploy";
import type { AuditContext } from "./audit-log.js";
import type { AuditRoute } from "./request-audit.js";
import { sameValue, type AuditRowValues } from "./model-mutations.js";

/** The rows a route's line may compare, each read by one fixed query. */
export type AuditStateQuery =
  | "server_settings_by_server_uuid"
  | "application_preview_by_pull_request"
  | "application_preview_by_id"
  | "database_backup_by_uuid"
  | "volume_backup_by_uuid"
  | "volume_backup_by_target";

/** A storage backup's columns, its S3 storages and its storage's uuid (`morph`: the persistent volume's morph class). */
const volumeBackupColumns = (morph: string): string =>
  "b.*, (SELECT COALESCE(json_agg(p.s3_storage_id ORDER BY p.s3_storage_id), '[]'::json) FROM deploy.scheduled_volume_backup_s3_storage p WHERE p.scheduled_volume_backup_id = b.id) AS s3_storages, " +
  `CASE b.backupable_type WHEN ${morph} THEN (SELECT v.uuid FROM deploy.local_persistent_volumes v WHERE v.id = b.backupable_id) ELSE (SELECT f.uuid FROM deploy.local_file_volumes f WHERE f.id = b.backupable_id) END AS storage_uuid`;

/** One query per state: the org's row (row-level security), every column, and the pivot as `s3_storages`. */
function stateSql(query: AuditStateQuery): string {
  switch (query) {
    case "server_settings_by_server_uuid":
      return "SELECT row_to_json(t) AS v FROM deploy.server_settings t JOIN deploy.servers s ON s.id = t.server_id WHERE s.uuid = $1 LIMIT 1";
    case "application_preview_by_pull_request":
      return "SELECT row_to_json(t) AS v FROM deploy.application_previews t JOIN deploy.applications a ON a.id = t.application_id WHERE a.uuid = $1 AND t.pull_request_id = $2::int AND t.deleted_at IS NULL ORDER BY t.id LIMIT 1";
    case "application_preview_by_id":
      return "SELECT row_to_json(t) AS v FROM deploy.application_previews t WHERE t.id = $1::bigint AND t.deleted_at IS NULL LIMIT 1";
    case "database_backup_by_uuid":
      return `SELECT row_to_json(x) AS v FROM (SELECT b.*, (SELECT COALESCE(json_agg(p.s3_storage_id ORDER BY p.s3_storage_id), '[]'::json) FROM deploy.scheduled_database_backup_s3_storage p WHERE p.scheduled_database_backup_id = b.id) AS s3_storages FROM deploy.scheduled_database_backups b WHERE b.uuid = $1 LIMIT 1) x`;
    case "volume_backup_by_uuid":
      return `SELECT row_to_json(x) AS v FROM (SELECT ${volumeBackupColumns("$2")} FROM deploy.scheduled_volume_backups b WHERE b.uuid = $1 LIMIT 1) x`;
    case "volume_backup_by_target":
      return `SELECT row_to_json(x) AS v FROM (SELECT ${volumeBackupColumns("$3")} FROM deploy.scheduled_volume_backups b WHERE b.backupable_type = $1 AND b.backupable_id = $2::bigint ORDER BY b.id LIMIT 1) x`;
  }
}

/** The query's parameters from the route's key (`{application uuid}/{pull request}`, `volume:{id}`). */
function stateParams(query: AuditStateQuery, key: string): unknown[] | null {
  switch (query) {
    case "application_preview_by_pull_request": {
      const m = key.match(/^(.+)\/(\d{1,9})$/);
      return m ? [m[1], m[2]] : null;
    }
    case "application_preview_by_id":
      return /^\d{1,18}$/.test(key) ? [key] : null;
    case "volume_backup_by_uuid":
      return [key, PERSISTENT_VOLUME_MORPH_CLASS];
    case "volume_backup_by_target": {
      const m = key.match(/^(volume|directory):([1-9]\d{0,17})$/);
      return m ? [m[1] === "volume" ? PERSISTENT_VOLUME_MORPH_CLASS : FILE_VOLUME_MORPH_CLASS, m[2], PERSISTENT_VOLUME_MORPH_CLASS] : null;
    }
    default:
      return [key];
  }
}

/** One state row of the org, through withOrg() by the caller; null when there is none. */
export async function readAuditState(tx: SqlExecutor, query: AuditStateQuery, key: string): Promise<AuditRowValues | null> {
  const params = stateParams(query, key);
  if (!params) return null;
  const r = await tx.execute<{ v: AuditRowValues }>(stateSql(query), params);
  return r.rows[0]?.v ?? null;
}

/**
 * auditChangedFields(): the columns of `columns` whose value the request changed, in the row's column order (as
 * Eloquent's getDirty() lists them), the pivot's `s3_storages` last.
 */
export function changedColumns(before: AuditRowValues | null, after: AuditRowValues | null, columns: readonly string[]): string[] {
  if (!before || !after) return [];
  return Object.keys(after).filter((f) => columns.includes(f) && f in before && !sameValue(before[f], after[f]));
}

/** What a route's `state` decides: the line's event (when not the route's own) and more of its context; null: no line. */
export type AuditStateLine = { event?: string; context: AuditContext } | null;

const U = "([^/]+)";
const int = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*[+-]?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.trunc(n) : null;
};
const str = (v: unknown): string | null => (v === undefined || v === null ? null : String(v));
const flag = (v: string | null): boolean => v === "1" || v === "true";

// ------------------------------------------------------------------ servers: Docker cleanup, Sentinel, metrics

/** DockerCleanup::syncData(true): the settings it assigns. */
const DOCKER_CLEANUP_COLUMNS = ["force_docker_cleanup", "docker_cleanup_frequency", "docker_cleanup_threshold", "delete_unused_volumes", "delete_unused_networks", "disable_application_image_retention"];
/** Sentinel::syncData(true). The token is encrypted at rest, so its ciphertext is never compared (as DP-272's). */
const SENTINEL_COLUMNS = ["is_metrics_enabled", "sentinel_custom_url", "is_sentinel_debug_enabled"];
/** Sentinel::submit() names its four fields whatever changed. */
const SENTINEL_SUBMIT_FIELDS = ["is_metrics_enabled", "sentinel_token", "sentinel_custom_url", "is_sentinel_debug_enabled"];
/** Charts::saveMetricsSettings(). */
const METRICS_COLUMNS = ["sentinel_metrics_refresh_rate_seconds", "sentinel_metrics_history_days", "sentinel_push_interval_seconds"];
/** TrafficAnalyticsSettings::saveTrafficAnalyticsSettings()'s changed_fields. */
const TRAFFIC_ANALYTICS_FIELDS = ["traffic_topn", "traffic_sample_threshold", "traffic_retention_1h_days", "traffic_retention_1d_days", "is_geoip_enabled", "geoip_refresh_days", "geoip_maxmind_license_key", "traffic_ip_mode"];

const changedOrNothing = (fields: string[]): AuditStateLine => (fields.length ? { context: { changed_fields: fields } } : null);

const serverSettings = (section: string, event: string, columns: readonly string[], fixed?: (body: Record<string, unknown>) => string[] | null): AuditRoute => ({
  method: "PATCH",
  pattern: new RegExp(`^servers/${U}/${section}$`),
  event,
  kind: "server",
  uuid: 1,
  state: {
    query: "server_settings_by_server_uuid",
    key: (m) => decodeURIComponent(m[1]!),
    line: (before, after, { body }) => {
      const named = fixed?.(body);
      return named ? { context: { changed_fields: named } } : changedOrNothing(changedColumns(before, after, columns));
    },
  },
});

/** The server pages' lines with their changed fields (the server's uuid and name, as Coolify's auditContext()). */
const SERVER_ROUTES: AuditRoute[] = [
  serverSettings("docker-cleanup", "ui.server.docker_cleanup.updated", DOCKER_CLEANUP_COLUMNS),
  // submit() (no instantSave) names its four fields; instantSave() the ones it changed.
  serverSettings("sentinel", "ui.server.sentinel.updated", SENTINEL_COLUMNS, (body) => (body.instantSave === true ? null : SENTINEL_SUBMIT_FIELDS)),
  // Charts: "Metrics settings belong to Sentinel, so they use the same event as the Sentinel page and API."
  serverSettings("metrics", "ui.server.sentinel.updated", METRICS_COLUMNS),
  { method: "POST", pattern: new RegExp(`^servers/${U}/metrics/toggle$`), event: "ui.server.sentinel.updated", kind: "server", uuid: 1, extra: () => ({ changed_fields: ["is_metrics_enabled"] }) },
  // DP-323: TrafficAnalyticsSettings — saveTrafficAnalyticsSettings() names its eight fields whatever changed;
  // toggleTrafficAnalytics() writes `enabled` or `disabled` by what it stored.
  serverSettings("analytics", "ui.server.traffic_analytics.updated", [], () => TRAFFIC_ANALYTICS_FIELDS),
  {
    method: "POST",
    pattern: new RegExp(`^servers/${U}/analytics/toggle$`),
    event: "ui.server.traffic_analytics.enabled",
    kind: "server",
    uuid: 1,
    state: {
      query: "server_settings_by_server_uuid",
      key: (m) => decodeURIComponent(m[1]!),
      line: (before, after) => {
        if (!after || (before && sameValue(before.is_traffic_analytics_enabled, after.is_traffic_analytics_enabled))) return null;
        return after.is_traffic_analytics_enabled === true ? { context: {} } : { event: "ui.server.traffic_analytics.disabled", context: {} };
      },
    },
  },
];

// ------------------------------------------------------------------ an application's previews

/**
 * add(), add_and_deploy(), addDockerImagePreview() and deploy(): `preview_created` when the preview was created,
 * else `preview_updated` when its Docker image tag changed (saveDockerTagWithAudit()), else no line.
 */
const previewCreatedOrTagged = (before: AuditRowValues | null, after: AuditRowValues | null, pullRequestId: number | null): AuditStateLine => {
  if (!after || pullRequestId === null) return null;
  if (!before) return { context: { pull_request_id: pullRequestId } };
  return changedColumns(before, after, ["docker_registry_image_tag"]).length ? { event: "ui.application.preview_updated", context: { pull_request_id: pullRequestId, changed_fields: ["docker_registry_image_tag"] } } : null;
};

const addedPullRequest = (body: Record<string, unknown>): number | null => (body.manual === true ? int(body.manualPullRequestId) : int(body.pullRequestId));

/** auditPreviewEvent(): the application's uuid and name and the pull request (and the changed fields of an update). */
const PREVIEW_ROUTES: AuditRoute[] = [
  {
    method: "POST",
    pattern: new RegExp(`^applications/${U}/previews$`),
    event: "ui.application.preview_created",
    kind: "application",
    uuid: 1,
    state: {
      query: "application_preview_by_pull_request",
      key: (m, body) => ((pr) => (pr === null ? null : `${decodeURIComponent(m[1]!)}/${pr}`))(addedPullRequest(body)),
      line: (before, after, { body }) => previewCreatedOrTagged(before, after, addedPullRequest(body)),
    },
  },
  {
    method: "POST",
    pattern: new RegExp(`^applications/${U}/previews/(\\d{1,9})/deploy$`),
    event: "ui.application.preview_created",
    kind: "application",
    uuid: 1,
    state: {
      query: "application_preview_by_pull_request",
      key: (m) => `${decodeURIComponent(m[1]!)}/${m[2]}`,
      line: (before, after, { match }) => previewCreatedOrTagged(before, after, Number(match[2])),
    },
  },
  {
    method: "PATCH",
    pattern: new RegExp(`^applications/${U}/previews/(\\d{1,18})/docker-tag$`),
    event: "ui.application.preview_updated",
    kind: "application",
    uuid: 1,
    state: {
      query: "application_preview_by_id",
      key: (m) => m[2]!,
      line: (before, after) =>
        before && changedColumns(before, after, ["docker_registry_image_tag"]).length ? { context: { pull_request_id: int(before.pull_request_id), changed_fields: ["docker_registry_image_tag"] } } : null,
    },
  },
  { method: "POST", pattern: new RegExp(`^applications/${U}/previews/(\\d{1,9})/stop$`), event: "ui.application.preview_stopped", kind: "application", uuid: 1, extra: (m) => ({ pull_request_id: Number(m[2]) }) },
  { method: "DELETE", pattern: new RegExp(`^applications/${U}/previews/(\\d{1,9})$`), event: "ui.application.preview_deleted", kind: "application", uuid: 1, extra: (m) => ({ pull_request_id: Number(m[2]) }) },
];

// ------------------------------------------------------------------ a database's backups

/** BackupEdit::syncData(true): the schedule's settings (its S3 storages compared on their own). */
const DATABASE_BACKUP_COLUMNS = [
  "enabled",
  "frequency",
  "database_backup_retention_amount_locally",
  "database_backup_retention_days_locally",
  "database_backup_retention_max_storage_locally",
  "database_backup_retention_amount_s3",
  "database_backup_retention_days_s3",
  "database_backup_retention_max_storage_s3",
  "save_s3",
  "disable_local_backup",
  "databases_to_backup",
  "dump_all",
  "timeout",
  "missing_backup_notification_days",
  "s3_storages",
];

/** The standalone database's uuid and name (`database_uuid`, `database_name`) and the schedule's uuid. */
const DATABASE_BACKUP_ROUTES: AuditRoute[] = [
  {
    method: "POST",
    pattern: new RegExp(`^databases/${U}/backups$`),
    event: "ui.database.backup_schedule_created",
    kind: "database",
    uuid: 1,
    state: {
      query: "database_backup_by_uuid",
      key: () => null,
      keyAfter: (_m, _b, answer) => str(answer.uuid),
      line: (_before, after) => (after ? { context: { backup_uuid: str(after.uuid), frequency: str(after.frequency), save_s3: Boolean(after.save_s3) } } : null),
    },
  },
  {
    method: "PATCH",
    pattern: new RegExp(`^databases/${U}/backups/${U}$`),
    event: "ui.database.backup_schedule_updated",
    kind: "database",
    uuid: 1,
    state: {
      query: "database_backup_by_uuid",
      key: (m) => decodeURIComponent(m[2]!),
      line: (before, after, { match }) => ((fields) => (fields.length ? { context: { backup_uuid: decodeURIComponent(match[2]!), changed_fields: fields } } : null))(changedColumns(before, after, DATABASE_BACKUP_COLUMNS)),
    },
  },
  { method: "POST", pattern: new RegExp(`^databases/${U}/backups/${U}$`), event: "ui.database.backup_started", kind: "database", uuid: 1, extra: (m) => ({ backup_uuid: decodeURIComponent(m[2]!) }) },
  { method: "DELETE", pattern: new RegExp(`^databases/${U}/backups/${U}$`), event: "ui.database.backup_schedule_deleted", kind: "database", uuid: 1, extra: (m) => ({ backup_uuid: decodeURIComponent(m[2]!) }) },
];

// ------------------------------------------------------------------ an application's and a service's storage backups

/** VolumeBackups::persistBackup(): the schedule's settings (its S3 storages compared on their own). */
const VOLUME_BACKUP_COLUMNS = [
  "frequency",
  "enabled",
  "save_s3",
  "disable_local_backup",
  "stop_during_backup",
  "retention_amount_locally",
  "retention_days_locally",
  "retention_max_storage_locally",
  "retention_amount_s3",
  "retention_days_s3",
  "retention_max_storage_s3",
  "timeout",
  "missing_backup_notification_days",
  "s3_storages",
];

function volumeBackupRoutes(collection: "applications" | "services", path: "backups" | "storage-backups", resourceType: "application" | "service"): AuditRoute[] {
  const name = [{ as: "resource_name", table: collection, column: "name", group: 1 } as const];
  const owner = (m: RegExpMatchArray, before: AuditContext): AuditContext => ({ resource_type: resourceType, resource_uuid: decodeURIComponent(m[1]!), resource_name: before.resource_name ?? null });
  const one = new RegExp(`^${collection}/${U}/${path}/${U}$`);
  return [
    // Backup\Create / VolumeBackup\Create::submit(): firstOrNew() of the target's schedule.
    {
      method: "POST",
      pattern: new RegExp(`^${collection}/${U}/${path}$`),
      event: "ui.volume_backup.schedule_set",
      kind: null,
      uuid: null,
      lookups: name,
      state: {
        query: "volume_backup_by_target",
        key: (_m, body) => str(body.targetKey),
        line: (before, after, { match, looked }) => {
          if (!after) return null;
          const context = { ...owner(match, looked), storage_uuid: str(after.storage_uuid), backup_uuid: str(after.uuid) };
          if (!before) return { context: { ...context, created: true } };
          const fields = changedColumns(before, after, ["frequency", "enabled"]);
          return fields.length ? { context: { ...context, created: false, changed_fields: fields } } : null;
        },
      },
    },
    // VolumeBackups' save, instantSave, updatedS3StorageIds, toggleS3 and toggleEnabled: auditScheduleSet().
    {
      method: "PATCH",
      pattern: one,
      event: "ui.volume_backup.schedule_set",
      kind: null,
      uuid: null,
      lookups: name,
      state: {
        query: "volume_backup_by_uuid",
        key: (m) => decodeURIComponent(m[2]!),
        line: (before, after, { match, looked }) => {
          const fields = changedColumns(before, after, VOLUME_BACKUP_COLUMNS);
          if (!after || !fields.length) return null;
          return { context: { ...owner(match, looked), storage_uuid: str(after.storage_uuid), backup_uuid: str(after.uuid), created: false, changed_fields: fields } };
        },
      },
    },
    {
      method: "DELETE",
      pattern: one,
      event: "ui.volume_backup.schedule_deleted",
      kind: null,
      uuid: null,
      lookups: name,
      state: {
        query: "volume_backup_by_uuid",
        key: (m) => decodeURIComponent(m[2]!),
        line: (before, _after, { match, looked, url }) => ({
          context: {
            ...owner(match, looked),
            storage_uuid: str(before?.storage_uuid),
            backup_uuid: decodeURIComponent(match[2]!),
            delete_local_archives: flag(url.searchParams.get("delete_associated_backups_locally")),
            delete_s3_archives: flag(url.searchParams.get("delete_associated_backups_s3")),
          },
        }),
      },
    },
    {
      method: "POST",
      pattern: new RegExp(`^${collection}/${U}/${path}/${U}/run$`),
      event: "ui.volume_backup.started",
      kind: null,
      uuid: null,
      lookups: name,
      extra: (m, _a, _u, { before }) => ({ resource_uuid: decodeURIComponent(m[1]!), resource_name: before.resource_name ?? null, backup_uuid: decodeURIComponent(m[2]!) }),
    },
    {
      method: "POST",
      pattern: new RegExp(`^${collection}/${U}/${path}/${U}/executions/([1-9]\\d{0,17})/retry$`),
      event: "ui.volume_backup.recovery_retried",
      kind: null,
      uuid: null,
      lookups: [{ as: "execution_uuid", table: "scheduled_volume_backup_executions", column: "uuid", group: 3, by: "id" }],
      extra: (m, _a, _u, { before }) => ({ resource_uuid: decodeURIComponent(m[1]!), backup_uuid: decodeURIComponent(m[2]!), execution_uuid: before.execution_uuid ?? null }),
    },
  ];
}

/** DP-317: the console's lines of the server settings, previews, database backups and storage backups pages. */
export const COMPONENT_AUDIT_ROUTES: AuditRoute[] = [
  ...SERVER_ROUTES,
  ...PREVIEW_ROUTES,
  ...DATABASE_BACKUP_ROUTES,
  ...volumeBackupRoutes("applications", "backups", "application"),
  ...volumeBackupRoutes("services", "storage-backups", "service"),
];
