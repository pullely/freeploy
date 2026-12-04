// Derived from coollabsio/coolify@91b7e3e:bootstrap/helpers/audit.php (auditLog) and app/Models/AuditEvent.php
// (attributesFor, redact, isSensitiveField) (Apache-2.0), modified.
//
// DP-241: the deploy audit sink. Coolify's auditLog($event, $context, $level) writes an audit_events row whose
// source, resource, action, name and description come from the event name and the context. Freeploy's audit
// trail is events-worker's: events.event_log with its events.audit_entries projection, which every worker that
// audits writes through @saas/db/events' appendEventWithAudit() over its own Hyperdrive connection (config-,
// billing-, admin-worker). deploy-core-worker writes there the same way — no service binding, so the
// billing/membership/notifications/events loop does not grow. The row keeps Coolify's event name as its type
// (`<source>.<resource>.<action>`), Coolify's description, and the redacted context as its payload; the team's
// audit log (events-worker) shows such a row with Coolify's source, action and description.
//
// Like Coolify's, a write is best effort: a failure is logged without the context and never fails the action.
// Not here: Coolify's optional `audit` log channel, the failure deduplication windows (DP-340: api-edge applies them
// to the token denials it sends, api-v1/audit.ts), the IP address and user agent (the edge forwards neither), the
// token's name.
import { createEventsRepository, type EventsRepository } from "@saas/db/events";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";

/** AuditEvent::SENSITIVE_VALUE_FIELDS. */
const SENSITIVE_VALUE_FIELDS = [
  "git_full_url",
  "install_command",
  "build_command",
  "start_command",
  "health_check_command",
  "health_check_response_text",
  "custom_docker_run_options",
  "pre_deployment_command",
  "post_deployment_command",
  "docker_compose_custom_start_command",
  "docker_compose_custom_build_command",
  "custom_nginx_configuration",
  "postgres_conf",
  "mysql_conf",
  "mariadb_conf",
  "mongo_conf",
  "redis_conf",
  "keydb_conf",
  "internal_db_url",
  "external_db_url",
  "init_scripts",
  "dockerfile",
  "docker_compose",
  "docker_compose_raw",
  "custom_labels",
  "last_saved_proxy_configuration",
  "environment_variables",
  "environment_variables_preview",
  "validation_logs",
  "server_metadata",
  "logs",
  "configuration_snapshot",
  "configuration_diff",
  "content",
  "file_storage_content",
];
const SENSITIVE_RE = /password|secret|token|private_key|signature|credential|invitation_email|api_key|access_key|authorization|cookie|license_key/i;

/** AuditEvent::isSensitiveKey(): a name, uuid or id is never sensitive. */
function isSensitiveKey(key: string): boolean {
  if (/_(id|uuid|name)$/i.test(key)) return false;
  return SENSITIVE_RE.test(key);
}

/** AuditEvent::redact(): sensitive keys become "[REDACTED]", URLs lose their user info, arrays are walked. */
export function redact(value: unknown, key: string | null = null): unknown {
  if (key !== null && (SENSITIVE_VALUE_FIELDS.includes(key) || isSensitiveKey(key))) return "[REDACTED]";
  if (typeof value === "string") return value.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]+@/gi, "$1");
  if (Array.isArray(value)) return value.map((v, i) => redact(v, String(i)));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redact(v, k)]));
  return value;
}

/** Laravel's Str::headline (as events-worker's team-audit-log.ts): "role_updated" → "Role Updated". */
export function headline(value: string): string {
  const title = (s: string) => s.toLowerCase().replace(/(^|[^\p{L}\p{N}'])(\p{L})/gu, (_m, before: string, letter: string) => before + letter.toUpperCase());
  const parts = value.split(" ");
  const words = parts.length > 1 ? parts : parts.join("_").split(/(?=\p{Lu})/u).filter((s) => s !== "");
  return words
    .map(title)
    .join("_")
    .replace(/[-_ ]/g, "_")
    .split("_")
    .filter((s) => s !== "")
    .join(" ");
}

export type AuditContext = Record<string, unknown>;
export type AuditLevel = "info" | "warning" | "error";

/** What AuditEvent::attributesFor() derives from the event name and the context. */
export interface AuditAttributes {
  event: string;
  source: string;
  action: string;
  level: AuditLevel;
  resourceType: string | null;
  resourceUuid: string | null;
  resourceName: string | null;
  description: string;
  metadata: Record<string, unknown>;
  /** DP-272: an Auditable model's `changes` (the context's audit_changes), null without. */
  changes: Record<string, unknown> | null;
}

const filled = (v: unknown) => v !== null && v !== undefined && !(typeof v === "string" && v.trim() === "") && !(Array.isArray(v) && v.length === 0);

/** firstContextValue(): the preferred key when filled, else the first key with the suffix. */
function firstContextValue(context: AuditContext, preferred: string | null, suffix: string): unknown {
  if (preferred !== null && filled(context[preferred])) return context[preferred];
  const key = Object.keys(context).find((k) => k.endsWith(suffix));
  return key ? context[key] : null;
}

const scalar = (v: unknown): string | null => (v === null || v === undefined ? null : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : null);

/** AuditEvent::attributesFor() without the actor, the request and the team (the sink adds Freeploy's). */
export function auditAttributes(event: string, context: AuditContext, level: AuditLevel = "info"): AuditAttributes {
  const parts = event.split(".");
  const source = parts[0] || "system";
  const resourceType = scalar(context.resource) ?? parts[1] ?? null;
  const action = scalar(context.action) ?? (parts[parts.length - 1] || "event");
  const resourceUuid = scalar(firstContextValue(context, resourceType ? `${resourceType}_uuid` : null, "_uuid"));
  const resourceName = scalar(firstContextValue(context, resourceType ? `${resourceType}_name` : null, "_name"));
  const description = scalar(context.audit_description) ?? `${resourceName ?? headline(resourceType ?? "")} ${headline(action)}`.trim();
  const metadata: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(context)) if (!["audit_changes", "actor_email", "actor_ip", "actor_user_agent"].includes(k)) metadata[k] = redact(v, k);
  const changes = context.audit_changes && typeof context.audit_changes === "object" && !Array.isArray(context.audit_changes) ? (context.audit_changes as Record<string, unknown>) : null;
  return { event, source, action, level: ["info", "warning", "error"].includes(level) ? level : "info", resourceType, resourceUuid, resourceName, description, metadata, changes };
}

/** Who acted, in which org, in which request. */
export interface AuditActor {
  orgId: string;
  subjectId: string;
  subjectType: string;
  requestId: string;
}

export type AuditAppend = Pick<EventsRepository, "appendEventWithAudit">;

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The event_log row and its audit_entries projection of one audit line. */
export function auditEventInput(actor: AuditActor, attrs: AuditAttributes, now: Date, genId: () => string = () => randomHex(16)) {
  return {
    event: {
      id: genId(),
      type: attrs.event,
      version: 1,
      source: "deploy-core-worker",
      occurredAt: now,
      actorType: actor.subjectType,
      actorId: actor.subjectId,
      orgId: actor.orgId,
      subjectKind: attrs.resourceType ?? "deploy",
      subjectId: attrs.resourceUuid ?? actor.orgId,
      subjectName: attrs.resourceName,
      requestId: actor.requestId,
      // DP-272: Coolify keeps the changes in their own (encrypted) column; here they ride in the payload, redacted.
      payload: { ...attrs.metadata, level: attrs.level, ...(attrs.changes ? { changes: attrs.changes } : {}) },
    },
    audit: { id: genId(), category: "deploy", description: attrs.description },
  };
}

/** auditLog(): one line through `append`; false when it was not written (logged, never thrown). */
export async function writeAuditLine(append: AuditAppend, actor: AuditActor, event: string, context: AuditContext, level: AuditLevel = "info", now: Date = new Date()): Promise<boolean> {
  try {
    const result = await append.appendEventWithAudit(auditEventInput(actor, auditAttributes(event, context, level), now));
    if (!result.ok) console.warn(JSON.stringify({ msg: "Audit event persistence failed", event }));
    return result.ok;
  } catch {
    // Audit failures must not interrupt the action; the context is not logged (it can name resources).
    console.warn(JSON.stringify({ msg: "Audit event persistence failed", event }));
    return false;
  }
}

/** The sink over the worker's own Hyperdrive connection (outside the org's row-level security, as the other auditing workers write). */
export type AuditSink = (actor: AuditActor, event: string, context: AuditContext, level?: AuditLevel) => Promise<boolean>;

export function hyperdriveAuditSink(env: Env): AuditSink {
  return async (actor, event, context, level) => {
    if (!env.PLATFORM_DB) return false;
    try {
      const db = createSqlExecutor(env.PLATFORM_DB);
      try {
        return await writeAuditLine(createEventsRepository(db), actor, event, context, level);
      } finally {
        await db.dispose().catch(() => undefined);
      }
    } catch {
      console.warn(JSON.stringify({ msg: "Audit event persistence failed", event }));
      return false;
    }
  };
}
