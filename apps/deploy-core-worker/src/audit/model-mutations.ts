// Derived from coollabsio/coolify@91b7e3e:app/Traits/Auditable.php (recordAuditMutation, auditChanges,
// isExcludedAuditField, AUDIT_IGNORED_FIELDS), app/Models/AuditEvent.php (isSensitiveField) and the $hidden,
// $auditExclude, $auditCreatedChanges and encrypted casts of its Auditable models (Apache-2.0), modified.
//
// DP-272: the field changes of an Auditable model's line. Coolify's model records, at its save, the columns the save
// changed (`changed_fields`) and their old and new values (`changes`, encrypted in audit_events). Here the request
// wrapper (request-audit.ts) reads the resource's row before and after the request and hands both to
// modelMutation(): the columns that differ are the ones the handler changed. A column Freeploy encrypts at rest
// (Coolify's encrypted casts, and `value` of the variables) is never compared — its ciphertext changes with each
// write — so it is neither in `changed_fields` nor in `changes` (Coolify keeps an encrypted column out of `changes`
// too, but names it in `changed_fields` when its plaintext changed).
import { redact } from "./audit-log.js";

/** Auditable::AUDIT_IGNORED_FIELDS: written by status checks and pushes, never a user's change. */
export const AUDIT_IGNORED_FIELDS = [
  "updated_at",
  "order",
  "status",
  "last_online_at",
  "restart_count",
  "last_restart_at",
  "last_restart_type",
  "restart_limit_reached",
  "container_present",
  "started_at",
  "config_hash",
  "custom_healthcheck_found",
  "domain_dns_statuses",
  "sentinel_updated_at",
  "sentinel_waiting_since",
  "unreachable_count",
  "high_disk_usage_notification_sent",
  "log_drain_notification_sent",
  "validation_logs",
  "is_validating",
  "detected_traefik_version",
  "traefik_outdated_info",
  "hetzner_server_status",
  "vultr_instance_status",
  "digitalocean_droplet_status",
];

/** AuditEvent::isSensitiveField(): the same names redact() hides. */
const SENSITIVE_FIELD = /password|secret|token|private_key|signature|credential|invitation_email|api_key|access_key|authorization|cookie|license_key/i;

/** One Auditable model: its table and what Coolify keeps out of its lines. */
export interface AuditableModel {
  /** Str::snake(class_basename()): the line's resource. */
  type: string;
  table: string;
  /** $hidden and $auditExclude (and Application's command and configuration attributes). */
  hidden?: string[];
  /** $auditExclude: neither changed_fields nor changes. */
  exclude?: string[];
  /** Encrypted at rest (Coolify's encrypted casts): never compared. */
  encrypted?: string[];
  /** $auditCreatedChanges = false: a created line has no changes. */
  createdChanges?: boolean;
  /** getAttribute('name') ?? getAttribute('key'). */
  nameColumn?: string;
}

const APPLICATION_HIDDEN = [
  "install_command",
  "build_command",
  "start_command",
  "health_check_command",
  "custom_docker_run_options",
  "pre_deployment_command",
  "post_deployment_command",
  "docker_compose_custom_start_command",
  "docker_compose_custom_build_command",
  "custom_nginx_configuration",
  "dockerfile",
  "docker_compose",
  "docker_compose_raw",
  "custom_labels",
  "http_basic_auth_password",
];

export const AUDITABLE_MODELS: Record<string, AuditableModel> = {
  application: { type: "application", table: "applications", hidden: APPLICATION_HIDDEN, encrypted: ["http_basic_auth_password", "git_https_password", "manual_webhook_secret_github", "manual_webhook_secret_gitlab", "manual_webhook_secret_bitbucket", "manual_webhook_secret_gitea"] },
  service: { type: "service", table: "services", hidden: ["docker_compose", "docker_compose_raw"] },
  server: { type: "server", table: "servers", exclude: ["canvas_position"], encrypted: ["logdrain_axiom_api_key", "logdrain_newrelic_license_key"] },
  private_key: { type: "private_key", table: "private_keys", encrypted: ["private_key"] },
  project: { type: "project", table: "projects", exclude: ["canvas_position"] },
  environment: { type: "environment", table: "environments", exclude: ["canvas_positions"] },
  environment_variable: { type: "environment_variable", table: "environment_variables", encrypted: ["value", "real_value"], createdChanges: false, nameColumn: "key" },
  shared_environment_variable: { type: "shared_environment_variable", table: "shared_environment_variables", encrypted: ["value"], nameColumn: "key" },
  tag: { type: "tag", table: "tags" },
  s3_storage: { type: "s3_storage", table: "s3_storages", encrypted: ["key", "secret"] },
  github_app: { type: "github_app", table: "github_apps", encrypted: ["client_secret", "webhook_secret"] },
  gitlab_app: { type: "gitlab_app", table: "gitlab_apps", encrypted: ["access_token", "refresh_token", "client_secret", "app_secret", "webhook_token"] },
  gitea_app: { type: "gitea_app", table: "gitea_apps", encrypted: ["access_token", "refresh_token", "client_secret", "webhook_secret"] },
};

/** The standalone databases: Auditable each, in their own table. */
const DATABASE_TABLES: Record<string, string> = {
  standalone_postgresql: "standalone_postgresqls",
  standalone_redis: "standalone_redis",
  standalone_mongodb: "standalone_mongodbs",
  standalone_mysql: "standalone_mysqls",
  standalone_mariadb: "standalone_mariadbs",
  standalone_keydb: "standalone_keydbs",
  standalone_dragonfly: "standalone_dragonflies",
  standalone_clickhouse: "standalone_clickhouses",
};
export const databaseModel = (type: string): AuditableModel | null => (DATABASE_TABLES[type] ? { type, table: DATABASE_TABLES[type]!, exclude: ["canvas_position"] } : null);

/** The tables a row may be read from for a line's field changes. */
export const AUDITABLE_TABLES: readonly string[] = [...Object.values(AUDITABLE_MODELS).map((m) => m.table), ...Object.values(DATABASE_TABLES)];

export type AuditChanges = Record<string, { old: unknown; new: unknown }>;
export type AuditRowValues = Record<string, unknown>;

/** Auditable::isExcludedAuditField(): never in `changes`. */
function excludedFromChanges(field: string, model: AuditableModel): boolean {
  return (
    ["id", "uuid", "created_at", "updated_at", "deleted_at", "order", "status", ...(model.hidden ?? []), ...(model.exclude ?? []), ...(model.encrypted ?? [])].includes(field) ||
    field.endsWith("_id") ||
    field.endsWith("_at") ||
    SENSITIVE_FIELD.test(field)
  );
}

/** Two column values as Eloquent's getChanges() compares them after a save (JSON columns by value). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a === "object" || typeof b === "object") return JSON.stringify(a) === JSON.stringify(b);
  if (typeof a === "number" || typeof b === "number") return Number(a) === Number(b);
  return String(a) === String(b);
}

/** Freeploy's own columns that Coolify's models do not have (the org, the row-level security keys). */
const FREEPLOY_COLUMNS = ["org_id"];

/**
 * recordAuditMutation(): what an Auditable line adds for an action, from the row before and after the request —
 * `changed_fields` (empty but for an update) and the `changes`; null for an update that changed nothing (Coolify
 * writes no line then).
 */
export function modelMutation(action: "created" | "updated" | "deleted", model: AuditableModel, before: AuditRowValues | null, after: AuditRowValues | null): { changedFields: string[]; changes: AuditChanges } | null {
  const compared = (f: string) => !FREEPLOY_COLUMNS.includes(f) && !(model.encrypted ?? []).includes(f);
  if (action === "updated") {
    if (!before || !after) return null;
    const changed = Object.keys(after).filter((f) => compared(f) && f in before && !sameValue(before[f], after[f]));
    const changedFields = changed.filter((f) => !AUDIT_IGNORED_FIELDS.includes(f) && !(model.exclude ?? []).includes(f));
    if (changedFields.length === 0) return null;
    return { changedFields, changes: changesOf(changedFields, model, (f) => before[f], (f) => after[f]) };
  }
  const row = action === "created" ? after : before;
  if (!row || (action === "created" && model.createdChanges === false)) return { changedFields: [], changes: {} };
  const fields = Object.keys(row).filter(compared);
  return { changedFields: [], changes: changesOf(fields, model, (f) => (action === "created" ? null : row[f]), (f) => (action === "deleted" ? null : row[f])) };
}

function changesOf(fields: string[], model: AuditableModel, old: (f: string) => unknown, now: (f: string) => unknown): AuditChanges {
  const out: AuditChanges = {};
  for (const f of fields) if (!excludedFromChanges(f, model)) out[f] = { old: redact(old(f) ?? null), new: redact(now(f) ?? null) };
  return out;
}
