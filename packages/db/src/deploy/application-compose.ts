// Derived from coollabsio/coolify@91b7e3e:app/Models/{Application,ApplicationSetting,EnvironmentVariable,
// LocalPersistentVolume,LocalFileVolume}.php (Apache-2.0), modified.
//
// The rows Coolify's Compose parser of an application reads and writes (DP-136): the application's Compose
// columns and settings, its variables (production and preview, with the columns the parser sets), its volumes and
// its file mounts. deploy-core-worker loads them into the parser's memory (applications/compose-rows.ts) and writes
// back what the parse changed, in the same transaction. Every function takes the transaction of withOrg():
// row-level security confines each query to that org.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";
import { APPLICATION_MORPH_CLASS, FILE_VOLUME_MORPH_CLASS } from "./storages.js";

/** Laravel's timestamps are UTC wall-clock times in TIMESTAMP(0) WITHOUT TIME ZONE columns. */
const NOW = "date_trunc('second', timezone('UTC', now()))";

export interface DeployApplicationComposeRow extends SqlRow {
  id: string | number;
  uuid: string;
  name: string;
  build_pack: string;
  fqdn: string | null;
  git_branch: string | null;
  base_directory: string | null;
  docker_compose_location: string | null;
  docker_compose_raw: string | null;
  docker_compose: string | null;
  docker_compose_domains: string | null;
  compose_parsing_version: string;
  /** JSON columns: the driver may hand back the parsed value or its text. */
  docker_compose_image_overrides: unknown;
  domain_port_overrides: unknown;
  noindex_domains: unknown;
  // application_settings (null when the row is missing)
  connect_to_docker_network: boolean | null;
  is_container_label_escape_enabled: boolean | null;
  include_coolify_default_variables: boolean | null;
  is_force_https_enabled: boolean | null;
  is_permanent_redirect_enabled: boolean | null;
  is_gzip_enabled: boolean | null;
  is_stripprefix_enabled: boolean | null;
  is_log_drain_enabled: boolean | null;
  is_consistent_container_name_enabled: boolean | null;
  custom_internal_name: string | null;
  custom_container_name_prefix: string | null;
  traefik_certificate_resolver: string | null;
}

/** The application with the settings its Compose parser reads; null when it is gone. */
export async function findApplicationComposeRow(tx: SqlExecutor, id: string | number): Promise<DeployApplicationComposeRow | null> {
  const r = await tx.execute<DeployApplicationComposeRow>(
    `SELECT a.id, a.uuid, a.name, a.build_pack, a.fqdn, a.git_branch, a.base_directory, a.docker_compose_location, a.docker_compose_raw,
            a.docker_compose, a.docker_compose_domains, a.compose_parsing_version, a.docker_compose_image_overrides, a.domain_port_overrides,
            a.noindex_domains,
            st.connect_to_docker_network, st.is_container_label_escape_enabled, st.include_coolify_default_variables, st.is_force_https_enabled,
            st.is_permanent_redirect_enabled, st.is_gzip_enabled, st.is_stripprefix_enabled, st.is_log_drain_enabled,
            st.is_consistent_container_name_enabled, st.custom_internal_name, st.custom_container_name_prefix, st.traefik_certificate_resolver
       FROM deploy.applications a
       LEFT JOIN deploy.application_settings st ON st.application_id = a.id
      WHERE a.id = $1 AND a.deleted_at IS NULL`,
    [id],
  );
  return r.rows[0] ?? null;
}

export interface ApplicationComposeChanges {
  fqdn?: string | null;
  docker_compose_raw?: string | null;
  docker_compose?: string | null;
  docker_compose_domains?: string | null;
  /** JSON text, or null. */
  domain_port_overrides?: string | null;
  noindex_domains?: string | null;
}

const APPLICATION_COMPOSE_COLUMNS = ["fqdn", "docker_compose_raw", "docker_compose", "docker_compose_domains", "domain_port_overrides", "noindex_domains"] as const;
const JSON_COLUMNS: readonly string[] = ["domain_port_overrides", "noindex_domains"];

/** $application->save() of what the parser changed, and updated_at. False when the application is gone. */
export async function updateApplicationComposeColumns(tx: SqlExecutor, id: string | number, changes: ApplicationComposeChanges): Promise<boolean> {
  const columns = APPLICATION_COMPOSE_COLUMNS.filter((c) => changes[c] !== undefined);
  if (columns.length === 0) return true;
  const sets = columns.map((c, i) => `"${c}" = $${i + 2}${JSON_COLUMNS.includes(c) ? "::json" : ""}`);
  const r = await tx.execute(`UPDATE deploy.applications SET ${[...sets, `updated_at = ${NOW}`].join(", ")} WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [
    id,
    ...columns.map((c) => changes[c] ?? null),
  ]);
  return r.rows.length > 0;
}

export interface DeployApplicationComposeVariableRow extends SqlRow {
  id: string | number;
  key: string;
  /** The stored ciphertext, or null. */
  value: string | null;
  comment: string | null;
  order: number | null;
  is_preview: boolean;
  is_required: boolean;
  is_shared: boolean;
  is_literal: boolean;
  is_multiline: boolean;
  is_runtime: boolean;
  is_buildtime: boolean;
  is_shown_once: boolean;
  version: string;
  preserve_compose_null: boolean;
}

/** $application->environment_variables() and environment_variables_preview(), in the order they were created. */
export async function listApplicationComposeVariables(tx: SqlExecutor, applicationId: string | number): Promise<DeployApplicationComposeVariableRow[]> {
  const r = await tx.execute<DeployApplicationComposeVariableRow>(
    `SELECT id, "key", "value", "comment", "order", is_preview, is_required, is_shared, is_literal, is_multiline, is_runtime, is_buildtime, is_shown_once,
            version, preserve_compose_null
       FROM deploy.environment_variables WHERE resourceable_type = $1 AND resourceable_id = $2 ORDER BY id`,
    [APPLICATION_MORPH_CLASS, applicationId],
  );
  return r.rows;
}

export interface ApplicationComposeVariableChanges {
  value?: string | null;
  is_preview?: boolean;
  is_required?: boolean;
  is_shared?: boolean;
  preserve_compose_null?: boolean;
}

const VARIABLE_COLUMNS = ["value", "is_preview", "is_required", "is_shared", "preserve_compose_null"] as const;

/** $variable->save() of what the parser changed. False when the variable is not the application's. */
export async function updateApplicationComposeVariable(tx: SqlExecutor, applicationId: string | number, id: string | number, changes: ApplicationComposeVariableChanges): Promise<boolean> {
  const columns = VARIABLE_COLUMNS.filter((c) => changes[c] !== undefined);
  if (columns.length === 0) return true;
  const sets = columns.map((c, i) => `"${c}" = $${i + 4}`);
  const r = await tx.execute(
    `UPDATE deploy.environment_variables SET ${[...sets, `updated_at = ${NOW}`].join(", ")} WHERE resourceable_type = $1 AND resourceable_id = $2 AND id = $3 RETURNING id`,
    [APPLICATION_MORPH_CLASS, applicationId, id, ...columns.map((c) => changes[c] ?? null)],
  );
  return r.rows.length > 0;
}

export interface NewApplicationComposeVariable {
  orgId: string;
  uuid: string;
  key: string;
  /** The ciphertext of the value, or null. */
  value: string | null;
  isPreview: boolean;
  isRequired: boolean;
  isShared: boolean;
  isLiteral: boolean;
  isMultiline: boolean;
  isRuntime: boolean;
  isBuildtime: boolean;
  isShownOnce: boolean;
  comment: string | null;
  version: string;
}

/**
 * EnvironmentVariable::create() of a variable the parser made: no `order`, as the parser's firstOrCreate() sets none. The
 * parser looked the key up in this transaction already, so no advisory lock is taken.
 */
export async function insertApplicationComposeVariable(tx: SqlExecutor, applicationId: string | number, variable: NewApplicationComposeVariable): Promise<string | number> {
  const r = await tx.execute<{ id: string | number }>(
    `INSERT INTO deploy.environment_variables
       (uuid, "key", "value", "comment", is_preview, is_multiline, is_literal, is_runtime, is_buildtime, is_required, is_shown_once, is_shared,
        version, resourceable_type, resourceable_id, org_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, ${NOW}, ${NOW})
     RETURNING id`,
    [
      variable.uuid,
      variable.key,
      variable.value,
      variable.comment,
      variable.isPreview,
      variable.isMultiline,
      variable.isLiteral,
      variable.isRuntime,
      variable.isBuildtime,
      variable.isRequired,
      variable.isShownOnce,
      variable.isShared,
      variable.version,
      APPLICATION_MORPH_CLASS,
      applicationId,
      variable.orgId,
    ],
  );
  return r.rows[0]!.id;
}

export interface DeployApplicationComposeVolumeRow extends SqlRow {
  id: string | number;
  name: string;
  mount_path: string | null;
  host_path: string | null;
  ignores_compose_driver_options: boolean;
}

/** $application->persistentStorages(), oldest first. */
export async function listApplicationComposeVolumes(tx: SqlExecutor, applicationId: string | number): Promise<DeployApplicationComposeVolumeRow[]> {
  const r = await tx.execute<DeployApplicationComposeVolumeRow>(
    "SELECT id, name, mount_path, host_path, ignores_compose_driver_options FROM deploy.local_persistent_volumes WHERE resource_type = $1 AND resource_id = $2 ORDER BY id",
    [APPLICATION_MORPH_CLASS, applicationId],
  );
  return r.rows;
}

/** LocalPersistentVolume::updateOrCreate(): the volume's new mount path. */
export async function updateApplicationComposeVolume(tx: SqlExecutor, applicationId: string | number, id: string | number, mountPath: string | null): Promise<boolean> {
  const r = await tx.execute(`UPDATE deploy.local_persistent_volumes SET mount_path = $4, updated_at = ${NOW} WHERE resource_type = $1 AND resource_id = $2 AND id = $3 RETURNING id`, [
    APPLICATION_MORPH_CLASS,
    applicationId,
    id,
    mountPath,
  ]);
  return r.rows.length > 0;
}

/** LocalPersistentVolume::updateOrCreate(): a volume the parser made. */
export async function insertApplicationComposeVolume(tx: SqlExecutor, orgId: string, applicationId: string | number, uuid: string, name: string, mountPath: string | null): Promise<string | number> {
  const r = await tx.execute<{ id: string | number }>(
    `INSERT INTO deploy.local_persistent_volumes (uuid, name, mount_path, resource_type, resource_id, org_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, ${NOW}, ${NOW}) RETURNING id`,
    [uuid, name, mountPath, APPLICATION_MORPH_CLASS, applicationId, orgId],
  );
  return r.rows[0]!.id;
}

/**
 * DP-149, the forceDeleting hook of a Compose application's preview: `$application->persistentStorages()->whereIn('name',
 * $volumeNames)->delete()` — the preview's volumes are stored on the application. Answers how many rows went.
 */
export async function deleteApplicationComposeVolumesByName(tx: SqlExecutor, applicationId: string | number, names: string[]): Promise<number> {
  if (names.length === 0) return 0;
  const r = await tx.execute("DELETE FROM deploy.local_persistent_volumes WHERE resource_type = $1 AND resource_id = $2 AND name = ANY($3::text[]) RETURNING id", [APPLICATION_MORPH_CLASS, applicationId, names]);
  return r.rows.length;
}

export interface DeployApplicationComposeFileRow extends SqlRow {
  id: string | number;
  fs_path: string | null;
  mount_path: string | null;
  /** The ciphertext of the content, or null. */
  content: string | null;
  is_directory: boolean;
  is_host_file: boolean;
  is_preview_suffix_enabled: boolean;
  variable_fs_path: string | null;
  /** scheduledBackups()->exists(): a directory with a backup schedule is kept. */
  has_backups: boolean;
  /** DP-203: a file of the repository (a preserved repository's deployment sets it). */
  is_based_on_git: boolean;
}

/** $application->fileStorages(), oldest first. */
export async function listApplicationComposeFiles(tx: SqlExecutor, applicationId: string | number): Promise<DeployApplicationComposeFileRow[]> {
  const r = await tx.execute<DeployApplicationComposeFileRow>(
    `SELECT f.id, f.fs_path, f.mount_path, f.content, f.is_directory, f.is_host_file, f.is_preview_suffix_enabled, f.variable_fs_path, f.is_based_on_git,
            EXISTS (SELECT 1 FROM deploy.scheduled_volume_backups b WHERE b.backupable_type = $3 AND b.backupable_id = f.id) AS has_backups
       FROM deploy.local_file_volumes f WHERE f.resource_type = $1 AND f.resource_id = $2 ORDER BY f.id`,
    [APPLICATION_MORPH_CLASS, applicationId, FILE_VOLUME_MORPH_CLASS],
  );
  return r.rows;
}

export interface ApplicationComposeFileValues {
  fsPath: string | null;
  variableFsPath: string | null;
  mountPath: string | null;
  /** The ciphertext of the content, or null. */
  content: string | null;
  isDirectory: boolean;
  /** DP-203: kept as stored when left out. */
  isBasedOnGit?: boolean;
}

/** LocalFileVolume::updateOrCreate(): the mount's new values. */
export async function updateApplicationComposeFile(tx: SqlExecutor, applicationId: string | number, id: string | number, values: ApplicationComposeFileValues): Promise<boolean> {
  const r = await tx.execute(
    `UPDATE deploy.local_file_volumes SET fs_path = $4, variable_fs_path = $5, mount_path = $6, content = $7, is_directory = $8,
            is_based_on_git = COALESCE($9::boolean, is_based_on_git), updated_at = ${NOW}
      WHERE resource_type = $1 AND resource_id = $2 AND id = $3 RETURNING id`,
    [APPLICATION_MORPH_CLASS, applicationId, id, values.fsPath, values.variableFsPath, values.mountPath, values.content, values.isDirectory, values.isBasedOnGit ?? null],
  );
  return r.rows.length > 0;
}

/** LocalFileVolume::updateOrCreate(): a mount the parser made (writing it on the server is the deployment's job). */
export async function insertApplicationComposeFile(tx: SqlExecutor, orgId: string, applicationId: string | number, uuid: string, values: ApplicationComposeFileValues): Promise<string | number> {
  const r = await tx.execute<{ id: string | number }>(
    `INSERT INTO deploy.local_file_volumes (uuid, fs_path, variable_fs_path, mount_path, content, is_directory, resource_type, resource_id, org_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${NOW}, ${NOW}) RETURNING id`,
    [uuid, values.fsPath, values.variableFsPath, values.mountPath, values.content, values.isDirectory, APPLICATION_MORPH_CLASS, applicationId, orgId],
  );
  return r.rows[0]!.id;
}

/** forgetComposeBindStorage(): the mounts the parser let go. */
export async function deleteApplicationComposeFiles(tx: SqlExecutor, applicationId: string | number, ids: Array<string | number>): Promise<number> {
  if (ids.length === 0) return 0;
  const r = await tx.execute(
    `DELETE FROM deploy.local_file_volumes WHERE resource_type = $1 AND resource_id = $2 AND id IN (${ids.map((_, i) => `$${i + 3}`).join(", ")}) RETURNING id`,
    [APPLICATION_MORPH_CLASS, applicationId, ...ids],
  );
  return r.rows.length;
}
