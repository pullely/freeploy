// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListDatabases,GetDatabase,ListDatabaseBackups,ListBackupExecutions}.php
// (Apache-2.0), modified.
//
// freeploy-mcp-server MC2 (mc2-databases): the standalone database read tools that run in deploy-core. A database is
// one of the org's, of any of the nine engines, not deleted (queryDatabaseByUuidWithinTeam(); SoftDeletes).
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { DATABASE_ENGINES, DATABASE_TABLES, selectedBackupStorages } from "@saas/db/deploy";
import { phpJsonEncode } from "@saas/contracts/coolify-api";
import { actionsForDatabase, paginationArgs, paginationMeta, scrubSensitive, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { databaseConfigurationAttributes, databaseToArray, findApiDatabase, type FoundDatabase } from "../../api-v1/databases.js";
import { rowValue } from "../../api-v1/models.js";
import { redactSensitiveText } from "../../helpers/remote-process.js";
import type { NativeTool } from "../native.js";
import { phpInt } from "./deployments.js";
import { utcDate } from "./servers.js";

const STANDALONE_DOCKER = "App\\Models\\StandaloneDocker";
const SWARM_DOCKER = "App\\Models\\SwarmDocker";

const fail = (error: string, context?: Record<string, unknown>): NativeToolResult => ({ ok: false, error, ...(context ? { context } : {}) });
const isUuid = (v: unknown): v is string => typeof v === "string" && v !== "";
/** A non-empty string after trim(): the status and name filters. */
const isFilled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
/** strtolower(): ASCII only. */
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** queryDatabaseByUuidWithinTeam() */
async function teamDatabase(tx: SqlExecutor, uuid: string): Promise<FoundDatabase | null> {
  return findApiDatabase(tx, uuid);
}

// ── list_databases ───────────────────────────────────────────────────────────

/** ListDatabases::handle() */
export const listDatabases: NativeTool = async (tx, _c, args) => {
  const { project_uuid: projectUuid, environment_uuid: environmentUuid, server_uuid: serverUuid, status, name } = args;
  if (projectUuid !== undefined && projectUuid !== null && !isUuid(projectUuid)) return fail("project_uuid must be a non-empty string.");
  if (environmentUuid !== undefined && environmentUuid !== null && !isUuid(environmentUuid)) return fail("environment_uuid must be a non-empty string.");
  if (serverUuid !== undefined && serverUuid !== null && !isUuid(serverUuid)) return fail("server_uuid must be a non-empty string.");
  if (status !== undefined && status !== null && !isFilled(status)) return fail("status must be a non-empty string.");
  if (name !== undefined && name !== null && !isFilled(name)) return fail("name argument must be a non-empty string.");

  const page = paginationArgs(args);
  const extra: Record<string, unknown> = {};
  for (const [k, v] of [["project_uuid", projectUuid], ["environment_uuid", environmentUuid], ["server_uuid", serverUuid], ["status", status], ["name", name]] as const) {
    if (v !== undefined && v !== null) extra[k] = v;
  }
  const empty: NativeToolResult = { ok: true, data: [], pagination: paginationMeta("list_databases", page, 0, extra) };

  // The team's projects (one, with project_uuid), their environments (one, with environment_uuid).
  const projects = (await tx.execute<{ id: string }>(`SELECT id FROM deploy.projects${isUuid(projectUuid) ? " WHERE uuid = $1" : ""}`, isUuid(projectUuid) ? [projectUuid] : [])).rows.map((p) => String(p.id));
  if (projects.length === 0) return empty;
  let environments: string[];
  if (isUuid(environmentUuid)) {
    const env = (await tx.execute<{ id: string; project_id: string }>("SELECT e.id, e.project_id FROM deploy.environments e JOIN deploy.projects p ON p.id = e.project_id WHERE e.uuid = $1 LIMIT 1", [environmentUuid])).rows[0];
    if (!env || !projects.includes(String(env.project_id))) return empty;
    environments = [String(env.id)];
  } else {
    environments = (await tx.execute<{ id: string }>("SELECT id FROM deploy.environments WHERE project_id = ANY($1)", [projects])).rows.map((e) => String(e.id));
  }
  if (environments.length === 0) return empty;

  // A server's destinations, standalone and swarm apart so overlapping ids cannot cross-match.
  let destinations: { standalone: string[]; swarm: string[] } | null = null;
  if (isUuid(serverUuid)) {
    const server = (await tx.execute<{ id: string }>("SELECT id FROM deploy.servers WHERE deleted_at IS NULL AND uuid = $1 LIMIT 1", [serverUuid])).rows[0];
    if (!server) return empty;
    const ids = async (table: string) => (await tx.execute<{ id: string }>(`SELECT id FROM deploy.${table} WHERE server_id = $1`, [server.id])).rows.map((d) => String(d.id));
    destinations = { standalone: await ids("standalone_dockers"), swarm: await ids("swarm_dockers") };
  }

  const params: unknown[] = [environments];
  const bind = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const conditions = (t: string): string => {
    const where = [`${t}.deleted_at IS NULL`, `${t}.environment_id = ANY($1)`];
    if (destinations) {
      const any: string[] = [];
      if (destinations.standalone.length) any.push(`(${t}.destination_type = ${bind(STANDALONE_DOCKER)} AND ${t}.destination_id = ANY(${bind(destinations.standalone)}))`);
      if (destinations.swarm.length) any.push(`(${t}.destination_type = ${bind(SWARM_DOCKER)} AND ${t}.destination_id = ANY(${bind(destinations.swarm)}))`);
      where.push(any.length ? `(${any.join(" OR ")})` : "1 = 0");
    }
    // whereRaw("LOWER(…) LIKE ?", ['%'.strtolower($v).'%']): the value's own % and _ stay wildcards.
    if (isFilled(name)) where.push(`LOWER(${t}.name) LIKE ${bind(`%${asciiLower(name)}%`)}`);
    if (isFilled(status)) where.push(`LOWER(${t}.status) LIKE ${bind(`%${asciiLower(status)}%`)}`);
    return where.join(" AND ");
  };
  const union = DATABASE_ENGINES.map((engine) => {
    const t = `d_${engine}`;
    return `SELECT ${t}.uuid, ${t}.name, ${t}.status, 'standalone-${engine}' AS type, p.uuid AS project_uuid, p.name AS project_name
      FROM deploy.${DATABASE_TABLES[engine].table} ${t} JOIN deploy.environments e ON ${t}.environment_id = e.id JOIN deploy.projects p ON e.project_id = p.id
     WHERE ${conditions(t)}`;
  }).join(" UNION ALL ");

  const total = Number((await tx.execute<{ n: string }>(`SELECT count(*) AS n FROM (${union}) databases`, params)).rows[0]!.n);
  const rows = (
    await tx.execute<{ uuid: string; name: string; status: string | null; type: string; project_uuid: string; project_name: string }>(
      `SELECT * FROM (${union}) databases ORDER BY name, uuid LIMIT ${bind(page.per_page)} OFFSET ${bind(page.offset)}`,
      params,
    )
  ).rows;
  const data = rows.map((r) => ({ uuid: r.uuid, name: r.name, status: r.status, type: r.type, project_uuid: r.project_uuid, project_name: r.project_name }));
  return { ok: true, data, pagination: paginationMeta("list_databases", page, total, extra) };
};

// ── get_database ─────────────────────────────────────────────────────────────

/** GetDatabase::handle(): toArray() with no relation, the configuration made visible for a token that may read secrets, scrubbed. */
export const getDatabase: NativeTool = async (tx, c, args) => {
  const uuid = args.uuid;
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  const found = await teamDatabase(tx, uuid);
  if (!found) return fail(`Database [${uuid}] not found.`, { resource_uuid: uuid });
  const visible = c.canReadSensitive ? databaseConfigurationAttributes(found.engine) : [];
  const model = await databaseToArray(tx, found, visible);
  // redactLockedApiResourceValues(): the connection URLs are hidden here, so nothing is left to redact.
  const data = scrubSensitive(JSON.parse(phpJsonEncode(model)) as Record<string, unknown>, visible);
  return { ok: true, data, actions: actionsForDatabase(uuid, typeof data.status === "string" ? data.status : null), context: { resource_uuid: uuid } };
};

// ── list_database_backups ────────────────────────────────────────────────────

/** ScheduledDatabaseBackup::ownedByCurrentTeamAPI($teamId)->where(database)->get(): newest first. */
export const listDatabaseBackups: NativeTool = async (tx, _c, args) => {
  const uuid = args.uuid;
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  const found = await teamDatabase(tx, uuid);
  if (!found) return fail(`Database [${uuid}] not found.`, { resource_uuid: uuid });
  const backups = (
    await tx.execute<Record<string, unknown>>(
      `SELECT b.id, b.uuid, b.enabled, b.frequency, b.database_backup_retention_amount_locally, b.save_s3, s.uuid AS s3_storage_uuid,
              b.created_at::text AS created_at, b.updated_at::text AS updated_at
         FROM deploy.scheduled_database_backups b LEFT JOIN deploy.s3_storages s ON s.id = b.s3_storage_id
        WHERE b.database_id = $1 AND b.database_type = $2
        ORDER BY b.created_at DESC`,
      [rowValue(found.row, "id"), DATABASE_TABLES[found.engine].morphClass],
    )
  ).rows;
  const data = [];
  for (const b of backups) {
    data.push(
      scrubSensitive({
        uuid: b.uuid,
        enabled: b.enabled ?? null,
        frequency: b.frequency ?? null,
        database_backup_retention_amount_locally: b.database_backup_retention_amount_locally ?? null,
        save_s3: b.save_s3 ?? null,
        s3_storage_uuid: b.s3_storage_uuid ?? null,
        s3_storage_uuids: (await selectedBackupStorages(tx, String(b.id))).map((s) => s.uuid),
        created_at: utcDate(b.created_at),
        updated_at: utcDate(b.updated_at),
      }),
    );
  }
  return { ok: true, data: { database_uuid: uuid, backups: data }, context: { resource_uuid: uuid } };
};

// ── list_backup_executions ───────────────────────────────────────────────────

/** ListBackupExecutions::handle(): a schedule's runs, newest first; the messages only for a root or read:sensitive token. */
export const listBackupExecutions: NativeTool = async (tx, c, args) => {
  const databaseUuid = args.database_uuid;
  const backupUuid = args.scheduled_backup_uuid;
  if (!isUuid(databaseUuid)) return fail("database_uuid argument is required.");
  if (!isUuid(backupUuid)) return fail("scheduled_backup_uuid argument is required.");
  const found = await teamDatabase(tx, databaseUuid);
  if (!found) return fail(`Database [${databaseUuid}] not found.`, { resource_uuid: databaseUuid });
  const backup = (
    await tx.execute<{ id: string }>("SELECT id FROM deploy.scheduled_database_backups WHERE uuid = $1 AND database_id = $2 AND database_type = $3 ORDER BY created_at DESC LIMIT 1", [
      backupUuid,
      rowValue(found.row, "id"),
      DATABASE_TABLES[found.engine].morphClass,
    ])
  ).rows[0];
  if (!backup) return fail(`Backup schedule [${backupUuid}] not found.`, { resource_uuid: backupUuid });

  // $token->can('root') || $token->can('read:sensitive'): the token's own abilities, not the role check.
  const includeMessage = c.abilities.includes("root") || c.abilities.includes("read:sensitive");
  const page = paginationArgs(args);
  const total = Number((await tx.execute<{ n: string }>("SELECT count(*) AS n FROM deploy.scheduled_database_backup_executions WHERE scheduled_database_backup_id = $1", [backup.id])).rows[0]!.n);
  const executions = (
    await tx.execute<Record<string, unknown>>(
      `SELECT uuid, status, message, size, filename, created_at::text AS created_at, updated_at::text AS updated_at
         FROM deploy.scheduled_database_backup_executions WHERE scheduled_database_backup_id = $1
        ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
      [backup.id, page.per_page, page.offset],
    )
  ).rows.map((ex) => {
    const row: Record<string, unknown> = {
      uuid: ex.uuid ?? null,
      status: ex.status ?? null,
      message_included: includeMessage,
      // 'size' => 'integer'
      size: ex.size === null || ex.size === undefined ? null : phpInt(ex.size),
      filename: ex.filename ?? null,
      created_at: utcDate(ex.created_at),
      updated_at: utcDate(ex.updated_at),
    };
    if (includeMessage) row.message = typeof ex.message === "string" ? redactSensitiveText(ex.message) : ex.message;
    return scrubSensitive(row);
  });
  return {
    ok: true,
    data: { database_uuid: databaseUuid, scheduled_backup_uuid: backupUuid, message_included: includeMessage, executions },
    pagination: paginationMeta("list_backup_executions", page, total, { database_uuid: databaseUuid, scheduled_backup_uuid: backupUuid }),
    context: { resource_uuid: backupUuid },
  };
};

export const DATABASE_TOOLS: Record<string, NativeTool> = {
  list_databases: listDatabases,
  get_database: getDatabase,
  list_database_backups: listDatabaseBackups,
  list_backup_executions: listBackupExecutions,
};
