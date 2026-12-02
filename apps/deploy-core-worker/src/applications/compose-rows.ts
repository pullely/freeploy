// Derived from coollabsio/coolify@91b7e3e:app/Models/{Application,ApplicationSetting,EnvironmentVariable,
// LocalPersistentVolume,LocalFileVolume}.php (Apache-2.0), modified.
//
// A Docker Compose application's rows in the parser's memory (compose-parser.ts) and back (DP-136): Coolify's parser
// reads and saves Eloquent models one by one; here the rows are loaded once in a transaction (values and file
// contents decrypted), the parser changes them in memory, and what changed is written back in the same transaction —
// a loaded row by its id, a row the parser created inserted, a file mount it let go deleted. Nothing is written for a
// row that did not change.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import {
  deleteApplicationComposeFiles,
  findApplicationComposeRow,
  insertApplicationComposeFile,
  insertApplicationComposeVariable,
  insertApplicationComposeVolume,
  listApplicationComposeFiles,
  listApplicationComposeVariables,
  listApplicationComposeVolumes,
  updateApplicationComposeColumns,
  updateApplicationComposeFile,
  updateApplicationComposeVariable,
  updateApplicationComposeVolume,
  type ApplicationComposeChanges,
} from "@saas/db/deploy";
import { newPublicId } from "../helpers/names.js";
import type { KeyCipher } from "../private-keys/service.js";
import { DEFAULT_APPLICATION_COMPOSE_SETTINGS, MemoryApplicationComposeStore, type ApplicationComposeSnapshot } from "./compose-parser.js";

export interface ApplicationComposeCiphers {
  /** environment_variables.value */
  variables: KeyCipher;
  /** local_file_volumes.content */
  content: KeyCipher;
}

export interface LoadedApplicationComposeRows {
  store: MemoryApplicationComposeStore;
  applicationId: string | number;
  /** Each loaded row as JSON, by "<table>:<id>", so that only changes are written. */
  original: Map<string, string>;
}

const json = (value: unknown): unknown => {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};
const pick = (row: object, columns: readonly string[]): Record<string, unknown> => Object.fromEntries(columns.map((c) => [c, (row as Record<string, unknown>)[c] ?? null]));
const numeric = (id: string | number): number => Number(id);

const APPLICATION_COLUMNS = ["fqdn", "docker_compose_raw", "docker_compose", "docker_compose_domains", "domain_port_overrides", "noindex_domains"] as const;
const VARIABLE_COLUMNS = ["value", "is_preview", "is_required", "is_shared", "preserve_compose_null"] as const;
const FILE_COLUMNS = ["fs_path", "variable_fs_path", "mount_path", "content", "is_directory", "is_based_on_git"] as const;

/** The application's rows as the parser reads them; null when the application is gone. */
export async function loadApplicationComposeRows(tx: SqlExecutor, applicationId: string | number, ciphers: ApplicationComposeCiphers): Promise<LoadedApplicationComposeRows | null> {
  const row = await findApplicationComposeRow(tx, applicationId);
  if (!row) return null;
  const original = new Map<string, string>();
  const remember = (table: string, id: string | number, value: object, columns: readonly string[]) => original.set(`${table}:${id}`, JSON.stringify(pick(value, columns)));
  const defaults = DEFAULT_APPLICATION_COMPOSE_SETTINGS;
  const snapshot: ApplicationComposeSnapshot = {
    application: {
      id: row.id,
      uuid: row.uuid,
      name: row.name,
      build_pack: row.build_pack,
      fqdn: row.fqdn,
      git_branch: row.git_branch,
      base_directory: row.base_directory,
      docker_compose_location: row.docker_compose_location,
      docker_compose_raw: row.docker_compose_raw,
      docker_compose: row.docker_compose,
      docker_compose_domains: row.docker_compose_domains,
      compose_parsing_version: row.compose_parsing_version,
      docker_compose_image_overrides: json(row.docker_compose_image_overrides) as Record<string, unknown> | null,
      domain_port_overrides: json(row.domain_port_overrides) as Record<string, number> | null,
      noindex_domains: json(row.noindex_domains) as string[] | null,
    },
    settings: {
      connect_to_docker_network: row.connect_to_docker_network ?? defaults.connect_to_docker_network,
      is_container_label_escape_enabled: row.is_container_label_escape_enabled ?? defaults.is_container_label_escape_enabled,
      include_coolify_default_variables: row.include_coolify_default_variables ?? defaults.include_coolify_default_variables,
      is_force_https_enabled: row.is_force_https_enabled ?? defaults.is_force_https_enabled,
      is_permanent_redirect_enabled: row.is_permanent_redirect_enabled ?? defaults.is_permanent_redirect_enabled,
      is_gzip_enabled: row.is_gzip_enabled ?? defaults.is_gzip_enabled,
      is_stripprefix_enabled: row.is_stripprefix_enabled ?? defaults.is_stripprefix_enabled,
      is_log_drain_enabled: row.is_log_drain_enabled ?? defaults.is_log_drain_enabled,
      is_consistent_container_name_enabled: row.is_consistent_container_name_enabled ?? defaults.is_consistent_container_name_enabled,
      custom_internal_name: row.custom_internal_name,
      custom_container_name_prefix: row.custom_container_name_prefix,
      traefik_certificate_resolver: row.traefik_certificate_resolver,
    },
    environmentVariables: [],
    persistentVolumes: [],
    fileVolumes: [],
  };
  remember("application", row.id, encodedApplication(snapshot.application), APPLICATION_COLUMNS);
  for (const variable of await listApplicationComposeVariables(tx, applicationId)) {
    const loaded = {
      id: numeric(variable.id),
      key: variable.key,
      value: variable.value === null ? null : await ciphers.variables.decrypt(variable.value),
      is_preview: variable.is_preview,
      is_required: variable.is_required,
      is_shared: variable.is_shared,
      is_literal: variable.is_literal,
      is_multiline: variable.is_multiline,
      is_runtime: variable.is_runtime,
      is_buildtime: variable.is_buildtime,
      is_shown_once: variable.is_shown_once,
      comment: variable.comment,
      version: variable.version,
      preserve_compose_null: variable.preserve_compose_null,
      order: variable.order,
    };
    snapshot.environmentVariables.push(loaded);
    remember("variable", loaded.id, loaded, VARIABLE_COLUMNS);
  }
  for (const volume of await listApplicationComposeVolumes(tx, applicationId)) {
    const loaded = { id: numeric(volume.id), name: volume.name, mount_path: volume.mount_path, host_path: volume.host_path, ignores_compose_driver_options: volume.ignores_compose_driver_options };
    snapshot.persistentVolumes.push(loaded);
    remember("volume", loaded.id, loaded, ["mount_path"]);
  }
  for (const file of await listApplicationComposeFiles(tx, applicationId)) {
    const loaded = {
      id: numeric(file.id),
      fs_path: file.fs_path,
      mount_path: file.mount_path,
      content: file.content === null ? null : await ciphers.content.decrypt(file.content),
      is_directory: file.is_directory,
      is_host_file: file.is_host_file,
      is_preview_suffix_enabled: file.is_preview_suffix_enabled,
      variable_fs_path: file.variable_fs_path,
      has_scheduled_backups: file.has_backups,
      is_based_on_git: file.is_based_on_git,
    };
    snapshot.fileVolumes.push(loaded);
    remember("file", loaded.id, loaded, FILE_COLUMNS);
  }
  return { store: new MemoryApplicationComposeStore(snapshot), applicationId: row.id, original };
}

/** The application's columns as they are stored: the JSON columns as JSON text. */
function encodedApplication(application: ApplicationComposeSnapshot["application"]): Record<string, unknown> {
  const encode = (value: unknown): string | null => (value === null || value === undefined ? null : JSON.stringify(value));
  return { ...application, domain_port_overrides: encode(application.domain_port_overrides), noindex_domains: encode(application.noindex_domains) };
}

function changed(loaded: LoadedApplicationComposeRows, table: string, id: string | number, row: object, columns: readonly string[]): Record<string, unknown> | null {
  const before = loaded.original.get(`${table}:${id}`);
  const now = pick(row, columns);
  if (before === undefined) return now;
  const was = JSON.parse(before) as Record<string, unknown>;
  const changes = Object.fromEntries(Object.entries(now).filter(([column, value]) => JSON.stringify(value) !== JSON.stringify(was[column])));
  return Object.keys(changes).length ? changes : null;
}

const loadedIds = (loaded: LoadedApplicationComposeRows, table: string): Set<string> => new Set([...loaded.original.keys()].filter((key) => key.startsWith(`${table}:`)).map((key) => key.slice(table.length + 1)));

/** Everything the parse changed, written; values and contents encrypted again. */
export async function writeApplicationComposeRows(tx: SqlExecutor, orgId: string, loaded: LoadedApplicationComposeRows, ciphers: ApplicationComposeCiphers, newUuid: () => string = () => newPublicId()): Promise<void> {
  const snapshot = loaded.store.rows();
  const applicationId = loaded.applicationId;
  const applicationChanges = changed(loaded, "application", applicationId, encodedApplication(snapshot.application), APPLICATION_COLUMNS);
  if (applicationChanges) await updateApplicationComposeColumns(tx, applicationId, applicationChanges as ApplicationComposeChanges);

  const knownVariables = loadedIds(loaded, "variable");
  for (const variable of snapshot.environmentVariables) {
    if (knownVariables.has(String(variable.id))) {
      const changes = changed(loaded, "variable", variable.id, variable, VARIABLE_COLUMNS);
      if (!changes) continue;
      if (changes.value !== undefined && changes.value !== null) changes.value = await ciphers.variables.encrypt(String(changes.value));
      await updateApplicationComposeVariable(tx, applicationId, variable.id, changes);
      continue;
    }
    await insertApplicationComposeVariable(tx, applicationId, {
      orgId,
      uuid: newUuid(),
      key: variable.key,
      value: variable.value === null ? null : await ciphers.variables.encrypt(variable.value),
      isPreview: variable.is_preview,
      isRequired: variable.is_required,
      isShared: variable.is_shared,
      isLiteral: variable.is_literal,
      isMultiline: variable.is_multiline,
      isRuntime: variable.is_runtime,
      isBuildtime: variable.is_buildtime,
      isShownOnce: variable.is_shown_once,
      comment: variable.comment,
      version: variable.version,
    });
  }

  const knownVolumes = loadedIds(loaded, "volume");
  for (const volume of snapshot.persistentVolumes) {
    if (knownVolumes.has(String(volume.id))) {
      if (changed(loaded, "volume", volume.id, volume, ["mount_path"])) await updateApplicationComposeVolume(tx, applicationId, volume.id, volume.mount_path);
      continue;
    }
    await insertApplicationComposeVolume(tx, orgId, applicationId, newUuid(), volume.name, volume.mount_path);
  }

  const knownFiles = loadedIds(loaded, "file");
  const keptFiles = new Set<string>();
  for (const file of snapshot.fileVolumes) {
    const values = async () => ({
      fsPath: file.fs_path,
      variableFsPath: file.variable_fs_path,
      mountPath: file.mount_path,
      content: file.content === null ? null : await ciphers.content.encrypt(file.content),
      isDirectory: file.is_directory,
      isBasedOnGit: file.is_based_on_git ?? false,
    });
    if (knownFiles.has(String(file.id))) {
      keptFiles.add(String(file.id));
      if (changed(loaded, "file", file.id, file, FILE_COLUMNS)) await updateApplicationComposeFile(tx, applicationId, file.id, await values());
      continue;
    }
    await insertApplicationComposeFile(tx, orgId, applicationId, newUuid(), await values());
  }
  await deleteApplicationComposeFiles(tx, applicationId, [...knownFiles].filter((id) => !keptFiles.has(id)));
}
