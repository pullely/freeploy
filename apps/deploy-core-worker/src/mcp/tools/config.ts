// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListEnvKeys,ListSharedEnvKeys,ListStorages,ListScheduledTasks,
// ListScheduledTaskExecutions}.php and
// app/Mcp/Concerns/ResolvesResource.php (resolveTeamResource) (Apache-2.0), modified.
//
// freeploy-mcp-server MC2 (mc2-config, parts A and B): a resource's variable keys (never values), a project's or an
// environment's shared variable keys, a resource's storages (never file contents), and an application's or a service's
// scheduled tasks and their executions (commands and messages only with read:sensitive). The rows are the org's within
// withOrg(), where a member's access grants confine them as Coolify's canAccess(Read) does.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { APPLICATION_MORPH_CLASS, DATABASE_TABLES, SERVICE_MORPH_CLASS, type ApiRow } from "@saas/db/deploy";
import { paginationArgs, paginationMeta, scrubSensitive, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { rowsOf } from "../../api-v1/context.js";
import { rowValue } from "../../api-v1/models.js";
import { findApiDatabase } from "../../api-v1/databases.js";
import { redactSensitiveText } from "../../helpers/remote-process.js";
import type { NativeTool, NativeToolContext } from "../native.js";
import { phpInt } from "./deployments.js";
import { utcDate } from "./servers.js";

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

// ── list_scheduled_tasks, list_scheduled_task_executions ─────────────────────

/** ResolvesResource::$scheduledTaskResourceTypes */
const SCHEDULED_TASK_RESOURCE_TYPES = ["application", "service"] as const;

/** The resource and uuid arguments of a scheduled task tool, resolved, or the error Coolify answers. */
async function scheduledTaskResource(tx: SqlExecutor, args: Record<string, unknown>, requireTaskUuid = false): Promise<{ resource: PrimaryResource; uuid: string } | NativeToolResult> {
  const { resource: type, uuid, task_uuid: taskUuid } = args;
  if (typeof type !== "string" || !(SCHEDULED_TASK_RESOURCE_TYPES as readonly string[]).includes(type)) return fail("resource must be one of: application, service.");
  if (typeof uuid !== "string" || uuid === "") return fail("uuid argument is required.");
  if (requireTaskUuid && (typeof taskUuid !== "string" || taskUuid === "")) return fail("task_uuid argument is required.");
  const resource = await resolveTeamResource(tx, type as PrimaryResourceType, uuid);
  if (!resource) return fail(`${ucfirst(type)} [${uuid}] not found.`, { resource_uuid: uuid });
  return { resource, uuid };
}

/** $token->can('root') || $token->can('read:sensitive'): the token's own abilities; lacking them never fails the tool. */
const tokenReadsSensitive = (c: NativeToolContext) => c.abilities.includes("root") || c.abilities.includes("read:sensitive");

const taskColumn = (resource: PrimaryResource) => (resource.type === "application" ? "application_id" : "service_id");

/** ListScheduledTasks::handle() */
export const listScheduledTasks: NativeTool = async (tx, c, args) => {
  const found = await scheduledTaskResource(tx, args);
  if ("ok" in found) return found;
  const { resource, uuid } = found;
  const includeCommand = tokenReadsSensitive(c);
  const rows = (
    await tx.execute<{ uuid: string; name: string; enabled: boolean; frequency: string; container: string | null; timeout: number | string; use_shell: boolean; command: string }>(
      `SELECT uuid, name, enabled, frequency, container, timeout, use_shell, command FROM deploy.scheduled_tasks WHERE ${taskColumn(resource)} = $1 ORDER BY id`,
      [resource.id],
    )
  ).rows;
  const tasks = rows.map((t) => {
    // casts: enabled boolean, timeout integer, use_shell boolean
    const row: Record<string, unknown> = {
      uuid: t.uuid,
      name: t.name,
      enabled: Boolean(t.enabled),
      frequency: t.frequency,
      container: t.container,
      timeout: phpInt(t.timeout),
      use_shell: Boolean(t.use_shell),
      command_included: includeCommand,
    };
    if (includeCommand) row.command = t.command;
    return scrubSensitive(row);
  });
  return { ok: true, data: { resource: resource.type, uuid, tasks, command_included: includeCommand }, context: { resource_uuid: uuid } };
};

/** ListScheduledTaskExecutions::handle() */
export const listScheduledTaskExecutions: NativeTool = async (tx, c, args) => {
  const found = await scheduledTaskResource(tx, args, true);
  if ("ok" in found) return found;
  const { resource, uuid } = found;
  const taskUuid = args.task_uuid as string;
  const task = (await tx.execute<{ id: string }>(`SELECT id FROM deploy.scheduled_tasks WHERE uuid = $1 AND ${taskColumn(resource)} = $2 ORDER BY id LIMIT 1`, [taskUuid, resource.id])).rows[0];
  if (!task) return fail(`Scheduled task [${taskUuid}] not found.`, { resource_uuid: taskUuid });

  // Free-form execution output can embed secrets; gate like get_logs / task commands.
  const includeMessage = tokenReadsSensitive(c);
  const page = paginationArgs(args);
  const total = Number((await tx.execute<{ n: string }>("SELECT count(*) AS n FROM deploy.scheduled_task_executions WHERE scheduled_task_id = $1", [task.id])).rows[0]!.n);
  const executions = (
    await tx.execute<{ uuid: string | null; status: string | null; message: string | null; created_at: string | null; updated_at: string | null }>(
      `SELECT uuid, status, message, created_at::text AS created_at, updated_at::text AS updated_at FROM deploy.scheduled_task_executions
        WHERE scheduled_task_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
      [task.id, page.per_page, page.offset],
    )
  ).rows.map((ex) => {
    const row: Record<string, unknown> = {
      uuid: ex.uuid ?? null,
      status: ex.status ?? null,
      message_included: includeMessage,
      created_at: utcDate(ex.created_at),
      updated_at: utcDate(ex.updated_at),
    };
    if (includeMessage) row.message = typeof ex.message === "string" ? redactSensitiveText(ex.message) : ex.message;
    return scrubSensitive(row);
  });
  return {
    ok: true,
    data: { resource: resource.type, uuid, task_uuid: taskUuid, message_included: includeMessage, executions },
    pagination: paginationMeta("list_scheduled_task_executions", page, total, { resource: resource.type, uuid, task_uuid: taskUuid }),
    context: { resource_uuid: taskUuid },
  };
};

export const CONFIG_TOOLS: Record<string, NativeTool> = {
  list_env_keys: listEnvKeys,
  list_shared_env_keys: listSharedEnvKeys,
  list_storages: listStorages,
  list_scheduled_tasks: listScheduledTasks,
  list_scheduled_task_executions: listScheduledTaskExecutions,
};
