// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListDeployments,GetDeployment}.php and
// app/Mcp/Resources/ApplicationResource.php (Apache-2.0), modified.
//
// freeploy-mcp-server MC2 (mc2-applications): the deployment read tools and the coolify://application/{uuid}
// resource's document, run in deploy-core. A deployment is an application_deployment_queues row; its application_id is
// a varchar, so it is matched against the application's id as text (as Coolify plucks string ids).
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { ApiRow } from "@saas/db/deploy";
import { actionsForDeployment, paginationArgs, paginationMeta, scrubSensitive, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { rowsOf } from "../../api-v1/context.js";
import { rowValue } from "../../api-v1/models.js";
import { applicationStatus } from "../../api-v1/applications.js";
import { redactSensitiveText } from "../../helpers/remote-process.js";
import type { NativeTool } from "../native.js";
import { utcDate } from "./servers.js";

const fail = (error: string, context?: Record<string, unknown>): NativeToolResult => ({ ok: false, error, ...(context ? { context } : {}) });

/** GetDeployment's log summary bounds. */
const DEFAULT_LOG_LINES = 40;
const MAX_LOG_LINES = 100;
const MAX_LOG_CHARS = 8000;

/** The columns both tools read, timestamps as text (utcDate()). */
const DEPLOYMENT_COLUMNS = `q.id, q.deployment_uuid, q.application_id, q.application_name, q.server_name, q.status, q.commit, q.commit_message,
  q.pull_request_id, q.force_rebuild, q.is_webhook, q.is_api, q.is_mcp, q.restart_only, q.rollback, q.git_type, q.deployment_url,
  q.docker_registry_image_tag, q.created_at::text AS created_at, q.updated_at::text AS updated_at, q.finished_at::text AS finished_at`;

type DeploymentRow = Record<string, unknown>;

/** pull_request_id's integer cast */
const intOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** ListDeployments::summarizeDeployment() */
function summarizeDeployment(d: DeploymentRow, applicationUuid: string | null): Record<string, unknown> {
  return scrubSensitive({
    deployment_uuid: d.deployment_uuid,
    application_uuid: applicationUuid,
    application_name: d.application_name,
    server_name: d.server_name,
    status: d.status,
    commit: d.commit,
    commit_message: d.commit_message,
    pull_request_id: intOrNull(d.pull_request_id),
    force_rebuild: d.force_rebuild,
    is_webhook: d.is_webhook,
    is_api: d.is_api,
    is_mcp: d.is_mcp,
    deployment_url: d.deployment_url,
    created_at: utcDate(d.created_at),
    updated_at: utcDate(d.updated_at),
    finished_at: utcDate(d.finished_at),
  });
}

/** Application::ownedByCurrentTeamAPI($teamId)->where('uuid', $uuid)->first() */
async function applicationRow(tx: SqlExecutor, uuid: string): Promise<ApiRow | null> {
  return (await rowsOf(tx)("applications", "t.deleted_at IS NULL AND t.uuid = $1", [uuid]))[0] ?? null;
}

// ── list_deployments ─────────────────────────────────────────────────────────

/** ListDeployments::handle() */
export const listDeployments: NativeTool = async (tx, _c, args) => {
  const applicationUuid = args.application_uuid;
  if (applicationUuid !== undefined && applicationUuid !== null && (typeof applicationUuid !== "string" || applicationUuid === "")) {
    return fail("application_uuid must be a non-empty string.");
  }
  const page = paginationArgs(args);

  if (typeof applicationUuid === "string") {
    const app = await applicationRow(tx, applicationUuid);
    if (!app) return fail(`Application [${applicationUuid}] not found.`, { resource_uuid: applicationUuid });
    const appId = String(rowValue(app, "id"));
    const total = Number((await tx.execute<{ n: string }>("SELECT count(*) AS n FROM deploy.application_deployment_queues WHERE application_id = $1", [appId])).rows[0]!.n);
    const rows = (
      await tx.execute<DeploymentRow>(
        `SELECT ${DEPLOYMENT_COLUMNS} FROM deploy.application_deployment_queues q WHERE q.application_id = $1 ORDER BY q.created_at DESC LIMIT $2 OFFSET $3`,
        [appId, page.per_page, page.offset],
      )
    ).rows;
    const uuid = String(rowValue(app, "uuid"));
    return { ok: true, data: rows.map((d) => summarizeDeployment(d, uuid)), pagination: paginationMeta("list_deployments", page, total, { application_uuid: applicationUuid }) };
  }

  const status = args.status;
  let statuses: string[] | null = ["in_progress", "queued"];
  if (typeof status === "string" && status !== "" && status !== "all") statuses = [status];
  else if (status === "all") statuses = null;

  // The team's applications (not deleted, in a project of the team), by their ids as text.
  const params: unknown[] = [];
  let where = `q.application_id IN (SELECT a.id::text FROM deploy.applications a JOIN deploy.environments e ON e.id = a.environment_id JOIN deploy.projects p ON p.id = e.project_id WHERE a.deleted_at IS NULL)`;
  if (statuses) {
    params.push(statuses);
    where += ` AND q.status = ANY($${params.length})`;
  }
  const total = Number((await tx.execute<{ n: string }>(`SELECT count(*) AS n FROM deploy.application_deployment_queues q WHERE ${where}`, params)).rows[0]!.n);
  const rows = (
    await tx.execute<DeploymentRow & { app_uuid: string | null }>(
      `SELECT ${DEPLOYMENT_COLUMNS}, a.uuid AS app_uuid FROM deploy.application_deployment_queues q
         LEFT JOIN deploy.applications a ON a.id::text = q.application_id AND a.deleted_at IS NULL
        WHERE ${where} ORDER BY q.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, page.per_page, page.offset],
    )
  ).rows;
  // array_filter(['status' => is_string($status) ? $status : null]): "" and "0" are left out too.
  const extra: Record<string, unknown> = typeof status === "string" && status !== "" && status !== "0" ? { status } : {};
  return { ok: true, data: rows.map((d) => summarizeDeployment(d, d.app_uuid ?? null)), pagination: paginationMeta("list_deployments", page, total, extra) };
};

// ── get_deployment ───────────────────────────────────────────────────────────

/** FILTER_VALIDATE_BOOLEAN: true for true, 1, "1", "true", "on", "yes" (any case, trimmed). */
export function filterBool(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === "number") return value === 1;
  if (typeof value === "string") return ["1", "true", "on", "yes"].includes(value.trim().toLowerCase());
  return false;
}

/** PHP's (int) cast of a request value. */
export function phpInt(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") {
    const m = value.match(/^[ \t\n\r\v\f]*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/);
    return m ? Math.trunc(Number(m[0].trim())) || 0 : 0;
  }
  if (Array.isArray(value)) return value.length > 0 ? 1 : 0;
  if (value !== null && typeof value === "object") return 1;
  return 0;
}

/** PHP's trim() */
const phpTrim = (s: string): string => s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");

/** PHP truthiness of a decoded JSON value. */
const truthy = (v: unknown): boolean => !(v === false || v === null || v === undefined || v === 0 || v === "" || v === "0" || (Array.isArray(v) && v.length === 0));

/** (string) of a decoded JSON value. */
const phpString = (v: unknown): string => {
  if (v === null || v === undefined || v === false) return "";
  if (v === true) return "1";
  if (typeof v === "object") return "Array";
  return String(v);
};

const encoder = new TextEncoder();
const byteLength = (s: string): number => encoder.encode(s).length;

/** GetDeployment::truncateText(): the last $max bytes. */
function truncateText(text: string, max: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= max) return text;
  return new TextDecoder().decode(bytes.slice(bytes.length - max));
}

export interface LogSummary {
  available: boolean;
  lines: number;
  truncated: boolean;
  text: string | null;
}

const UNAVAILABLE: LogSummary = { available: false, lines: 0, truncated: false, text: null };

/** GetDeployment::buildLogSummary() */
export function buildLogSummary(raw: unknown, lines: number): LogSummary {
  if (typeof raw !== "string" || phpTrim(raw) === "") return UNAVAILABLE;
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    const redacted = redactSensitiveText(raw);
    const all = redacted.split(/\r\n|\r|\n/);
    let text = all.slice(-lines).join("\n");
    const truncated = all.length > lines || byteLength(text) > MAX_LOG_CHARS;
    text = truncateText(text, MAX_LOG_CHARS);
    return { available: true, lines: text.split("\n").length, truncated, text };
  }
  // is_array(): a JSON object or list.
  if (entries === null || typeof entries !== "object") return UNAVAILABLE;
  const outputs = Object.values(entries as Record<string, unknown>)
    .filter((e): e is Record<string, unknown> => e !== null && typeof e === "object" && !truthy((e as Record<string, unknown>).hidden))
    .map((e) => {
      const type = e.type ?? "stdout";
      const prefix = type === "stderr" || type === "error" ? "[err] " : "";
      return prefix + redactSensitiveText(phpString(e.output));
    })
    .filter((line) => phpTrim(line) !== "");
  const tail = outputs.slice(Math.max(0, outputs.length - lines));
  let text = tail.join("\n");
  const truncated = outputs.length > lines || byteLength(text) > MAX_LOG_CHARS;
  text = truncateText(text, MAX_LOG_CHARS);
  return { available: true, lines: tail.length, truncated, text };
}

/**
 * GetDeployment::handle(). include_log_summary's read:sensitive check runs at the edge, before this (its audit line is
 * the denial's).
 */
export const getDeployment: NativeTool = async (tx, _c, args) => {
  const includeSummary = filterBool(args.include_log_summary);
  const uuid = args.uuid;
  if (typeof uuid !== "string" || uuid === "") return fail("uuid argument is required.");
  const deployment = (await tx.execute<DeploymentRow & { logs: string | null }>(`SELECT ${DEPLOYMENT_COLUMNS}, q.logs FROM deploy.application_deployment_queues q WHERE q.deployment_uuid = $1 LIMIT 1`, [uuid])).rows[0];
  const notFound = fail(`Deployment [${uuid}] not found.`, { resource_uuid: uuid });
  if (!deployment) return notFound;
  // $deployment->application()->withTrashed(): a deleted application still counts, but it must be the team's.
  const app = (
    await tx.execute<{ uuid: string }>(
      "SELECT a.uuid FROM deploy.applications a JOIN deploy.environments e ON e.id = a.environment_id JOIN deploy.projects p ON p.id = e.project_id WHERE a.id::text = $1 LIMIT 1",
      [String(deployment.application_id)],
    )
  ).rows[0];
  if (!app) return notFound;

  const data: Record<string, unknown> = scrubSensitive({
    deployment_uuid: deployment.deployment_uuid,
    application_uuid: app.uuid,
    application_name: deployment.application_name,
    server_name: deployment.server_name,
    status: deployment.status,
    commit: deployment.commit,
    commit_message: deployment.commit_message,
    pull_request_id: intOrNull(deployment.pull_request_id),
    force_rebuild: deployment.force_rebuild,
    is_webhook: deployment.is_webhook,
    is_api: deployment.is_api,
    is_mcp: deployment.is_mcp,
    restart_only: deployment.restart_only,
    rollback: deployment.rollback,
    git_type: deployment.git_type,
    deployment_url: deployment.deployment_url,
    docker_registry_image_tag: deployment.docker_registry_image_tag,
    created_at: utcDate(deployment.created_at),
    updated_at: utcDate(deployment.updated_at),
    finished_at: utcDate(deployment.finished_at),
  });
  if (includeSummary) {
    const lines = Math.max(1, Math.min(MAX_LOG_LINES, args.log_lines === undefined || args.log_lines === null ? DEFAULT_LOG_LINES : phpInt(args.log_lines)));
    data.log_summary = buildLogSummary(deployment.logs, lines);
  }
  return { ok: true, data, actions: actionsForDeployment(uuid, app.uuid), context: { resource_uuid: uuid } };
};

// ── coolify://application/{uuid} ─────────────────────────────────────────────

/** ApplicationResource::handle(): the application's summary, or its error (Response::error()). */
export const applicationResource: NativeTool = async (tx, _c, args) => {
  const uuid = args.uuid;
  if (typeof uuid !== "string" || uuid === "") return fail("uuid is required in resource URI.");
  const row = (
    await tx.execute<Record<string, unknown>>(
      `SELECT a.id, a.uuid, a.name, a.status, a.fqdn, a.git_repository, a.git_branch, a.build_pack,
              p.uuid AS project_uuid, p.name AS project_name, e.uuid AS environment_uuid, e.name AS environment_name
         FROM deploy.applications a JOIN deploy.environments e ON e.id = a.environment_id JOIN deploy.projects p ON p.id = e.project_id
        WHERE a.deleted_at IS NULL AND a.uuid = $1 LIMIT 1`,
      [uuid],
    )
  ).rows[0];
  if (!row) return fail(`Application [${uuid}] not found.`);
  return {
    ok: true,
    data: scrubSensitive({
      uuid: row.uuid,
      name: row.name,
      // The status accessor: with the additional servers' statuses.
      status: await applicationStatus(rowsOf(tx), [["id", row.id], ["status", row.status]] as ApiRow),
      fqdn: row.fqdn,
      git_repository: row.git_repository,
      git_branch: row.git_branch,
      build_pack: row.build_pack,
      project_uuid: row.project_uuid,
      project_name: row.project_name,
      environment_uuid: row.environment_uuid,
      environment_name: row.environment_name,
    }),
  };
};

export const DEPLOYMENT_TOOLS: Record<string, NativeTool> = {
  list_deployments: listDeployments,
  get_deployment: getDeployment,
  application_resource: applicationResource,
};
