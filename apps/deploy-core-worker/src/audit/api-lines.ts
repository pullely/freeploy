// Derived from coollabsio/coolify@91b7e3e:app/Http/Controllers/Api/{Applications,Databases,Services,Servers,Security,
// CloudProviderTokens,S3Storages,ServerProxy,ServerSentinel,ServerDockerCleanup,ServerLogDrains}Controller.php (the
// changed_fields of their api.*.updated lines) and bootstrap/helpers/audit.php (auditSavedFields) (Apache-2.0),
// modified.
//
// DP-328: the field changes of /api/v1's `api.*.updated` lines. Most controllers name the request's fields that their
// update may set — array_values(array_intersect($allowedFields, array_keys($request->all()))): the allowed fields
// present in the body, in the allowed list's order — whether or not the value changed. The lists below are the
// controllers' own. ApplicationsController instead names what its two saves changed (auditSavedFields() of the
// application, then the settings' changed columns) and writes no line when nothing changed: that line reads the rows
// before and after the request (component-lines.ts's `state`).
import type { AuditContext } from "./audit-log.js";
import { AUDITABLE_MODELS, sameValue, type AuditRowValues } from "./model-mutations.js";
import type { AuditStateLine } from "./component-lines.js";

/** ServersController::update_server()'s $allowedFields. */
const SERVER = ["name", "description", "ip", "port", "user", "private_key_uuid", "server_role", "is_build_server", "instant_validate", "proxy_type", "concurrent_builds", "dynamic_timeout", "deployment_queue_limit", "server_disk_usage_notification_threshold", "server_disk_usage_check_frequency", "server_disk_usage_notification_interval_hours", "connection_timeout", "is_terminal_enabled", "wildcard_domain", "public_ipv4", "public_ipv6", "server_timezone", "backup_compression_cpu_percentage"];

/** DatabasesController::update_by_uuid(): every engine shares the first fields; each adds its own; then the health check. */
const DATABASE_COMMON = ["name", "description", "image", "public_port", "public_port_timeout", "is_public", "instant_deploy", "limits_memory", "limits_memory_swap", "limits_memory_swappiness", "limits_memory_reservation", "limits_cpus", "limits_cpuset", "limits_cpu_shares"];
const DATABASE_ENGINES = [
  ["postgres_user", "postgres_password", "postgres_db", "postgres_initdb_args", "postgres_host_auth_method", "postgres_conf"],
  ["clickhouse_admin_user", "clickhouse_admin_password"],
  ["dragonfly_password"],
  ["redis_password", "redis_conf"],
  ["keydb_password", "keydb_conf"],
  ["mariadb_conf", "mariadb_root_password", "mariadb_user", "mariadb_password", "mariadb_database"],
  ["mongo_conf", "mongo_initdb_root_username", "mongo_initdb_root_password", "mongo_initdb_database"],
  ["mysql_root_password", "mysql_password", "mysql_user", "mysql_database", "mysql_conf"],
  ["sqlite_databases"],
];
const DATABASE_HEALTH = ["health_check_enabled", "health_check_interval", "health_check_timeout", "health_check_retries", "health_check_start_period"];
/**
 * The union of the engines' lists, in order: a request may only send its own engine's fields (any other is refused
 * before the line), so the union's order is each engine's.
 */
const DATABASE = [...DATABASE_COMMON, ...DATABASE_ENGINES.flat(), ...DATABASE_HEALTH];
/** The flags it names after the allowed fields when the request has them. */
const DATABASE_FLAGS = ["redact_all_env_values_in_logs", "is_log_drain_enabled", "include_coolify_default_variables"];

/** The other controllers' lists. */
export const API_UPDATED_FIELDS = {
  server: SERVER,
  service: ["name", "description", "instant_deploy", "docker_compose_raw", "connect_to_docker_network", "urls", "force_domain_override", "is_container_label_escape_enabled", "redact_all_env_values_in_logs", "include_coolify_default_variables"],
  private_key: ["name", "description", "private_key"],
  cloud_token: ["name"],
  /** S3StoragesController: name, description, is_usable, then connectionFields($type) (S3's, then SFTP's key). */
  s3_storage: ["name", "description", "is_usable", "endpoint", "bucket", "region", "key", "secret", "use_path_style_endpoint", "skip_tls_verification", "private_key_uuid"],
  proxy: ["redirect_enabled", "redirect_url", "proxy_error_page", "generate_exact_labels", "traefik_certificate_resolver", "proxy_type"],
  sentinel: ["is_metrics_enabled", "is_sentinel_debug_enabled", "sentinel_token", "sentinel_metrics_refresh_rate_seconds", "sentinel_metrics_history_days", "sentinel_push_interval_seconds", "sentinel_custom_url", "traffic_topn", "traffic_sample_threshold", "traffic_retention_1h_days", "traffic_retention_1d_days", "is_geoip_enabled", "geoip_refresh_days", "geoip_maxmind_license_key", "traffic_ip_mode"],
  docker_cleanup: ["docker_cleanup_frequency", "docker_cleanup_threshold", "force_docker_cleanup", "delete_unused_volumes", "delete_unused_networks", "disable_application_image_retention"],
  log_drains: ["is_logdrain_newrelic_enabled", "logdrain_newrelic_license_key", "logdrain_newrelic_base_uri", "is_logdrain_axiom_enabled", "logdrain_axiom_dataset_name", "logdrain_axiom_api_key", "logdrain_axiom_domain", "is_logdrain_custom_enabled", "logdrain_custom_config", "logdrain_custom_config_parser", "is_logdrain_cloudwatch_enabled", "logdrain_cloudwatch_region", "logdrain_cloudwatch_group", "logdrain_cloudwatch_stream_prefix"],
  /** update_backup()'s $backupConfigFields. */
  backup: ["save_s3", "enabled", "dump_all", "frequency", "databases_to_backup", "database_backup_retention_amount_locally", "database_backup_retention_days_locally", "database_backup_retention_max_storage_locally", "database_backup_retention_amount_s3", "database_backup_retention_days_s3", "database_backup_retention_max_storage_s3", "s3_storage_uuid", "s3_storage_uuids", "timeout", "missing_backup_notification_days", "disable_local_backup"],
} as const;

/** array_values(array_intersect($allowed, array_keys($request->all()))) */
export function requestFields(allowed: readonly string[], body: Record<string, unknown>): string[] {
  return allowed.filter((f) => Object.prototype.hasOwnProperty.call(body, f));
}

/** api.<resource>.updated's `changed_fields` from the request's fields. */
export const changedFieldsOf = (allowed: readonly string[]) => (body: Record<string, unknown>): AuditContext => ({ changed_fields: requestFields(allowed, body) });

/** api.database.updated: the allowed fields sent, then the flags the request has. */
export function databaseChangedFields(body: Record<string, unknown>): AuditContext {
  return { changed_fields: [...requestFields(DATABASE, body), ...requestFields(DATABASE_FLAGS, body)] };
}

/** Columns a save never names (auditSavedFields()) or Freeploy's own; an encrypted column's ciphertext is not compared. */
const NOT_NAMED = ["created_at", "updated_at", "org_id"];

const changed = (before: AuditRowValues | null | undefined, after: AuditRowValues | null | undefined, skip: readonly string[]): string[] =>
  !before || !after ? [] : Object.keys(after).filter((f) => !skip.includes(f) && f in before && !sameValue(before[f], after[f]));

/**
 * api.application.updated (update_by_uuid()): the application's saved fields, then the settings' changed columns; no
 * line when neither changed. `before` and `after` are the state query's {application, settings}.
 */
export function applicationUpdatedLine(before: AuditRowValues | null, after: AuditRowValues | null): AuditStateLine {
  const part = (v: AuditRowValues | null, k: "application" | "settings") => (v?.[k] ?? null) as AuditRowValues | null;
  const fields = [
    ...changed(part(before, "application"), part(after, "application"), [...NOT_NAMED, ...(AUDITABLE_MODELS.application!.encrypted ?? [])]),
    ...changed(part(before, "settings"), part(after, "settings"), ["updated_at", "org_id"]),
  ];
  return fields.length ? { context: { changed_fields: fields } } : null;
}
