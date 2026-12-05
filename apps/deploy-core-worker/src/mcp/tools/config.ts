// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListEnvKeys,ListSharedEnvKeys,ListStorages}.php and
// app/Mcp/Concerns/ResolvesResource.php (resolveTeamResource) (Apache-2.0), modified.
//
// freeploy-mcp-server MC2 (mc2-config, part A): a resource's variable keys (never values), a project's or an
// environment's shared variable keys, and a resource's storages (never file contents). The rows are the org's within
// withOrg(), where a member's access grants confine them as Coolify's canAccess(Read) does.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { APPLICATION_MORPH_CLASS, DATABASE_TABLES, SERVICE_MORPH_CLASS, type ApiRow } from "@saas/db/deploy";
import { scrubSensitive, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { rowsOf } from "../../api-v1/context.js";
import { rowValue } from "../../api-v1/models.js";
import { findApiDatabase } from "../../api-v1/databases.js";
import type { NativeTool } from "../native.js";

/** ResolvesResource::$primaryResourceTypes */
const PRIMARY_RESOURCE_TYPES = ["application", "database", "service"] as const;
type PrimaryResourceType = (typeof PRIMARY_RESOURCE_TYPES)[number];

const fail = (error: string, context?: Record<string, unknown>): NativeToolResult => ({ ok: false, error, ...(context ? { context } : {}) });
const ucfirst = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

interface PrimaryResource {
  type: PrimaryResourceType;
  id: unknown;
  /** The morph class its variables and storages name it by. */
  morph: string;
}

/** ResolvesResource::resolveTeamResource() */
async function resolveTeamResource(tx: SqlExecutor, type: PrimaryResourceType, uuid: string): Promise<PrimaryResource | null> {
  const rows = rowsOf(tx);
  if (type === "application") {
    const row = (await rows("applications", "t.deleted_at IS NULL AND t.uuid = $1", [uuid]))[0];
    return row ? { type, id: rowValue(row, "id"), morph: APPLICATION_MORPH_CLASS } : null;
  }
  if (type === "database") {
    const found = await findApiDatabase(tx, uuid);
    return found ? { type, id: rowValue(found.row, "id"), morph: DATABASE_TABLES[found.engine].morphClass } : null;
  }
  const row = (await rows("services", "t.deleted_at IS NULL AND t.uuid = $1 AND t.environment_id IN (SELECT e.id FROM deploy.environments e JOIN deploy.projects p ON p.id = e.project_id)", [uuid]))[0];
  return row ? { type, id: rowValue(row, "id"), morph: SERVICE_MORPH_CLASS } : null;
}

/** The resource and uuid arguments of a primary resource tool, resolved, or the error Coolify answers. */
async function primaryResource(tx: SqlExecutor, args: Record<string, unknown>): Promise<{ resource: PrimaryResource; uuid: string } | NativeToolResult> {
  const { resource: type, uuid } = args;
  if (typeof type !== "string" || !(PRIMARY_RESOURCE_TYPES as readonly string[]).includes(type)) return fail("resource must be one of: application, database, service.");
  if (typeof uuid !== "string" || uuid === "") return fail("uuid argument is required.");
  const resource = await resolveTeamResource(tx, type as PrimaryResourceType, uuid);
  if (!resource) return fail(`${ucfirst(type)} [${uuid}] not found.`, { resource_uuid: uuid });
  return { resource, uuid };
}

// ── list_env_keys ────────────────────────────────────────────────────────────

/**
 * ListEnvKeys::handle(): environment_variables, then an application's environment_variables_preview (an application's
 * environment_variables are its non-preview ones), unique by uuid, without values.
 */
export const listEnvKeys: NativeTool = async (tx, _c, args) => {
  const found = await primaryResource(tx, args);
  if ("ok" in found) return found;
  const { resource, uuid } = found;
  type Variable = { uuid: string | null; key: string; is_preview: boolean | null; is_literal: boolean | null; is_multiline: boolean | null; is_runtime: boolean | null; is_buildtime: boolean | null; is_shown_once: boolean | null; comment: string | null };
  const select = (where: string) =>
    tx.execute<Variable>(
      `SELECT uuid, key, is_preview, is_literal, is_multiline, is_runtime, is_buildtime, is_shown_once, comment FROM deploy.environment_variables
        WHERE resourceable_type = $1 AND resourceable_id = $2${where} ORDER BY id`,
      [resource.morph, resource.id],
    );
  const variables =
    resource.type === "application" ? [...(await select(" AND is_preview = false")).rows, ...(await select(" AND is_preview = true")).rows] : (await select("")).rows;
  const seen = new Set<string>();
  const keys = [];
  for (const v of variables) {
    // unique(fn ($env) => $env->uuid ?? ($env->key.'|'.((int) $env->is_preview)))
    const id = v.uuid ?? `${v.key}|${v.is_preview ? 1 : 0}`;
    if (seen.has(id)) continue;
    seen.add(id);
    keys.push({
      uuid: v.uuid,
      key: v.key,
      is_preview: Boolean(v.is_preview),
      is_literal: Boolean(v.is_literal ?? false),
      is_multiline: Boolean(v.is_multiline ?? false),
      is_runtime: Boolean(v.is_runtime ?? true),
      is_buildtime: Boolean(v.is_buildtime ?? true),
      is_shown_once: Boolean(v.is_shown_once ?? false),
      comment: v.comment,
    });
  }
  return { ok: true, data: { resource: resource.type, uuid, keys }, context: { resource_uuid: uuid } };
};

// ── list_shared_env_keys ─────────────────────────────────────────────────────

/** ListSharedEnvKeys::handle() */
export const listSharedEnvKeys: NativeTool = async (tx, _c, args) => {
  const { scope, project_uuid: projectUuid } = args;
  let uuid = args.uuid;
  if (typeof scope !== "string" || !["project", "environment"].includes(scope)) return fail("scope must be project or environment.");
  if (typeof uuid !== "string" || uuid === "") return fail("uuid argument is required.");
  const rows = rowsOf(tx);
  let scopeId: unknown;
  if (scope === "project") {
    const project = (await rows("projects", "t.uuid = $1", [uuid]))[0];
    if (!project) return fail(`Project [${uuid}] not found.`, { resource_uuid: uuid });
    scopeId = rowValue(project, "id");
  } else {
    // Environment::ownedByCurrentTeamAPI($teamId)->where('uuid', $uuid)->first()
    let environment: ApiRow | undefined = (await rows("environments", "t.uuid = $1 AND t.project_id IN (SELECT p.id FROM deploy.projects p)", [uuid]))[0];
    if (!environment && typeof projectUuid === "string" && projectUuid !== "") {
      // Also by name under project_uuid.
      const project = (await rows("projects", "t.uuid = $1", [projectUuid]))[0];
      if (project) environment = (await rows("environments", "t.project_id = $1 AND (t.uuid = $2 OR t.name = $2)", [rowValue(project, "id"), uuid]))[0];
    }
    if (!environment) return fail(`Environment [${uuid}] not found.`, { resource_uuid: uuid });
    scopeId = rowValue(environment, "id");
    uuid = String(rowValue(environment, "uuid"));
  }
  const column = scope === "project" ? "project_id" : "environment_id";
  const vars = (
    await tx.execute<{ key: string; is_literal: boolean | null; is_multiline: boolean | null; is_shown_once: boolean | null; comment: string | null; type: string }>(
      `SELECT key, is_literal, is_multiline, is_shown_once, comment, type FROM deploy.shared_environment_variables WHERE ${column} = $1 AND type = $2 ORDER BY key, id`,
      [scopeId, scope],
    )
  ).rows;
  const keys = vars.map((v) => ({
    key: v.key,
    is_literal: Boolean(v.is_literal ?? false),
    is_multiline: Boolean(v.is_multiline ?? false),
    is_shown_once: Boolean(v.is_shown_once ?? false),
    comment: v.comment,
    type: v.type,
  }));
  return { ok: true, data: { scope, uuid, keys }, context: { resource_uuid: uuid } };
};

// ── list_storages ────────────────────────────────────────────────────────────

type Persistent = { uuid: string | null; name: string; mount_path: string; host_path: string | null };

const persistentOf = async (tx: SqlExecutor, morph: string, id: unknown) =>
  (await tx.execute<Persistent>("SELECT uuid, name, mount_path, host_path FROM deploy.local_persistent_volumes WHERE resource_type = $1 AND resource_id = $2 ORDER BY id", [morph, id])).rows;

/**
 * ListStorages::handle(): an application's or a database's persistent and file storages; a service has neither of its
 * own, so its list is its applications' and databases' persistent storages, each with its owner.
 */
export const listStorages: NativeTool = async (tx, _c, args) => {
  const found = await primaryResource(tx, args);
  if ("ok" in found) return found;
  const { resource, uuid } = found;
  let persistent: Record<string, unknown>[] = [];
  let files: Record<string, unknown>[] = [];
  if (resource.type !== "service") {
    // LocalPersistentVolume has no is_directory column: `$s->is_directory ?? null`.
    persistent = (await persistentOf(tx, resource.morph, resource.id)).map((s) => scrubSensitive({ uuid: s.uuid, name: s.name, mount_path: s.mount_path, host_path: s.host_path, is_directory: null }));
    files = (
      await tx.execute<{ uuid: string | null; mount_path: string; is_directory: boolean | null }>(
        "SELECT uuid, mount_path, is_directory FROM deploy.local_file_volumes WHERE resource_type = $1 AND resource_id = $2 ORDER BY id",
        [resource.morph, resource.id],
      )
    ).rows.map((s) => scrubSensitive({ uuid: s.uuid, name: null, mount_path: s.mount_path, is_directory: s.is_directory === null ? null : Boolean(s.is_directory) }));
  } else {
    for (const [table, morph, owner] of [
      ["service_applications", "App\\Models\\ServiceApplication", "service_application"],
      ["service_databases", "App\\Models\\ServiceDatabase", "service_database"],
    ] as const) {
      const parts = (await tx.execute<{ id: string; uuid: string }>(`SELECT id, uuid FROM deploy.${table} WHERE service_id = $1 AND deleted_at IS NULL ORDER BY id`, [resource.id])).rows;
      for (const part of parts) {
        for (const s of await persistentOf(tx, morph, part.id)) {
          persistent.push(scrubSensitive({ uuid: s.uuid, name: s.name, mount_path: s.mount_path, host_path: s.host_path, owner: `${owner}:${part.uuid}` }));
        }
      }
    }
  }
  return { ok: true, data: { resource: resource.type, uuid, persistent_storages: persistent, file_storages: files }, context: { resource_uuid: uuid } };
};

export const CONFIG_TOOLS: Record<string, NativeTool> = {
  list_env_keys: listEnvKeys,
  list_shared_env_keys: listSharedEnvKeys,
  list_storages: listStorages,
};
