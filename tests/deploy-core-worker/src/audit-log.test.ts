// DP-241: the deploy audit sink and the audit lines of the deploy actions. auditAttributes() is held to what
// Coolify's own AuditEvent::attributesFor() makes of each line (fixtures/audit/goldens.json, emitted by
// fixtures/audit/emit.php); the request wrapper writes the route's line after a 2xx answer only, with the
// resource's name read before the request (a delete keeps it), and never changes the answer.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditAttributes, auditEventInput, writeAuditLine, type AuditContext } from "@deploy-core-worker/audit/audit-log";
import { API_AUDIT_ROUTES, UI_AUDIT_ROUTES, matchAuditRoute, withPolicyDenialAudit, withRequestAudit, type AuditRow } from "@deploy-core-worker/audit/request-audit";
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

describe("the lines of the other pages and endpoints (DP-252)", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  // DP-328: these lines carry their changed fields now; their golden is the DP-328 one (the last of the event).
  const WITH_FIELDS = new Set(["api.database.backup_updated", "api.server.proxy.updated", "api.server.sentinel.updated", "api.server.log_drains.updated"]);
  const golden = (event: string) => (WITH_FIELDS.has(event) ? [...goldens].reverse() : goldens).find((g) => g.event === event)!;
  const ROWS: Record<string, AuditRow> = { srv000000000000000000001: { type: "server", name: "my-server" } };
  const FIELDS: Record<string, unknown> = {
    "environment_variables.key:env0000000000000000000009": "SERVICE_FQDN",
    "local_persistent_volumes.mount_path:vol0000000000000000000001": "/data",
    "tags.name:tag0000000000000000000001": "production",
    "shared_environment_variables.key:4": "API_URL",
    "scheduled_tasks.name:tsk0000000000000000000001": "nightly",
    "swarm_dockers.name:dst0000000000000000000001": "net",
    "servers.name:srv000000000000000000001": "my-server",
    "s3_storages.name:s3s000000000000000000001": "backups",
  };
  async function written(routes: "ui" | "api", method: string, path: string, answer: unknown, body?: unknown) {
    const lines: Array<{ event: string; context: AuditContext }> = [];
    await withRequestAudit(
      new Request(`https://x/${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }),
      { routes: routes === "ui" ? UI_AUDIT_ROUTES : API_AUDIT_ROUTES, path, orgId: actor.orgId, actor, requestId: "req_1" },
      async (_a, event, context) => (lines.push({ event, context }), true),
      async (_kind, uuid) => ROWS[uuid] ?? null,
      async () => json(answer),
      async (table, column, _by, value) => FIELDS[`${table}.${column}:${value}`] ?? null,
    );
    return lines;
  }
  const APP = "app0000000000000000000001";
  const SVC = "svc000000000000000000001";
  const DB = "db00000000000000000000001";
  const SRV = "srv000000000000000000001";
  const CASES: Array<[string, () => Promise<Array<{ event: string; context: AuditContext }>>]> = [
    ["api.application.env_created", () => written("api", "POST", `applications/${APP}/envs`, { uuid: "env0000000000000000000009" }, { key: "DATABASE_URL", value: "x" })],
    ["api.application.env_updated", () => written("api", "PATCH", `applications/${APP}/envs`, { uuid: "env0000000000000000000009", key: "DATABASE_URL" }, { key: "DATABASE_URL", value: "y", is_preview: true })],
    ["api.application.env_bulk_upserted", () => written("api", "PATCH", `applications/${APP}/envs/bulk`, [{}, {}, {}], { data: [] })],
    ["api.database.env_created", () => written("api", "POST", `databases/${DB}/envs`, { uuid: "env0000000000000000000009" }, { key: "PGTZ", value: "UTC" })],
    ["api.service.env_deleted", () => written("api", "DELETE", `services/${SVC}/envs/env0000000000000000000009`, { message: "Environment variable deleted." })],
    ["api.application.storage_created", () => written("api", "POST", `applications/${APP}/storages`, { uuid: "vol0000000000000000000001", id: 7, mount_path: "/data" }, { type: "persistent", name: "data", mount_path: "/data" })],
    ["api.database.storage_updated", () => written("api", "PATCH", `databases/${DB}/storages`, { uuid: "vol0000000000000000000001", id: 7, mount_path: "/etc/conf" }, { type: "file", uuid: "vol0000000000000000000001" })],
    ["api.service.storage_deleted", () => written("api", "DELETE", `services/${SVC}/storages/vol0000000000000000000001`, { message: "Storage deleted." })],
    ["api.volume_backup.schedule_set", () => written("api", "PUT", `applications/${APP}/storages/vol0000000000000000000001/backups`, { uuid: "vbk0000000000000000000001" }, { frequency: "daily" })],
    ["api.volume_backup.run", () => written("api", "POST", `services/${SVC}/storages/vol0000000000000000000001/backups/run`, { backup_uuid: "vbk0000000000000000000001" })],
    ["api.scheduled_task.created", () => written("api", "POST", `applications/${APP}/scheduled-tasks`, { uuid: "tsk0000000000000000000001", name: "nightly" }, { name: "nightly", command: "ls", frequency: "daily" })],
    ["api.scheduled_task.executed", () => written("api", "POST", `services/${SVC}/scheduled-tasks/tsk0000000000000000000001/execute`, { message: "queued" })],
    ["api.application.preview_updated", () => written("api", "PATCH", `applications/${APP}/previews/12`, { uuid: "prv1" }, { domains: "https://pr.example.com" })],
    ["api.application.preview_deleted", () => written("api", "DELETE", `applications/${APP}/previews/12`, { message: "Preview deletion request queued." })],
    ["api.database.backup_created", () => written("api", "POST", `databases/${DB}/backups`, { uuid: "bkp0000000000000000000001" }, { frequency: "daily", save_s3: true })],
    ["api.database.backup_updated", () => written("api", "PATCH", `databases/${DB}/backups/bkp0000000000000000000001`, { message: "ok" }, { enabled: true, frequency: "hourly", backup_now: false })],
    ["api.database.backup_deleted", () => written("api", "DELETE", `databases/${DB}/backups/bkp0000000000000000000001`, { message: "ok" })],
    ["api.tag.created", () => written("api", "POST", "tags", { uuid: "tag0000000000000000000001", name: "production" }, { name: "production" })],
    ["api.tag.deleted", () => written("api", "DELETE", "tags/tag0000000000000000000001", { message: "Tag deleted." })],
    ["api.shared_env.updated", () => written("api", "PATCH", "projects/prj1/envs/4", { uuid: "x" }, { value: "https://api" })],
    ["api.destination.created", () => written("api", "POST", `servers/${SRV}/destinations`, { uuid: "dst0000000000000000000001" }, { name: "net", network: "net" })],
    ["api.destination.deleted", () => written("api", "DELETE", "destinations/dst0000000000000000000001", { message: "Destination deleted." })],
    ["api.server.proxy.updated", () => written("api", "PATCH", `servers/${SRV}/proxy`, { message: "ok" }, { redirect_url: "https://example.com", redirect_enabled: true })],
    ["api.server.proxy.restarted", () => written("api", "POST", `servers/${SRV}/proxy/restart`, { message: "ok" })],
    ["api.server.sentinel.updated", () => written("api", "PATCH", `servers/${SRV}/sentinel`, { message: "ok" }, { sentinel_metrics_history_days: 7, is_metrics_enabled: true })],
    ["api.server.docker_cleanup.run", () => written("api", "POST", `servers/${SRV}/docker-cleanup/run`, { message: "ok" }, { delete_unused_volumes: true })],
    ["api.server.log_drains.updated", () => written("api", "PATCH", `servers/${SRV}/log-drains`, { message: "ok" }, { logdrain_axiom_api_key: "k", is_logdrain_axiom_enabled: true })],
    ["api.server.cloudflare_tunnel.enabled", () => written("api", "POST", `servers/${SRV}/cloudflare-tunnel/enable`, { message: "ok" })],
    ["ui.server.packages_update_requested", () => written("ui", "POST", `servers/${SRV}/security/patches/update`, { data: { packagesUpdateRunning: true } }, { packages: ["curl", "openssl"] })],
    ["ui.server.reboot_requested", () => written("ui", "POST", `servers/${SRV}/security/patches/reboot`, { data: { message: "Reboot started." } })],
    // DP-267
    ["ui.proxy.started", () => written("ui", "POST", `servers/${SRV}/proxy/start`, { data: { message: "Proxy starting." } })],
    ["ui.proxy.restarted", () => written("ui", "POST", `servers/${SRV}/proxy/restart`, { data: { message: "Proxy restarting." } })],
    ["ui.proxy.stopped", () => written("ui", "POST", `servers/${SRV}/proxy/stop`, { data: { message: "Proxy stopping." } })],
    ["ui.server.cloudflare_tunnel.enabled", () => written("ui", "POST", `servers/${SRV}/cloudflare-tunnel/manual`, { data: { message: "Cloudflare Tunnel enabled." } })],
    ["ui.server.cloudflare_tunnel.disabled", () => written("ui", "POST", `servers/${SRV}/cloudflare-tunnel/disable`, { data: { message: "Cloudflare Tunnel disabled." } })],
    ["ui.server.sentinel.restarted", () => written("ui", "POST", `servers/${SRV}/sentinel/restart`, { data: { message: "Sentinel restarted." } })],
    ["ui.server.sentinel.token_regenerated", () => written("ui", "POST", `servers/${SRV}/sentinel/regenerate-token`, { data: { message: "Token regenerated." } })],
    ["ui.server.sentinel.defaults_restored", () => written("ui", "POST", `servers/${SRV}/sentinel/restore-defaults`, { data: { message: "Restored." } })],
    ["ui.server.docker_cleanup_started", () => written("ui", "POST", `servers/${SRV}/docker-cleanup/run`, { data: { message: "Manual cleanup job started.", deleteUnusedVolumes: true, deleteUnusedNetworks: false } })],
    ["ui.s3_storage.created", () => written("ui", "POST", "storages", { data: { uuid: "s3s000000000000000000001" } }, { name: "backups", bucket: "b" })],
    ["ui.s3_storage.deleted", () => written("ui", "DELETE", "storages/s3s000000000000000000001", { data: { deleted: true } })],
    ["ui.server.patch_settings_updated", () => written("ui", "POST", `servers/${SRV}/security/patches/settings`, { data: { message: "Patch settings saved." } }, { frequency: "daily", time: "04:30" })],
    ["ui.server.auto_security_updates_updated", () => written("ui", "POST", `servers/${SRV}/security/patches/auto-security-updates`, { data: { message: "on", autoSecurityUpdates: true } }, { time: " 04:30 " })],
  ];

  it.each(CASES)("%s: the line Coolify writes, with the context of its golden", async (event, write) => {
    expect(await write()).toEqual([{ event, context: golden(event).context }]);
  });

  it("covers the lines the goldens added after DP-241's", () => {
    // DP-269: GithubRunners' lines are written by its handler (github-runners-page.test.ts), not by a route. DP-272:
    // the model lines (the 12 before DP-317's) are driven with their rows in audit-model-mutations.test.ts; DP-317's
    // (from ui.server.docker_cleanup.updated on) in audit-component-lines.test.ts.
    const dp317 = goldens.findIndex((g) => g.event === "ui.server.docker_cleanup.updated");
    const added = goldens
      .slice(28, dp317 - 12)
      .map((g) => g.event)
      .filter((e) => e !== "api.auth.policy_denied" && e !== "ui.application.image_scan_gate_bypassed" && !e.startsWith("ui.server.github_runners."));
    expect(added.filter((e) => !CASES.some(([c]) => c === e))).toEqual(["api.application.env_deleted", "api.s3_storage.validated"]);
  });

  it("DP-305: the proxy configuration's save and reset write Server\\Proxy's lines with proxyAuditContext()", async () => {
    const context = { server_uuid: SRV, server_name: "my-server" };
    expect(await written("ui", "POST", `servers/${SRV}/proxy/configuration/save`, { data: { message: "Proxy configuration saved." } }, { configuration: "services: {}" })).toEqual([
      { event: "ui.server.proxy.configuration_saved", context },
    ]);
    expect(await written("ui", "POST", `servers/${SRV}/proxy/configuration/reset`, { data: { message: "Proxy configuration reset to default." } })).toEqual([{ event: "ui.server.proxy.configuration_reset", context }]);
    // Reading the configuration is not audited.
    expect(await written("ui", "POST", `servers/${SRV}/proxy/configuration`, { data: { configuration: "x" } })).toEqual([]);
  });

  it("DP-327: CloudflareTunnel's configuration and update lines, with auditContext()'s SSH domain and token", async () => {
    const server = { server_uuid: SRV, server_name: "my-server" };
    expect(await written("ui", "POST", `servers/${SRV}/cloudflare-tunnel/automated`, { data: { activityId: "a", sshDomain: "ssh.example.com" } }, { cloudflareToken: "secret", sshDomain: "SSH.example.com" })).toEqual([
      { event: "ui.server.cloudflare_tunnel.configuration_started", context: { ...server, ssh_domain: "ssh.example.com" } },
    ]);
    expect(await written("ui", "POST", `servers/${SRV}/cloudflare-tunnel/api`, { data: { activityId: "a", sshDomain: "ssh.example.net", integrationTokenUuid: "tok1" } }, { integrationTokenUuid: "tok1", sshDomain: "ssh.example.net" })).toEqual([
      { event: "ui.server.cloudflare_tunnel.api_configuration_started", context: { ...server, ssh_domain: "ssh.example.net", integration_token_uuid: "tok1" } },
    ]);
    expect(await written("ui", "POST", `servers/${SRV}/cloudflare-tunnel/update`, { data: { activityId: "a" } })).toEqual([{ event: "ui.server.cloudflare_tunnel.update_started", context: server }]);
  });

  it("api.auth.policy_denied: an /api/v1 request a policy refused, with Laravel's message and the path", async () => {
    const lines: Array<{ event: string; context: AuditContext; level: string }> = [];
    const sink = async (_a: unknown, event: string, context: AuditContext, level?: string) => (lines.push({ event, context, level: level ?? "info" }), true);
    const audit = (path: string) => ({ path, orgId: actor.orgId, actor, requestId: "req_1" });
    const res = await withPolicyDenialAudit(json({ message: "You are not authorized to perform this action.", error: "Unauthorized" }, 403), audit(`applications/${APP}`), sink);
    expect(res.status).toBe(403);
    await withPolicyDenialAudit(json({ message: "This action is unauthorized." }, 403), audit("x"), sink);
    await withPolicyDenialAudit(json({ message: "Not found." }, 404), audit("x"), sink);
    expect(lines).toEqual([{ event: "api.auth.policy_denied", context: golden("api.auth.policy_denied").context, level: "warning" }]);
  });

  it("DP-254: Deploy anyway writes ui.application.image_scan_gate_bypassed with the new deployment and the request's actor", async () => {
    const lines: Array<{ event: string; context: AuditContext }> = [];
    const path = `applications/${APP}/deployments/dpl0000000000000000000003/deploy-anyway`;
    await withRequestAudit(
      new Request(`https://x/${path}`, { method: "POST", headers: { "x-actor-email": "dev@example.com" } }),
      { routes: UI_AUDIT_ROUTES, path, orgId: actor.orgId, actor: { subjectId: "usr_1", subjectType: "user" }, requestId: "req_1" },
      async (_a, event, context) => (lines.push({ event, context }), true),
      async () => null,
      async () => json({ data: { status: "queued", message: "Deploy started.", deploymentUuid: "dpl0000000000000000000004", redirect: "/x" } }),
    );
    expect(lines).toEqual([{ event: "ui.application.image_scan_gate_bypassed", context: golden("ui.application.image_scan_gate_bypassed").context }]);
  });
});
