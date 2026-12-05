// DP-340: the lines an action writes while it runs — Coolify's `result: failed` lines (rebootServer,
// applyAutomaticSecurityUpdates, removeSshKey and the API's delete_server), written whatever the answer — and the token
// denials api-edge sends to POST /v1/internal/api-v1-audit/{org}. Each context is held to the one Coolify's
// AuditEvent::attributesFor() was given in fixtures/audit/emit.php (goldens.json).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { AuditActor, AuditContext, AuditLevel } from "@deploy-core-worker/audit/audit-log";
import { EDGE_AUDIT_EVENTS, auditRecorder, handleEdgeAuditLine, recordAuditLine, removeSshKeyAudited, writeRecordedLines } from "@deploy-core-worker/audit/action-lines";
import { rebootServer, type PackageActionServer } from "@deploy-core-worker/servers/package-actions";
import { PACKAGE_MESSAGES } from "@deploy-core-worker/servers/package-updates";
import { submitPatchSettings, toggleAutomaticSecurityUpdates, type PatchSettingsDeps, type PatchSettingsServer } from "@deploy-core-worker/servers/patch-settings";
import { auditDeps, mcpBridgeSink, route } from "@deploy-core-worker/router";
import { handleMcpEnabled } from "@deploy-core-worker/mcp/enabled";
import type { PlatformMoreRunner } from "@deploy-core-worker/handlers/platform-settings-more";
import type { Env } from "@deploy-core-worker/env";

const goldens = (JSON.parse(readFileSync(join(process.cwd(), "fixtures", "audit", "goldens.json"), "utf8")) as { cases: Array<{ event: string; context: AuditContext }> }).cases;
/** The golden of `event` whose context has these values. */
const golden = (event: string, match: AuditContext): AuditContext => {
  const found = goldens.find((g) => g.event === event && Object.entries(match).every(([k, v]) => g.context[k] === v));
  if (!found) throw new Error(`no golden ${event} ${JSON.stringify(match)}`);
  return found.context;
};

const SRV = { server_uuid: "srv000000000000000000001", server_name: "my-server" };
const actor: AuditActor = { orgId: "00000000-0000-4000-8000-00000000000a", subjectId: "usr_1", subjectType: "user", requestId: "req_1" };
type Line = { event: string; context: AuditContext; level: AuditLevel };
const sinkInto = (lines: Line[]) => async (_a: AuditActor, event: string, context: AuditContext, level?: AuditLevel) => (lines.push({ event, context, level: level ?? "info" }), true);

describe("recorded lines", () => {
  it("are written once, in their order, after the handler answered, and a failed write does not stop the rest", async () => {
    const request = new Request("https://x/y", { method: "POST" });
    recordAuditLine(request, "ui.server.reboot_requested", { a: 1 }, "error");
    auditRecorder(request)("ui.server.ssh_key_removed", { b: 2 });
    const lines: Line[] = [];
    let first = true;
    await writeRecordedLines(request, async (a, event, context, level) => {
      if (first) {
        first = false;
        throw new Error("db down");
      }
      return sinkInto(lines)(a, event, context, level);
    }, actor);
    expect(lines).toEqual([{ event: "ui.server.ssh_key_removed", context: { b: 2 }, level: "info" }]);
    await writeRecordedLines(request, sinkInto(lines), actor);
    expect(lines).toHaveLength(1);
  });
});

describe("rebootServer(): RebootServer::run()'s exception is a failure line", () => {
  const server = (over: Partial<PackageActionServer> = {}): PackageActionServer => ({ id: "1", uuid: SRV.server_uuid, transferredAway: false, functional: true, patchResult: null, ...over });
  const tx = {} as SqlExecutor;

  it("a server that is not functional fails inside run() (failed), a transferred one in ensureManagedHere() (no line)", async () => {
    expect(await rebootServer(tx, "o", {} as Env, server({ functional: false }))).toEqual({ kind: "toast", type: "error", message: PACKAGE_MESSAGES.notReady, failed: true });
    const away = await rebootServer(tx, "o", {} as Env, server({ transferredAway: true }));
    expect(away).toEqual({ kind: "toast", type: "error", message: "This server is managed by another Freeploy instance." });
    // Without the SSH executor Freeploy answers 501 before anything runs: no line.
    expect(await rebootServer(tx, "o", {} as Env, server())).toEqual({ kind: "unavailable" });
  });

  it("the line the handler records is Coolify's", () => {
    expect(golden("ui.server.reboot_requested", { result: "failed" })).toEqual({ ...SRV, result: "failed", error: "RuntimeException" });
  });
});

describe("applyAutomaticSecurityUpdates()'s lines", () => {
  const server = (over: Partial<PatchSettingsServer> = {}): PatchSettingsServer => ({ transferredAway: false, frequency: null, autoSecurityUpdates: false, time: "03:00", packageManager: "apt", ...over });
  function deps(run: PatchSettingsDeps["run"]) {
    const audited: Array<{ context: AuditContext; level: string }> = [];
    const d: PatchSettingsDeps = { run, saveSettings: async () => undefined, saveAutomaticSecurityUpdates: async () => undefined, audited: (context, level) => void audited.push({ context, level }) };
    return { d, audited };
  }

  it("the commands failed: `result: failed` with the exception's class (error), nothing stored, the error shown", async () => {
    const c = deps(async () => {
      throw new Error("Command failed");
    });
    await expect(toggleAutomaticSecurityUpdates(c.d, server(), { time: "04:30" })).rejects.toThrow("Command failed");
    expect(c.audited).toEqual([{ context: { enabled: true, time: "04:30", package_manager: "apt", result: "failed", error: "RuntimeException" }, level: "error" }]);
    const { server_uuid, server_name, ...rest } = golden("ui.server.auto_security_updates_updated", { result: "failed" });
    expect({ server_uuid, server_name }).toEqual(SRV);
    expect(c.audited[0]!.context).toEqual(rest);
  });

  it("the commands ran: `result: success`; a refusal before they run writes nothing", async () => {
    const ok = deps(async () => undefined);
    await submitPatchSettings(ok.d, server({ autoSecurityUpdates: true }), { frequency: "", time: "05:00" });
    const success = golden("ui.server.auto_security_updates_updated", { result: "success", time: "05:00" });
    expect(ok.audited.map((l) => l.level)).toEqual(["info"]);
    expect({ ...SRV, ...ok.audited[0]!.context }).toEqual(success);
    const refused = deps(async () => undefined);
    await expect(toggleAutomaticSecurityUpdates(refused.d, server({ packageManager: "zypper" }), { time: "03:00" })).rejects.toThrow();
    await expect(toggleAutomaticSecurityUpdates(refused.d, server({ transferredAway: true }), { time: "03:00" })).rejects.toThrow();
    await expect(toggleAutomaticSecurityUpdates(deps(null).d, server(), { time: "03:00" })).rejects.toMatchObject({ unavailable: true });
    expect(refused.audited).toEqual([]);
  });
});

describe("removeSshKey()'s and delete_server's ssh_key_removed lines", () => {
  const context = { ...SRV, private_key_uuid: "key000000000000000000001" };
  async function lines(event: "ui.server.ssh_key_removed" | "api.server.ssh_key_removed", remove: () => Promise<boolean | null>) {
    const request = new Request("https://x/y", { method: "DELETE" });
    let thrown: unknown = null;
    await removeSshKeyAudited(event, context, auditRecorder(request), remove).catch((e: unknown) => (thrown = e));
    const out: Line[] = [];
    await writeRecordedLines(request, sinkInto(out), actor);
    return { out, thrown };
  }

  it("removed, kept for another server, failed (a warning, and the error goes on), and nothing without a key", async () => {
    expect((await lines("ui.server.ssh_key_removed", async () => true)).out).toEqual([{ event: "ui.server.ssh_key_removed", context: golden("ui.server.ssh_key_removed", { result: "removed" }), level: "info" }]);
    expect((await lines("api.server.ssh_key_removed", async () => false)).out).toEqual([{ event: "api.server.ssh_key_removed", context: golden("api.server.ssh_key_removed", { result: "kept_for_other_server" }), level: "info" }]);
    for (const event of ["ui.server.ssh_key_removed", "api.server.ssh_key_removed"] as const) {
      const failed = await lines(event, async () => {
        throw new Error("Permission denied");
      });
      expect(failed.out).toEqual([{ event, context: golden(event, { result: "failed" }), level: "warning" }]);
      expect((failed.thrown as Error).message).toBe("Permission denied");
    }
    expect((await lines("ui.server.ssh_key_removed", async () => null)).out).toEqual([]);
  });
});

describe("POST /v1/internal/api-v1-audit/{org}: api-edge's token denials", () => {
  const ORG = "org_" + "0".repeat(31) + "a";
  const post = (body: unknown, headers: Record<string, string> = { "x-actor-subject-id": "usr_1", "x-actor-subject-type": "user" }) =>
    new Request(`https://deploy-core.internal/v1/internal/api-v1-audit/${ORG}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("writes the edge's lines as warnings of the org, with the token's user, and nothing else", async () => {
    const out: Array<Line & { actor: AuditActor }> = [];
    const saved = { ...auditDeps };
    auditDeps.sink = () => async (a, event, context, level) => (out.push({ actor: a, event, context, level: level ?? "info" }), true);
    try {
      const env = { ENVIRONMENT: "test" } as Env;
      const ability = golden("api.auth.ability_denied", {});
      const exceeds = golden("api.auth.token_exceeds_access", {});
      expect((await route(post({ event: "api.auth.ability_denied", context: ability }), env)).status).toBe(204);
      expect((await route(post({ event: "api.auth.token_exceeds_access", context: exceeds }), env)).status).toBe(204);
      expect((await route(post({ event: "ui.server.deleted", context: {} }), env)).status).toBe(422);
      expect((await route(post({ event: "api.auth.ability_denied" }), env)).status).toBe(422);
      expect((await route(post({ event: "api.auth.ability_denied", context: ability }, {}), env)).status).toBe(422);
      expect(out.map((l) => ({ ...l, actor: { ...l.actor, requestId: "r" } }))).toEqual([
        { actor: { orgId: "00000000-0000-0000-0000-00000000000a", subjectId: "usr_1", subjectType: "user", requestId: "r" }, event: "api.auth.ability_denied", context: ability, level: "warning" },
        { actor: { orgId: "00000000-0000-0000-0000-00000000000a", subjectId: "usr_1", subjectType: "user", requestId: "r" }, event: "api.auth.token_exceeds_access", context: exceeds, level: "warning" },
      ]);
    } finally {
      Object.assign(auditDeps, saved);
    }
  });

  it("handleEdgeAuditLine() refuses other methods; the events are the middleware's denials", async () => {
    expect((await handleEdgeAuditLine(new Request("https://x/", { method: "GET" }), async () => true, actor)).status).toBe(405);
    expect(EDGE_AUDIT_EVENTS).toEqual(["api.auth.ability_denied", "api.auth.token_exceeds_access", "api.auth.scope_denied", "mcp.auth.ability_denied", "mcp.auth.token_exceeds_access", "mcp.auth.scope_denied", "mcp.tool.called", "mcp.deploy", "mcp.deployment.cancelled", "mcp.control"]);
  });

  it("writes the MCP tools' own lines (mcp.deploy, …) at info, as auditLog()'s default level", async () => {
    const levels: string[] = [];
    const sink = async (_a: unknown, _e: string, _c: unknown, level: string) => (levels.push(level), true);
    for (const event of ["mcp.deploy", "mcp.deployment.cancelled", "mcp.control", "mcp.auth.ability_denied"]) {
      const res = await handleEdgeAuditLine(new Request("https://x/", { method: "POST", body: JSON.stringify({ event, context: { tag: "prod" } }) }), sink as never, actor);
      expect(res.status).toBe(204);
    }
    expect(levels).toEqual(["info", "info", "info", "warning"]);
  });
});

describe("freeploy-mcp-server: /mcp's lines and switch", () => {
  const ORG = "org_" + "0".repeat(31) + "a";
  const post = (body: unknown) =>
    new Request(`https://deploy-core.internal/v1/internal/api-v1-audit/${ORG}`, { method: "POST", headers: { "content-type": "application/json", "x-actor-subject-id": "usr_1", "x-actor-subject-type": "user" }, body: JSON.stringify(body) });

  it("writes mcp.tool.called as info and the bridge's mcp.auth.* denials as warnings", async () => {
    const out: Line[] = [];
    const saved = { ...auditDeps };
    auditDeps.sink = () => async (_a, event, context, level) => (out.push({ event, context, level: level ?? "info" }), true);
    try {
      const env = { ENVIRONMENT: "test" } as Env;
      expect((await route(post({ event: "mcp.tool.called", context: { tool: "coolify_help", outcome: "success" } }), env)).status).toBe(204);
      expect((await route(post({ event: "mcp.auth.ability_denied", context: { required_ability: "write" } }), env)).status).toBe(204);
      expect(out.map((l) => [l.event, l.level])).toEqual([["mcp.tool.called", "info"], ["mcp.auth.ability_denied", "warning"]]);
    } finally {
      Object.assign(auditDeps, saved);
    }
  });

  it("renames a REST bridge request's api.* lines to mcp.* (CallsRestApi's audit prefix), and only those", async () => {
    const seen: string[] = [];
    const sink = async (_a: AuditActor, event: string) => (seen.push(event), true);
    const bridged = new Request("https://x/", { headers: { "x-mcp-rest-bridge": "1" } });
    await mcpBridgeSink(bridged, sink)(actor, "api.application.deployed", {});
    await mcpBridgeSink(bridged, sink)(actor, "ui.server.deleted", {});
    await mcpBridgeSink(new Request("https://x/"), sink)(actor, "api.application.deployed", {});
    expect(seen).toEqual(["mcp.application.deployed", "ui.server.deleted", "api.application.deployed"]);
  });

  it("answers the instance switch (InstanceSettings::is_mcp_server_enabled) and GithubApp::query()->exists(), 503 when they cannot be read", async () => {
    const env = { ENVIRONMENT: "test" } as Env;
    const runner = (value: boolean | null): PlatformMoreRunner => (async (_e: Env, fn: (s: never) => Promise<unknown>) => fn({ mcp: { load: async () => ({ is_mcp_server_enabled: value }) } } as never)) as PlatformMoreRunner;
    const asked: boolean[] = [];
    const apps = (exists: boolean) => async () => (asked.push(exists), exists);
    expect(await (await handleMcpEnabled(env, runner(true), apps(true))).json()).toEqual({ enabled: true, github_app_exists: true });
    expect(await (await handleMcpEnabled(env, runner(true), apps(false))).json()).toEqual({ enabled: true, github_app_exists: false });
    expect(await (await handleMcpEnabled(env, runner(false), apps(true))).json()).toEqual({ enabled: false, github_app_exists: false });
    expect(asked).toEqual([true, false]);
    const failing: PlatformMoreRunner = async () => { throw new Error("db down"); };
    expect((await handleMcpEnabled(env, failing, apps(true))).status).toBe(503);
    expect((await handleMcpEnabled(env, runner(true), async () => { throw new Error("db down"); })).status).toBe(503);
    expect((await handleMcpEnabled(env)).status).toBe(503);
  });
});
