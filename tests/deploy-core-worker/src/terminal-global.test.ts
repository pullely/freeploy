// DP-236: the global Terminal page (Coolify 91b7e3e's Terminal\Index) and the terminal's audit log lines
// (TerminalSessionService's terminal.session.started and terminal.session.ended).
// The Worker's own module order (the router first), as its import cycle needs.
import "@deploy-core-worker/router";
import { withOrg } from "@saas/db/deploy";
import type { Env } from "@deploy-core-worker/env";
import type { ServerRemote, ServerRemoteOf } from "@deploy-core-worker/servers/remote";
import type { TerminalGrant } from "@deploy-core-worker/terminal/tokens";
import { TERMINAL_MESSAGES, terminalTokenKey } from "@deploy-core-worker/terminal/commands";
import type { GrantIssuer, TerminalContext } from "@deploy-core-worker/terminal/page";
import { GLOBAL_TERMINAL_MESSAGES, LOAD_ALL_CONTAINERS_COMMAND, issueGlobalTerminal, showGlobalTerminal } from "@deploy-core-worker/terminal/global";
import { terminalAuditDescription, terminalAuditInput, terminalAuditOf, terminalEndReasonOf } from "@deploy-core-worker/terminal/audit";
import type { LiveTerminal } from "@deploy-core-worker/terminal/session-check";
import { handleGlobalTerminal, liveTerminalOf, TERMINAL_PAGE_RE, TERMINAL_WS_RE, type TerminalRunner } from "@deploy-core-worker/handlers/terminal";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetcher = (handler: (req: Request) => Promise<Response> | Response): Fetcher =>
  ({ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) }) as unknown as Fetcher;
function env(write: boolean): Env {
  return {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(async (req) => {
      const { action } = (await req.json()) as { action: string };
      const allow = action === "deploy.resource.write" ? write : true;
      return json({ data: { decision: allow ? "allow" : "deny", allow } });
    }),
  } as Env;
}
const actor = { subjectId: "usr_1", subjectType: "user", sessionId: `ses_${"d".repeat(32)}` };

const live = (over: Partial<LiveTerminal> = {}): LiveTerminal => ({
  orgId: ORG_UUID[1]!,
  subjectId: "usr_1",
  subjectType: "user",
  sessionId: `ses_${"0123456789abcdef".repeat(2)}`,
  serverUuid: "s1",
  serverName: "localhost",
  container: "web-1",
  mode: "shell",
  startedAt: 1_000_000,
  failures: 0,
  ...over,
});

describe("the terminal's audit lines", () => {
  it("auditContext(): Coolify's description, the container or host", () => {
    expect(terminalAuditDescription("started", live())).toBe("Terminal session started on localhost (web-1)");
    expect(terminalAuditDescription("ended", live({ container: null, mode: "host" }))).toBe("Terminal session ended on localhost (host)");
  });
  it("terminal.session.started: the actor with the sign-in session, the server as subject, the bare org", () => {
    let n = 0;
    const input = terminalAuditInput({ action: "started", live: live(), at: 1_000_000 }, "req_1", () => `id${++n}`);
    expect(input.event).toMatchObject({
      id: "id1",
      type: "terminal.session.started",
      source: "deploy-core-worker",
      actorType: "user",
      actorId: "usr_1",
      actorSessionId: "01234567-89ab-cdef-0123-456789abcdef",
      orgId: ORG_UUID[1],
      subjectKind: "server",
      subjectId: "s1",
      subjectName: "localhost",
      requestId: "req_1",
      payload: { resource: "server", serverUuid: "s1", serverName: "localhost", container: "web-1", mode: "shell" },
    });
    expect(input.event.occurredAt.getTime()).toBe(1_000_000);
    expect(input.audit).toEqual({ id: "id2", category: "terminal", description: "Terminal session started on localhost (web-1)" });
  });
  it("terminal.session.ended: the reason and the duration in seconds", () => {
    const input = terminalAuditInput({ action: "ended", live: live({ sessionId: null }), at: 1_000_000 + 125_400, reason: "idle" }, "req_1");
    expect(input.event.type).toBe("terminal.session.ended");
    expect(input.event.actorSessionId).toBeNull();
    expect(input.event.payload).toMatchObject({ reason: "idle", durationSeconds: 125 });
  });
  it("DP-254: the browser's address and user agent from the page's request (auditContext()'s actor_ip, actor_user_agent)", () => {
    const grant = { orgId: ORG_UUID[1]!, subjectId: "usr_1", subjectType: "user", sessionId: null, serverUuid: "s1", container: null, mode: "shell" as const, expiresAt: 0, clientIp: "203.0.113.7", userAgent: "Mozilla/5.0" };
    const record = liveTerminalOf(grant, { serverName: "localhost" } as Parameters<typeof liveTerminalOf>[1], 5);
    expect(record).toMatchObject({ clientIp: "203.0.113.7", userAgent: "Mozilla/5.0", mode: "host" });
    const started = terminalAuditInput({ action: "started", live: record, at: 5 }, "req_1");
    expect(started.event.actorIp).toBe("203.0.113.7");
    expect(started.event.payload).toMatchObject({ userAgent: "Mozilla/5.0" });
    const ended = terminalAuditInput({ action: "ended", live: record, at: 6, reason: "exited" }, "req_1");
    expect([ended.event.actorIp, (ended.event.payload as Record<string, unknown>).userAgent]).toEqual(["203.0.113.7", "Mozilla/5.0"]);
    // Without them (an API key's page request, or a request api-edge had none for): none.
    const bare = terminalAuditInput({ action: "started", live: live(), at: 5 }, "req_1");
    expect(bare.event.actorIp).toBeNull();
    expect(bare.event.payload).not.toHaveProperty("userAgent");
  });
  it("the reasons are Coolify's; nothing is written without a database", async () => {
    expect(terminalEndReasonOf("max_duration")).toBe("max_duration");
    expect(terminalEndReasonOf("logout")).toBeNull();
    await expect(terminalAuditOf({})([{ action: "started", live: live(), at: 0 }], "req")).resolves.toBeUndefined();
  });
});

describe("the global Terminal page over the fixture's database", () => {
  let fixture: FixtureDatabase;
  beforeAll(async () => {
    fixture = await fixtureDatabase();
  }, 120_000);
  afterAll(async () => fixture?.pg.close());

  const ORG = ORG_UUID[1]!;
  const SERVER = "s1parityserveruuid000001";
  const ps = [JSON.stringify({ Names: "zeta-1", State: "running" }), JSON.stringify({ Names: "alpha-1", State: "running" }), JSON.stringify({ Names: "old-1", State: "exited" }), JSON.stringify({ Names: "bad name", State: "running" })].join("\n");
  const running = JSON.stringify({ State: { Status: "running" } });

  function remote(seen: string[][], fail = false): ServerRemoteOf {
    return async () =>
      ({
        run: async (commands: string[]) => {
          seen.push(commands);
          const c = commands[0]!;
          if (c === LOAD_ALL_CONTAINERS_COMMAND) {
            if (fail) throw new Error("ssh: connect refused");
            return ps;
          }
          if (c.includes("docker inspect --format '{{json .}}'")) return running;
          if (c.includes("OpenStdin")) return "true";
          return "";
        },
        exec: async () => ({ stdout: [], stderr: [], exitCode: 0, hostKey: null, error: null }),
      }) satisfies ServerRemote;
  }
  const setupOk = "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1";
  async function withCtx<T>(fn: (ctx: TerminalContext, seen: string[][]) => Promise<T>, setup = setupOk, fail = false): Promise<T> {
    return fixture.inCase(async (db) => {
      const seen: string[][] = [];
      return withOrg(db, ORG, async (tx) => {
        if (setup) await tx.execute(setup);
        return fn({ tx, orgId: ORG, env: { DEPLOY_ENCRYPTION_KEY: TEST_KEK }, remote: remote(seen, fail) }, seen);
      });
    });
  }
  const issued: Array<{ server: string; key: string; grant: TerminalGrant }> = [];
  const issuer: GrantIssuer = async (server, key, grant) => void issued.push({ server, key, grant });

  it("mount() and loadContainers(): the reachable servers with the terminal on, their running containers by name", async () => {
    const page = await withCtx((ctx) => showGlobalTerminal(ctx));
    const server = page.servers.find((s) => s.uuid === SERVER);
    expect(server).toBeDefined();
    const mine = page.containers.filter((c) => c.server === SERVER);
    expect(mine).toEqual([
      { value: `${SERVER}:alpha-1`, name: "alpha-1", server: SERVER },
      { value: `${SERVER}:zeta-1`, name: "zeta-1", server: SERVER },
    ]);
    expect(page.errors).toEqual([]);
  });
  it("a server whose terminal is off, or that is not reachable, is left out", async () => {
    const off = await withCtx((ctx) => showGlobalTerminal(ctx), "UPDATE deploy.server_settings SET is_terminal_enabled = false, is_reachable = true, is_usable = true WHERE server_id = 1");
    expect(off.servers.find((s) => s.uuid === SERVER)).toBeUndefined();
    const unreachable = await withCtx((ctx) => showGlobalTerminal(ctx), "UPDATE deploy.server_settings SET is_reachable = false WHERE server_id = 1");
    expect(unreachable.servers.find((s) => s.uuid === SERVER)).toBeUndefined();
  });
  it("a listing that fails names the server", async () => {
    const page = await withCtx((ctx) => showGlobalTerminal(ctx), setupOk, true);
    expect(page.errors.find((e) => e.server === SERVER)?.error).toBe("ssh: connect refused");
    expect(page.servers.find((s) => s.uuid === SERVER)).toBeDefined();
  });
  it("connectToContainer(): a server's token, a container's token with the checks, or Coolify's refusals", async () => {
    issued.length = 0;
    await expect(withCtx((ctx) => issueGlobalTerminal(ctx, issuer, actor, {}))).rejects.toThrow(GLOBAL_TERMINAL_MESSAGES.selectTarget);
    const host = await withCtx((ctx) => issueGlobalTerminal(ctx, issuer, actor, { target: SERVER }, 1_000));
    expect(host).toMatchObject({ server: SERVER, container: null, mode: "shell" });
    const box = await withCtx((ctx) => issueGlobalTerminal(ctx, issuer, actor, { target: `${SERVER}:alpha-1`, mode: "attach" }, 1_000));
    expect(box).toMatchObject({ server: SERVER, container: "alpha-1", mode: "attach", attachAvailable: true });
    expect(issued[1]).toEqual({ server: SERVER, key: await terminalTokenKey(box!.token), grant: expect.objectContaining({ container: "alpha-1", mode: "attach", sessionId: actor.sessionId }) });
    // DP-254: issue() keeps the browser's address and user agent of the page's request with the token.
    await withCtx((ctx) => issueGlobalTerminal(ctx, issuer, { ...actor, clientIp: "203.0.113.7", userAgent: "Mozilla/5.0" }, { target: SERVER }, 1_000));
    expect(issued[2]!.grant).toMatchObject({ clientIp: "203.0.113.7", userAgent: "Mozilla/5.0" });
    expect(issued[1]!.grant).not.toHaveProperty("clientIp");
    await expect(withCtx((ctx) => issueGlobalTerminal(ctx, issuer, actor, { target: `${SERVER}:bad name` }))).rejects.toThrow(TERMINAL_MESSAGES.invalidContainer);
    await expect(withCtx((ctx) => issueGlobalTerminal(ctx, issuer, actor, { target: `nosuchserver:alpha-1` }))).rejects.toThrow(TERMINAL_MESSAGES.notAllowed);
    expect(await withCtx((ctx) => issueGlobalTerminal(ctx, issuer, actor, { target: "nosuchserver" }))).toBeNull();
    await expect(withCtx((ctx) => issueGlobalTerminal(ctx, issuer, actor, { target: SERVER }), "UPDATE deploy.server_settings SET is_terminal_enabled = false WHERE server_id = 1")).rejects.toThrow(TERMINAL_MESSAGES.disabled);
  });
  it("the route: canAccessTerminal (a denial is a 404), the page, a token, 501 without the SSH executor", async () => {
    expect(TERMINAL_PAGE_RE.test("/v1/organizations/org_1/deploy/terminal")).toBe(true);
    expect(TERMINAL_PAGE_RE.test("/v1/organizations/org_1/deploy/terminal/ws")).toBe(false);
    expect(TERMINAL_WS_RE.test("/v1/organizations/org_1/deploy/terminal")).toBe(false);
    const runner: TerminalRunner = (_e, _o, fn) => fixture.inCase((db) => withOrg(db, ORG, async (tx) => (await tx.execute(setupOk), fn({ tx, orgId: ORG, env: { DEPLOY_ENCRYPTION_KEY: TEST_KEK }, remote: remote([]) }))));
    expect((await handleGlobalTerminal(env(false), "req", actor, ORG, new Request("https://x/terminal"), runner)).status).toBe(404);
    const page = await handleGlobalTerminal(env(true), "req", actor, ORG, new Request("https://x/terminal"), runner);
    expect(page.status).toBe(200);
    expect(((await page.json()) as { data: { servers: unknown[] } }).data.servers.length).toBeGreaterThan(0);
    const post = (body: unknown) => new Request("https://x/terminal", { method: "POST", body: JSON.stringify(body) });
    expect((await handleGlobalTerminal(env(true), "req", actor, ORG, post({ target: SERVER }), runner)).status).toBe(501);
    const ok = await handleGlobalTerminal(env(true), "req", actor, ORG, post({ target: SERVER }), runner, issuer);
    expect(((await ok.json()) as { data: { token: string } }).data.token).toMatch(/^[A-Za-z0-9]{64}$/);
    const none = await handleGlobalTerminal(env(true), "req", actor, ORG, post({}), runner, issuer);
    expect(none.status).toBe(422);
    expect(((await none.json()) as { error: { message: string } }).error.message).toBe(GLOBAL_TERMINAL_MESSAGES.selectTarget);
    expect((await handleGlobalTerminal(env(true), "req", actor, ORG, new Request("https://x/terminal", { method: "DELETE" }), runner)).status).toBe(405);
  });
});
