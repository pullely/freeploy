// DP-241: the deploy audit sink and the audit lines of the deploy actions. auditAttributes() is held to what
// Coolify's own AuditEvent::attributesFor() makes of each line (fixtures/audit/goldens.json, emitted by
// fixtures/audit/emit.php); the request wrapper writes the route's line after a 2xx answer only, with the
// resource's name read before the request (a delete keeps it), and never changes the answer.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditAttributes, auditEventInput, writeAuditLine, type AuditContext } from "@deploy-core-worker/audit/audit-log";
import { API_AUDIT_ROUTES, UI_AUDIT_ROUTES, matchAuditRoute, withRequestAudit, type AuditRow } from "@deploy-core-worker/audit/request-audit";
import { auditDeps, route } from "@deploy-core-worker/router";
import type { Env } from "@deploy-core-worker/env";

interface Golden {
  event: string;
  context: AuditContext;
  source: string;
  resource_type: string | null;
  action: string;
  level: string;
  resource_uuid: string | null;
  resource_name: string | null;
  description: string;
  metadata: Record<string, unknown> | unknown[];
}
const goldens = (JSON.parse(readFileSync(join(process.cwd(), "fixtures", "audit", "goldens.json"), "utf8")) as { cases: Golden[] }).cases;

describe("auditAttributes(), held to Coolify's AuditEvent::attributesFor()", () => {
  it.each(goldens.map((g) => [g.event, g] as const))("%s", (_event, g) => {
    const a = auditAttributes(g.event, g.context);
    // PHP's json_encode writes an empty array as [].
    const metadata = Array.isArray(g.metadata) && g.metadata.length === 0 ? {} : g.metadata;
    expect({ source: a.source, resource_type: a.resourceType, action: a.action, level: a.level, resource_uuid: a.resourceUuid, resource_name: a.resourceName, description: a.description, metadata: a.metadata }).toEqual({
      source: g.source,
      resource_type: g.resource_type,
      action: g.action,
      level: g.level,
      resource_uuid: g.resource_uuid,
      resource_name: g.resource_name,
      description: g.description,
      metadata,
    });
  });
});

const actor = { orgId: "00000000-0000-4000-8000-00000000000a", subjectId: "usr_1", subjectType: "user", requestId: "req_1" };

describe("the sink", () => {
  it("writes one event_log row with its audit_entries projection: Coolify's event as the type, its description, the redacted context", async () => {
    const calls: unknown[] = [];
    const ok = await writeAuditLine({ appendEventWithAudit: async (input) => (calls.push(input), { ok: true, value: {} as never }) }, actor, "api.server.updated", { server_uuid: "srv1", server_name: "n", password: "hunter2" }, "info", new Date("2026-01-01T00:00:00Z"));
    expect(ok).toBe(true);
    expect(calls).toEqual([
      {
        event: expect.objectContaining({
          type: "api.server.updated",
          source: "deploy-core-worker",
          actorType: "user",
          actorId: "usr_1",
          orgId: actor.orgId,
          subjectKind: "server",
          subjectId: "srv1",
          subjectName: "n",
          requestId: "req_1",
          payload: { server_uuid: "srv1", server_name: "n", password: "[REDACTED]", level: "info" },
        }),
        audit: expect.objectContaining({ category: "deploy", description: "n Updated" }),
      },
    ]);
  });

  it("a failure is logged without the context and answers false; it never throws", async () => {
    const original = console.warn;
    const logged: unknown[] = [];
    console.warn = (...args: unknown[]) => void logged.push(...args);
    try {
      expect(await writeAuditLine({ appendEventWithAudit: async () => Promise.reject(new Error("db down")) }, actor, "ui.server.deleted", { server_uuid: "s", password: "p" })).toBe(false);
      expect(await writeAuditLine({ appendEventWithAudit: async () => ({ ok: false, error: { kind: "conflict", entity: "event" } }) }, actor, "ui.server.deleted", {})).toBe(false);
    } finally {
      console.warn = original;
    }
    expect(logged).toHaveLength(2);
    expect(logged.join(" ")).not.toContain("\"p\"");
  });

  it("a line without a resource uuid names the org", () => {
    const input = auditEventInput(actor, auditAttributes("ui.notifications.email.updated", { changed_fields: ["smtp_host"] }), new Date(0), () => "id");
    expect(input.event).toMatchObject({ subjectKind: "notifications", subjectId: actor.orgId, subjectName: null });
  });
});

describe("the routes Coolify audits", () => {
  it("names the console's and /api/v1's deploy actions with Coolify's events", () => {
    const ui = (m: string, p: string) => matchAuditRoute(UI_AUDIT_ROUTES, m, p)?.route.event ?? null;
    const api = (m: string, p: string) => matchAuditRoute(API_AUDIT_ROUTES, m, p)?.route.event ?? null;
    expect(ui("POST", "applications")).toBe("ui.application.created");
    expect(ui("DELETE", "applications/a1")).toBe("ui.application.deleted");
    expect(ui("POST", "applications/a1/stop")).toBe("ui.application.stopped");
    // Coolify's web UI does not audit an application's Deploy and Restart.
    expect(ui("POST", "applications/a1/deploy")).toBeNull();
    expect(ui("POST", "applications/a1/restart")).toBeNull();
    expect(ui("PATCH", "databases/d1")).toBe("ui.{model}.updated");
    expect(ui("DELETE", "services/s1/danger")).toBe("ui.service.deleted");
    expect(ui("POST", "private-keys/generate")).toBe("ui.private_key.created");
    expect(ui("PATCH", "projects/p1/environments/e1")).toBe("ui.environment.updated");
    expect(ui("GET", "applications/a1")).toBeNull();
    expect(api("GET", "applications/a1/start")).toBe("api.application.deployed");
    expect(api("POST", "applications/a1/restart")).toBe("api.application.restarted");
    expect(api("POST", "applications/dockerimage")).toBe("api.application.created");
    expect(api("POST", "databases/postgresql")).toBe("api.database.created");
    expect(api("GET", "services/s1/stop")).toBe("api.service.stopped");
    expect(api("GET", "servers/s1/validate")).toBe("api.server.validated");
    expect(api("PATCH", "security/keys")).toBe("api.private_key.updated");
    expect(api("POST", "deployments/d1/cancel")).toBe("api.deployment.cancelled");
    expect(api("GET", "applications")).toBeNull();
  });
});

describe("route() runs the console's and /api/v1's requests through withRequestAudit()", () => {
  it("reads the row of a listed action with the org's uuid, writes nothing for a refused request, and leaves GETs alone", async () => {
    const reads: string[] = [];
    const lines: string[] = [];
    const saved = { ...auditDeps };
    auditDeps.sink = () => async (_a, event) => (lines.push(event), true);
    auditDeps.rows = (_env, orgId) => async (kind, uuid) => (reads.push(`${orgId} ${kind} ${uuid}`), null);
    try {
      const env = { ENVIRONMENT: "test" } as Env;
      const headers = { "x-actor-subject-id": "usr_1", "x-actor-subject-type": "user" };
      const org = "org_" + "0".repeat(31) + "a";
      const r = await route(new Request(`https://x/v1/organizations/${org}/deploy/applications/app1/stop`, { method: "POST", headers }), env);
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(reads).toEqual(["00000000-0000-0000-0000-00000000000a application app1"]);
      expect(lines).toEqual([]);
      await route(new Request(`https://x/v1/internal/api-v1/${org}/servers/srv1/validate`, { headers }), env);
      expect(reads.at(-1)).toBe("00000000-0000-0000-0000-00000000000a server srv1");
      const before = reads.length;
      await route(new Request(`https://x/v1/organizations/${org}/deploy/applications/app1`, { headers }), env);
      // No actor: nothing is read.
      await route(new Request(`https://x/v1/organizations/${org}/deploy/applications/app1`, { method: "DELETE" }), env);
      expect(reads.length).toBe(before);
    } finally {
      Object.assign(auditDeps, saved);
    }
  });
});

describe("withRequestAudit()", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  function run(method: string, path: string, routes: "ui" | "api", answer: Response, rows: Record<string, AuditRow | null> = {}) {
    const lines: Array<{ event: string; context: AuditContext }> = [];
    const reads: string[] = [];
    let handled = false;
    const promise = withRequestAudit(
      new Request(`https://x/${path}?force=true`, { method }),
      { routes: routes === "ui" ? UI_AUDIT_ROUTES : API_AUDIT_ROUTES, path, orgId: actor.orgId, actor, requestId: "req_1" },
      async (_a, event, context) => (lines.push({ event, context }), true),
      async (kind, uuid) => {
        reads.push(`${kind}:${uuid}:${handled ? "after" : "before"}`);
        return rows[uuid] ?? null;
      },
      async () => ((handled = true), answer),
    );
    return { promise, lines, reads };
  }

  it("a delete keeps the name read before the request", async () => {
    const r = run("DELETE", "applications/a1", "ui", json({ data: { deleted: true } }), { a1: { type: "application", name: "web" } });
    expect((await r.promise).status).toBe(200);
    expect(r.reads).toEqual(["application:a1:before"]);
    expect(r.lines).toEqual([{ event: "ui.application.deleted", context: { application_uuid: "a1", application_name: "web" } }]);
  });

  it("a create reads the new row from the answer's uuid; a database's line names its model", async () => {
    const r = run("POST", "databases", "ui", json({ data: { database: { uuid: "d9", name: "pg" } } }, 201), { d9: { type: "standalone_postgresql", name: "pg" } });
    await r.promise;
    expect(r.reads).toEqual(["database:d9:after"]);
    expect(r.lines).toEqual([{ event: "ui.standalone_postgresql.created", context: { standalone_postgresql_uuid: "d9", standalone_postgresql_name: "pg" } }]);
    const api = run("GET", "databases/d9/start", "api", json({ message: "Database starting request queued." }), { d9: { type: "standalone_postgresql", name: "pg" } });
    await api.promise;
    expect(api.lines).toEqual([{ event: "api.database.started", context: { database_uuid: "d9", database_name: "pg", database_type: "standalone-postgresql" } }]);
  });

  it("an API deploy names the deployment and the query's flags", async () => {
    const r = run("GET", "applications/a1/start", "api", json({ message: "Deployment request queued.", deployment_uuid: "dpl1" }), { a1: { type: "application", name: "web" } });
    await r.promise;
    expect(r.lines).toEqual([{ event: "api.application.deployed", context: { application_uuid: "a1", application_name: "web", deployment_uuid: "dpl1", force_rebuild: true, instant_deploy: false } }]);
  });

  it("writes nothing for a refused or failed request, nor for a route Coolify does not audit; the answer is untouched", async () => {
    for (const status of [400, 404, 422, 501, 503]) {
      const r = run("PATCH", "servers/s1", "ui", json({ error: {} }, status), { s1: { type: "server", name: "x" } });
      expect((await r.promise).status).toBe(status);
      expect(r.lines).toEqual([]);
    }
    const g = run("GET", "servers/s1", "ui", json({ data: {} }));
    await g.promise;
    expect(g.lines).toEqual([]);
    expect(g.reads).toEqual([]);
  });

  it("a failing row read or sink does not fail the request", async () => {
    const response = await withRequestAudit(
      new Request("https://x/servers/s1", { method: "DELETE" }),
      { routes: UI_AUDIT_ROUTES, path: "servers/s1", orgId: actor.orgId, actor, requestId: "req_1" },
      async () => Promise.reject(new Error("sink down")),
      async () => Promise.reject(new Error("db down")),
      async () => json({ data: { ok: true } }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { ok: true } });
  });
});
