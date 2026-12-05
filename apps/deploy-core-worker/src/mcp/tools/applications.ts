// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListApplications,GetApplication,ListApplicationPreviews}.php
// (Apache-2.0), modified.
//
// freeploy-mcp-server MC2 (mc2-applications): the application read tools that run in deploy-core. An application is
// one of the org's not deleted (Application::ownedByCurrentTeamAPI(); SoftDeletes).
import type { ApiRow } from "@saas/db/deploy";
import { APPLICATION_MORPH_CLASS } from "@saas/db/deploy";
import { phpJsonEncode, sqlDate } from "@saas/contracts/coolify-api";
import { actionsForApplication, paginationArgs, paginationMeta, scrubSensitive, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { rowsOf } from "../../api-v1/context.js";
import { APPLICATION_COMMAND_AND_CONFIGURATION, rowValue } from "../../api-v1/models.js";
import { applicationStatus, applicationToArray } from "../../api-v1/applications.js";
import type { NativeTool } from "../native.js";
import { utcDate } from "./servers.js";

const STANDALONE_DOCKER = "App\\Models\\StandaloneDocker";
const SWARM_DOCKER = "App\\Models\\SwarmDocker";

const fail = (error: string, context?: Record<string, unknown>): NativeToolResult => ({ ok: false, error, ...(context ? { context } : {}) });
const isUuid = (v: unknown): v is string => typeof v === "string" && v !== "";
/** A non-empty string after trim(): the tag, status and name filters. */
const isFilled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
/** strtolower(): ASCII only. */
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

// ── list_applications ────────────────────────────────────────────────────────

/** ListApplications::handle() */
export const listApplications: NativeTool = async (tx, _c, args) => {
  const { tag, project_uuid: projectUuid, environment_uuid: environmentUuid, server_uuid: serverUuid, status, name } = args;
  if (tag !== undefined && tag !== null && !isFilled(tag)) return fail("tag argument must be a non-empty string.");
  if (projectUuid !== undefined && projectUuid !== null && !isUuid(projectUuid)) return fail("project_uuid must be a non-empty string.");
  if (environmentUuid !== undefined && environmentUuid !== null && !isUuid(environmentUuid)) return fail("environment_uuid must be a non-empty string.");
  if (serverUuid !== undefined && serverUuid !== null && !isUuid(serverUuid)) return fail("server_uuid must be a non-empty string.");
  if (status !== undefined && status !== null && !isFilled(status)) return fail("status must be a non-empty string.");
  if (name !== undefined && name !== null && !isFilled(name)) return fail("name argument must be a non-empty string.");

  const page = paginationArgs(args);
  const where = ["a.deleted_at IS NULL"];
  const params: unknown[] = [];
  const bind = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (isFilled(tag)) {
    where.push(`EXISTS (SELECT 1 FROM deploy.taggables tg JOIN deploy.tags t ON t.id = tg.tag_id WHERE tg.taggable_type = ${bind(APPLICATION_MORPH_CLASS)} AND tg.taggable_id = a.id AND t.name = ${bind(tag)})`);
  }
  // An unknown project, environment or server matches nothing (whereRaw('1 = 0')).
  if (isUuid(projectUuid)) where.push(`e.project_id = (SELECT p.id FROM deploy.projects p WHERE p.uuid = ${bind(projectUuid)})`);
  if (isUuid(environmentUuid)) where.push(`a.environment_id = (SELECT x.id FROM deploy.environments x JOIN deploy.projects xp ON xp.id = x.project_id WHERE x.uuid = ${bind(environmentUuid)} LIMIT 1)`);
  if (isUuid(serverUuid)) {
    const server = `(SELECT s.id FROM deploy.servers s WHERE s.deleted_at IS NULL AND s.uuid = ${bind(serverUuid)})`;
    where.push(
      `((a.destination_type = ${bind(STANDALONE_DOCKER)} AND a.destination_id IN (SELECT d.id FROM deploy.standalone_dockers d WHERE d.server_id = ${server}))` +
        ` OR (a.destination_type = ${bind(SWARM_DOCKER)} AND a.destination_id IN (SELECT d.id FROM deploy.swarm_dockers d WHERE d.server_id = ${server})))`,
    );
  }
  // whereRaw('LOWER(status) LIKE ?', ['%'.strtolower($status).'%']): the value's own % and _ stay wildcards.
  if (isFilled(status)) where.push(`LOWER(a.status) LIKE ${bind(`%${asciiLower(status)}%`)}`);
  if (isFilled(name)) where.push(`LOWER(a.name) LIKE ${bind(`%${asciiLower(name)}%`)}`);

  const from = `deploy.applications a LEFT JOIN deploy.environments e ON e.id = a.environment_id LEFT JOIN deploy.projects p ON p.id = e.project_id WHERE ${where.join(" AND ")}`;
  const total = Number((await tx.execute<{ n: string }>(`SELECT count(*) AS n FROM ${from}`, params)).rows[0]!.n);
  const rows = (
    await tx.execute<{ id: string; uuid: string; name: string; status: string | null; fqdn: string | null; git_repository: string | null; project_uuid: string | null; project_name: string | null; environment_name: string | null; environment_uuid: string | null }>(
      `SELECT a.id, a.uuid, a.name, a.status, a.fqdn, a.git_repository, p.uuid AS project_uuid, p.name AS project_name, e.name AS environment_name, e.uuid AS environment_uuid
         FROM ${from} ORDER BY a.name, a.id LIMIT ${bind(page.per_page)} OFFSET ${bind(page.offset)}`,
      params,
    )
  ).rows;
  const statusOf = rowsOf(tx);
  const data = [];
  for (const a of rows) {
    data.push({
      uuid: a.uuid,
      name: a.name,
      // The status accessor: with the additional servers' statuses.
      status: await applicationStatus(statusOf, [["id", a.id], ["status", a.status]] as ApiRow),
      fqdn: a.fqdn,
      git_repository: a.git_repository,
      project_uuid: a.project_uuid,
      project_name: a.project_name,
      environment_name: a.environment_name,
      environment_uuid: a.environment_uuid,
    });
  }
  const extra: Record<string, unknown> = {};
  for (const [k, v] of [["tag", tag], ["project_uuid", projectUuid], ["environment_uuid", environmentUuid], ["server_uuid", serverUuid], ["status", status], ["name", name]] as const) {
    if (v !== undefined && v !== null) extra[k] = v;
  }
  return { ok: true, data, pagination: paginationMeta("list_applications", page, total, extra) };
};

// ── get_application ──────────────────────────────────────────────────────────

/** Application::ownedByCurrentTeamAPI($teamId)->where('uuid', $uuid)->first() */
async function applicationRow(tx: Parameters<NativeTool>[0], uuid: string): Promise<ApiRow | null> {
  return (await rowsOf(tx)("applications", "t.deleted_at IS NULL AND t.uuid = $1", [uuid]))[0] ?? null;
}

/**
 * GetApplication::handle(): toArray() with no relation, the commands and configuration made visible for a token that
 * may read secrets, scrubbed. redactLockedApiResourceValues() changes nothing here: docker_compose stays hidden.
 */
export const getApplication: NativeTool = async (tx, c, args) => {
  const uuid = args.uuid;
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  const row = await applicationRow(tx, uuid);
  if (!row) return fail(`Application [${uuid}] not found.`, { resource_uuid: uuid });
  const visible = c.canReadSensitive ? APPLICATION_COMMAND_AND_CONFIGURATION : [];
  const model = await applicationToArray(tx, row, visible);
  const data = scrubSensitive(JSON.parse(phpJsonEncode(model)) as Record<string, unknown>, visible);
  return { ok: true, data, actions: actionsForApplication(uuid, typeof data.status === "string" ? data.status : null), context: { resource_uuid: uuid } };
};

// ── list_application_previews ────────────────────────────────────────────────

/** ListApplicationPreviews::handle(): the previews (not deleted) by pull request, newest first. */
export const listApplicationPreviews: NativeTool = async (tx, _c, args) => {
  const uuid = args.uuid;
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  const row = await applicationRow(tx, uuid);
  if (!row) return fail(`Application [${uuid}] not found.`, { resource_uuid: uuid });
  const page = paginationArgs(args);
  const appId = rowValue(row, "id");
  const total = Number((await tx.execute<{ n: string }>("SELECT count(*) AS n FROM deploy.application_previews WHERE application_id = $1 AND deleted_at IS NULL", [appId])).rows[0]!.n);
  const previews = (
    await tx.execute<Record<string, unknown>>(
      `SELECT uuid, pull_request_id, pull_request_html_url, fqdn, status, git_type, docker_registry_image_tag,
              last_online_at::text AS last_online_at, created_at::text AS created_at, updated_at::text AS updated_at
         FROM deploy.application_previews WHERE application_id = $1 AND deleted_at IS NULL
        ORDER BY pull_request_id DESC, id LIMIT $2 OFFSET $3`,
      [appId, page.per_page, page.offset],
    )
  ).rows.map((p) =>
    scrubSensitive({
      uuid: p.uuid,
      pull_request_id: p.pull_request_id === null ? null : Number(p.pull_request_id),
      pull_request_html_url: p.pull_request_html_url,
      fqdn: p.fqdn,
      status: p.status,
      git_type: p.git_type,
      docker_registry_image_tag: p.docker_registry_image_tag,
      // No cast: the column as PostgreSQL gives it to Eloquent.
      last_online_at: p.last_online_at === null ? null : sqlDate(`${String(p.last_online_at).replace(" ", "T")}Z`),
      created_at: utcDate(p.created_at),
      updated_at: utcDate(p.updated_at),
    }),
  );
  return {
    ok: true,
    data: { application_uuid: uuid, previews },
    actions: [
      { tool: "get_application", args: { uuid }, hint: "Parent application" },
      { tool: "list_deployments", args: { application_uuid: uuid }, hint: "Deployments (includes PR deploys)" },
    ],
    pagination: paginationMeta("list_application_previews", page, total, { uuid }),
    context: { resource_uuid: uuid },
  };
};

export const APPLICATION_TOOLS: Record<string, NativeTool> = {
  list_applications: listApplications,
  get_application: getApplication,
  list_application_previews: listApplicationPreviews,
};
