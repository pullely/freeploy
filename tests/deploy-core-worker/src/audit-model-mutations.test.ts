/// <reference types="@cloudflare/workers-types" />
// DP-272: Auditable's field changes (`changed_fields`, `changes`) from the row before and after the request, and the
// model lines of the variables, tags, S3 and Git sources pages; contexts held to Coolify's goldens
// (fixtures/audit/goldens.json, AuditEvent::attributesFor()).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditAttributes, auditEventInput, type AuditContext } from "@deploy-core-worker/audit/audit-log";
import { AUDITABLE_MODELS, modelMutation } from "@deploy-core-worker/audit/model-mutations";
import { UI_AUDIT_ROUTES, withRequestAudit, type AuditRow, type AuditSnapshotKey } from "@deploy-core-worker/audit/request-audit";

type Golden = { event: string; context: Record<string, unknown>; metadata: Record<string, unknown> };
const goldens = (JSON.parse(readFileSync(join(process.cwd(), "fixtures", "audit", "goldens.json"), "utf8")) as { cases: Golden[] }).cases;
/** The DP-272 golden of an event (the last one: DP-241's ui.application.updated has no changed fields). */
/** DP-328 adds more created lines after DP-317's; these tests hold to the DP-272/DP-317 ones (the last before DP-328). */
const BEFORE_DP328 = goldens.findIndex((g) => g.event === "api.application.updated" && "changed_fields" in g.context);
const golden = (event: string) => [...goldens.slice(0, BEFORE_DP328)].reverse().find((g) => g.event === event)!;

const APP = "app0000000000000000000001";
const actor = { subjectId: "usr_1", subjectType: "user" };

describe("modelMutation() (recordAuditMutation())", () => {
  const app = AUDITABLE_MODELS.application!;
  const before = { id: 1, uuid: APP, name: "a", fqdn: "https://a.example.com", updated_at: "2026-12-01 10:00:00", status: "running", org_id: "o", git_https_password: "c1", environment_id: 4, custom_labels: "x", install_command: "npm i" };

  it("an update: the changed columns, without the ignored ones, and their old and new values", () => {
    const after = { ...before, name: "b", updated_at: "2026-12-04 10:00:00", status: "exited", git_https_password: "c2", environment_id: 5, install_command: "pnpm i" };
    expect(modelMutation("updated", app, before, after)).toEqual({
      changedFields: ["name", "environment_id", "install_command"],
      // *_id, the hidden command attributes and the encrypted ones stay out of the changes.
      changes: { name: { old: "a", new: "b" } },
    });
  });

  it("an update that changed nothing (or only what status checks write) is no line", () => {
    expect(modelMutation("updated", app, before, { ...before, updated_at: "x", status: "exited" })).toBeNull();
    expect(modelMutation("updated", app, before, null)).toBeNull();
  });

  it("created and deleted: no changed fields; the attributes' new or old values; a variable's created has none", () => {
    expect(modelMutation("created", AUDITABLE_MODELS.tag!, null, { id: 3, uuid: "t", name: "prod", org_id: "o", created_at: "x" })).toEqual({ changedFields: [], changes: { name: { old: null, new: "prod" } } });
    expect(modelMutation("deleted", AUDITABLE_MODELS.tag!, { id: 3, uuid: "t", name: "prod" }, null)).toEqual({ changedFields: [], changes: { name: { old: "prod", new: null } } });
    expect(modelMutation("created", AUDITABLE_MODELS.environment_variable!, null, { uuid: "e", key: "K", value: "cipher" })).toEqual({ changedFields: [], changes: {} });
  });

  it("URLs lose their user info in the changes (AuditEvent::redact())", () => {
    const m = modelMutation("updated", AUDITABLE_MODELS.github_app!, { uuid: "g", html_url: "https://a.example.com" }, { uuid: "g", html_url: "https://u:p@b.example.com" });
    expect(m!.changes).toEqual({ html_url: { old: "https://a.example.com", new: "https://b.example.com" } });
  });

  it("the changes ride in the event's payload, out of the metadata", () => {
    const attrs = auditAttributes("ui.application.updated", golden("ui.application.updated").context);
    expect(attrs.metadata).toEqual(golden("ui.application.updated").metadata);
    expect(auditEventInput({ orgId: "o", subjectId: "u", subjectType: "user", requestId: "r" }, attrs, new Date(0), () => "id").event.payload).toMatchObject({ changes: { name: { old: "a", new: "b" } } });
  });
});

describe("the model lines through the request wrapper", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const ROWS: Record<string, AuditRow> = { [APP]: { type: "application", name: "fixture-app" } };

  /** Runs a console request; `tables` holds the rows before, `after` replaces them once the request ran. */
  async function written(method: string, path: string, answer: unknown, tables: Record<string, Record<string, Record<string, unknown>>>, after: Record<string, Record<string, Record<string, unknown> | null>> = {}) {
    const lines: Array<{ event: string; context: AuditContext }> = [];
    let ran = false;
    const snapshots = async (table: string, by: AuditSnapshotKey, value: string) => {
      const t = ran && after[table] ? { ...tables[table], ...after[table] } : tables[table];
      const row = Object.values(t ?? {}).find((r) => r && String(r[by]) === value);
      return row ?? null;
    };
    await withRequestAudit(
      new Request(`https://x/${path}`, { method }),
      { routes: UI_AUDIT_ROUTES, path, orgId: "org_1", actor, requestId: "req_1" },
      async (_a, event, context) => (lines.push({ event, context }), true),
      async (_kind, uuid) => ROWS[uuid] ?? null,
      async () => ((ran = true), json(answer)),
      async () => null,
      snapshots,
    );
    return lines;
  }
  const strip = (c: AuditContext) => Object.fromEntries(Object.entries(c).filter(([k]) => k !== "audit_changes"));

  it("ui.application.updated: the changed fields of the row, and no line when nothing changed", async () => {
    const row = { id: 1, uuid: APP, name: "a", fqdn: "https://a.example.com" };
    const lines = await written("PATCH", `applications/${APP}`, { data: { uuid: APP } }, { applications: { a: row } }, { applications: { a: { ...row, name: "b", fqdn: "https://b.example.com" } } });
    expect(lines.map((l) => [l.event, strip(l.context)])).toEqual([["ui.application.updated", strip(golden("ui.application.updated").context)]]);
    expect(lines[0]!.context.audit_changes).toEqual({ name: { old: "a", new: "b" }, fqdn: { old: "https://a.example.com", new: "https://b.example.com" } });
    expect(await written("PATCH", `applications/${APP}`, { data: { uuid: APP } }, { applications: { a: row } })).toEqual([]);
  });

  const ENV = "env0000000000000000000009";
  const envRow = { id: 9, uuid: ENV, key: "DATABASE_URL", value: "c1", is_literal: false, resourceable_id: 1 };
  it.each([
    ["ui.environment_variable.created", "POST", `applications/${APP}/environment-variables`, { data: { uuid: ENV } }, {}, { environment_variables: { e: envRow } }],
    ["ui.environment_variable.updated", "PATCH", `databases/${APP}/environment-variables/${ENV}`, { data: {} }, { environment_variables: { e: envRow } }, { environment_variables: { e: { ...envRow, is_literal: true, value: "c2" } } }],
    ["ui.environment_variable.deleted", "DELETE", `services/${APP}/environment-variables/${ENV}`, { data: {} }, { environment_variables: { e: envRow } }, { environment_variables: { e: null } }],
    ["ui.shared_environment_variable.updated", "PATCH", "shared-variables/projects/p1/4", { data: {} }, { shared_environment_variables: { s: { id: 4, key: "API_URL", comment: null } } }, { shared_environment_variables: { s: { id: 4, key: "API_URL", comment: "x" } } }],
    ["ui.shared_environment_variable.deleted", "DELETE", "shared-variables/team/4", { data: {} }, { shared_environment_variables: { s: { id: 4, key: "API_URL" } } }, {}],
    // DP-317: the Tags page's create (the answer names the tag) and a shared variable's saveKey (its id).
    ["ui.tag.created", "POST", "tags", { data: { name: "production" } }, {}, { tags: { t: { id: 1, uuid: "tag0000000000000000000001", name: "production" } } }],
    ["ui.shared_environment_variable.created", "POST", "shared-variables/project/prj1", { data: { id: "4", key: "API_URL" } }, {}, { shared_environment_variables: { s: { id: 4, key: "API_URL", value: "c1", comment: null } } }],
    ["ui.tag.deleted", "DELETE", "tags/production", { data: {} }, { tags: { t: { id: 1, uuid: "tag0000000000000000000001", name: "production" } } }, {}],
    ["ui.s3_storage.updated", "PATCH", "storages/s3s000000000000000000001", { data: {} }, { s3_storages: { s: { uuid: "s3s000000000000000000001", name: "backups", bucket: "a", secret: "c1" } } }, { s3_storages: { s: { uuid: "s3s000000000000000000001", name: "backups", bucket: "b", secret: "c2" } } }],
    ["ui.github_app.created", "POST", "sources", { data: { uuid: "gha000000000000000000001" } }, {}, { github_apps: { g: { uuid: "gha000000000000000000001", name: "acme-app" } } }],
    ["ui.github_app.updated", "PATCH", "sources/github/gha000000000000000000001", { data: {} }, { github_apps: { g: { uuid: "gha000000000000000000001", name: "acme-app", organization: null } } }, { github_apps: { g: { uuid: "gha000000000000000000001", name: "acme-app", organization: "acme" } } }],
    ["ui.gitlab_app.deleted", "DELETE", "sources/gitlab/glb000000000000000000001", { data: {} }, { gitlab_apps: { g: { uuid: "glb000000000000000000001", name: "gitlab" } } }, {}],
    ["ui.gitea_app.updated", "PATCH", "sources/gitea/gte000000000000000000001", { data: {} }, { gitea_apps: { g: { uuid: "gte000000000000000000001", name: "forgejo", html_url: "https://a" } } }, { gitea_apps: { g: { uuid: "gte000000000000000000001", name: "forgejo", html_url: "https://b" } } }],
  ] as const)("%s", async (event, method, path, answer, before, after) => {
    const lines = await written(method, path, answer, before as never, after as never);
    expect(lines.map((l) => [l.event, strip(l.context)])).toEqual([[event, golden(event).context]]);
  });

  it("the variables page's other routes are no model line", async () => {
    expect(await written("PATCH", `applications/${APP}/environment-variables/settings`, { data: {} }, {})).toEqual([]);
  });
});
