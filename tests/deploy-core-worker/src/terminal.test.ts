// The terminal (DP-192): Coolify's TerminalSessionService (the remote commands, issue and redeem), the Terminal and
// ExecuteContainerCommand components (the containers, the checks before a token, the mode) and the terminal server's
// token handling, here split between the pages, the server's SshSession (the one-time grants) and the WebSocket route.
// The pages run against the API fixture's database (api-v1-database.ts) over an SSH executor each test scripts.
// The Worker's own module order (the router first), as its import cycle needs.
import "@deploy-core-worker/router";
import { withOrg } from "@saas/db/deploy";
import type { Env } from "@deploy-core-worker/env";
import type { ServerRemote, ServerRemoteOf } from "@deploy-core-worker/servers/remote";
import {
  keepsStdinOpenCommand,
  randomTerminalToken,
  resolveTerminalMode,
  shellAvailabilityCommand,
  terminalCommand,
  terminalContainerCommand,
  terminalShellCommand,
  terminalTokenKey,
  TERMINAL_MESSAGES,
} from "@deploy-core-worker/terminal/commands";
import { pullGrant, putGrant, terminalTokenRequest, type TerminalGrant, type TokenStorage } from "@deploy-core-worker/terminal/tokens";
import {
  issueContainerTerminal,
  issueServerTerminal,
  redeemTerminal,
  showResourceTerminal,
  showServerTerminal,
  TerminalRefusal,
  TERMINAL_PAGE_MESSAGES,
  type GrantIssuer,
  type TerminalContext,
} from "@deploy-core-worker/terminal/page";
import { handleResourceTerminal, handleServerTerminal, handleTerminalSocket, TERMINAL_CLOSE_CODES, type TerminalRunner, type TerminalSocketDeps } from "@deploy-core-worker/handlers/terminal";
import { orgPublicId } from "@deploy-core-worker/ids";
import type { LiveTerminal } from "@deploy-core-worker/terminal/session-check";
import type { TerminalAuditEntry } from "@deploy-core-worker/terminal/audit";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetcher = (handler: (req: Request) => Promise<Response> | Response): Fetcher =>
  ({ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) }) as unknown as Fetcher;
/** policy-worker allows reading, and writing (canAccessTerminal) when `write`. */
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
const actor = { subjectId: "usr_1", subjectType: "user" };

function mapStorage(): TokenStorage & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    get: async <T>(k: string) => map.get(k) as T | undefined,
    put: async <T>(k: string, v: T) => void map.set(k, v),
    delete: async (k: string) => map.delete(k),
    list: async <T>({ prefix }: { prefix: string }) => new Map([...map].filter(([k]) => k.startsWith(prefix)) as Array<[string, T]>),
  };
}

describe("TerminalSessionService's commands", () => {
  const shell =
    'PATH=$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin && if [ -f ~/.profile ]; then . ~/.profile; fi && if [ -n "$SHELL" ] && [ -x "$SHELL" ] && [ "${SHELL##*/}" != nologin ] && [ "${SHELL##*/}" != false ]; then exec $SHELL; elif command -v bash >/dev/null 2>&1; then exec bash; else sh; fi';
  it("shellCommand() for the server's own shell", () => {
    expect(terminalShellCommand()).toBe(shell);
    expect(terminalCommand("root", null, "attach")).toBe(shell);
  });
  it("containerCommand(): docker exec -it with the shell, escaped; sudo for a non-root user", () => {
    const quoted = "'" + shell.replaceAll("'", "'\\''") + "'";
    expect(terminalContainerCommand("root", "web-1", "shell")).toBe(`docker exec -it 'web-1' sh -c ${quoted}`);
    expect(terminalContainerCommand("deploy", "web-1", "shell")).toBe(`sudo docker exec -it 'web-1' sh -c ${quoted}`);
  });
  it("containerCommand() in attach mode: the last 200 lines, then docker attach with Coolify's detach keys", () => {
    expect(terminalContainerCommand("root", "web-1", "attach")).toBe(`docker logs --tail 200 'web-1' 2>&1; exec docker attach --detach-keys="ctrl-p,ctrl-q" --sig-proxy=false 'web-1'`);
    expect(terminalContainerCommand("ubuntu", "web-1", "attach")).toBe(`sudo docker logs --tail 200 'web-1' 2>&1; exec sudo docker attach --detach-keys="ctrl-p,ctrl-q" --sig-proxy=false 'web-1'`);
  });
  it("checkShellAvailability() and containerKeepsStdinOpen()", () => {
    expect(shellAvailabilityCommand("root", "db")).toBe("docker exec 'db' bash -c 'exit 0' 2>/dev/null || docker exec 'db' sh -c 'exit 0' 2>/dev/null");
    expect(keepsStdinOpenCommand("deploy", "db")).toBe("sudo docker inspect --format '{{.Config.OpenStdin}}' 'db' 2>/dev/null");
  });
  it("resolveMode(): attach only when available", () => {
    expect(resolveTerminalMode("attach", false)).toBe("shell");
    expect(resolveTerminalMode("attach", true)).toBe("attach");
    expect(resolveTerminalMode("shell", true)).toBe("shell");
    expect(resolveTerminalMode(undefined, true)).toBe("attach");
    expect(resolveTerminalMode(null, false)).toBe("shell");
  });
  it("Str::random(64) tokens, kept under their SHA-256", async () => {
    const a = randomTerminalToken();
    expect(a).toMatch(/^[a-zA-Z0-9]{64}$/);
    expect(randomTerminalToken()).not.toBe(a);
    expect(await terminalTokenKey("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("the one-time grants in the server's SshSession", () => {
  const grant: TerminalGrant = { orgId: "o", subjectId: "u", subjectType: "user", sessionId: null, serverUuid: "s", container: null, mode: "shell", expiresAt: 2_000 };
  const key = "a".repeat(64);
  it("Cache::pull(): once, and only before it expires; expired grants are dropped", async () => {
    const s = mapStorage();
    await putGrant(s, key, grant, 1_000);
    expect(await pullGrant(s, key, 1_500)).toEqual(grant);
    expect(await pullGrant(s, key, 1_500)).toBeNull();
    await putGrant(s, key, grant, 1_000);
    expect(await pullGrant(s, key, 2_000)).toBeNull();
    await putGrant(s, "b".repeat(64), { ...grant, expiresAt: 10 }, 1_000);
    await putGrant(s, key, grant, 1_000);
    expect([...s.map.keys()]).toEqual([`terminal-token:${key}`]);
  });
  it("the Durable Object's own paths, without the container", async () => {
    const s = mapStorage();
    const post = (path: string, body: unknown) => new Request(`http://ssh-executor${path}`, { method: "POST", body: JSON.stringify(body) });
    const future = { ...grant, expiresAt: Date.now() + 60_000 };
    expect((await terminalTokenRequest(s, post("/__terminal/issue", { key, grant: future }), false))!.status).toBe(204);
    expect((await terminalTokenRequest(s, post("/__terminal/issue", { key: "short", grant: future }), false))!.status).toBe(400);
    expect((await terminalTokenRequest(s, post("/__terminal/issue", { key, grant: { ...future, mode: "root" } }), false))!.status).toBe(400);
    const redeemed = await terminalTokenRequest(s, post("/__terminal/redeem", { key }), false);
    expect(await redeemed!.json()).toEqual(future);
    expect((await terminalTokenRequest(s, post("/__terminal/redeem", { key }), false))!.status).toBe(404);
    expect(await (await terminalTokenRequest(s, post("/terminal/close", {}), false))!.json()).toEqual({ closed: 0 });
    expect(await terminalTokenRequest(s, post("/terminal/close", {}), true)).toBeNull();
    expect(await terminalTokenRequest(s, post("/exec", {}), false)).toBeNull();
  });
});

describe("the Terminal pages over the fixture's database", () => {
  let fixture: FixtureDatabase;
  beforeAll(async () => {
    fixture = await fixtureDatabase();
  }, 120_000);
  afterAll(async () => fixture?.pg.close());

  const ORG = ORG_UUID[1]!;
  const APP = "a1parityimageapp00000001";
  const SERVER = "s1parityserveruuid000001";
  const CONTAINER = `${APP}-101`;

  type Script = { ps?: string; inspect?: string; shell?: boolean; stdin?: string };
  function remote(script: Script, seen: string[][]): ServerRemoteOf {
    return async () =>
      ({
        run: async (commands: string[], throwError = true) => {
          seen.push(commands);
          const c = commands[0]!;
          if (c.includes("docker ps")) return script.ps ?? "";
          if (c.includes("docker inspect --format '{{json .}}'")) return script.inspect ?? "";
          if (c.includes("bash -c 'exit 0'")) {
            if (script.shell === false && throwError) throw new Error("no shell");
            return "";
          }
          if (c.includes("OpenStdin")) return script.stdin ?? "false";
          return "";
        },
        exec: async () => ({ stdout: [], stderr: [], exitCode: 0, hostKey: null, error: null }),
      }) satisfies ServerRemote;
  }
  async function withCtx<T>(script: Script | null, fn: (ctx: TerminalContext, seen: string[][]) => Promise<T>, setup = "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1"): Promise<T> {
    return fixture.inCase(async (db) => {
      const seen: string[][] = [];
      return withOrg(db, ORG, async (tx) => {
        if (setup) await tx.execute(setup);
        return fn({ tx, orgId: ORG, env: { DEPLOY_ENCRYPTION_KEY: TEST_KEK }, remote: script ? remote(script, seen) : null }, seen);
      });
    });
  }
  const ps = JSON.stringify({ ID: "c1", Names: CONTAINER, State: "running" }) + "\n" + JSON.stringify({ ID: "c2", Names: `${APP}-pr-2`, State: "exited" });
  const running = JSON.stringify({ State: { Status: "running" } });
  const issued: Array<{ server: string; key: string; grant: TerminalGrant }> = [];
  const issuer: GrantIssuer = async (server, key, grant) => void issued.push({ server, key, grant });

  it("the server's page: shown when functional and enabled", async () => {
    expect(await withCtx({}, (ctx) => showServerTerminal(ctx, SERVER))).toEqual({ server: expect.objectContaining({ uuid: SERVER }), canUpdate: true, isTerminalEnabled: true, isFunctional: true, unavailable: null });
    const off = await withCtx({}, (ctx) => showServerTerminal(ctx, SERVER), "UPDATE deploy.server_settings SET is_terminal_enabled = false, is_reachable = true, is_usable = true WHERE server_id = 1");
    expect(off!.unavailable).toBe(TERMINAL_PAGE_MESSAGES.serverUnavailable);
    expect((await withCtx(null, (ctx) => showServerTerminal(ctx, SERVER)))!.unavailable).toBe(TERMINAL_MESSAGES.unavailable);
    expect(await withCtx({}, (ctx) => showServerTerminal(ctx, "nosuchserver"))).toBeNull();
  });

  it("a token for the server's shell, bound to the actor, the org and the server for 60 seconds", async () => {
    issued.length = 0;
    const r = await withCtx({}, (ctx) => issueServerTerminal(ctx, issuer, actor, SERVER, 1_000));
    expect(r).toMatchObject({ server: SERVER, container: null, mode: "shell", expiresIn: 60 });
    expect(issued).toEqual([{ server: SERVER, key: await terminalTokenKey(r!.token), grant: { orgId: ORG, subjectId: "usr_1", subjectType: "user", sessionId: null, serverUuid: SERVER, container: null, mode: "shell", expiresAt: 61_000 } }]);
    // DP-235: the sign-in session the page was opened with is bound to the grant.
    issued.length = 0;
    await withCtx({}, (ctx) => issueServerTerminal(ctx, issuer, { ...actor, sessionId: `ses_${"a".repeat(32)}` }, SERVER, 1_000));
    expect(issued[0]!.grant.sessionId).toBe(`ses_${"a".repeat(32)}`);
    await expect(withCtx({}, (ctx) => issueServerTerminal(ctx, issuer, actor, SERVER), "UPDATE deploy.server_settings SET is_terminal_enabled = false WHERE server_id = 1")).rejects.toThrow(TERMINAL_MESSAGES.disabled);
    await expect(withCtx({}, (ctx) => issueServerTerminal(ctx, issuer, actor, SERVER), "UPDATE deploy.server_settings SET force_disabled = true WHERE server_id = 1")).rejects.toThrow(TERMINAL_PAGE_MESSAGES.serverDisabled);
  });

  it("the resource's page lists its running containers; one is connected to at once", async () => {
    const page = await withCtx({ ps }, (ctx) => showResourceTerminal(ctx, "application", APP));
    expect(page!.containers).toEqual([{ value: `${SERVER}:${CONTAINER}`, label: expect.stringMatching(new RegExp(`^${CONTAINER} · .+`)), server: SERVER, container: CONTAINER }]);
    expect(page!.autoConnect).toBe(`${SERVER}:${CONTAINER}`);
    expect(page!.unavailable).toBeNull();
    const none = await withCtx({ ps: "" }, (ctx) => showResourceTerminal(ctx, "application", APP));
    expect(none!.unavailable).toBe(TERMINAL_PAGE_MESSAGES.resourceUnavailable);
    const off = await withCtx({ ps }, (ctx) => showResourceTerminal(ctx, "application", APP), "UPDATE deploy.server_settings SET is_terminal_enabled = false, is_reachable = true, is_usable = true WHERE server_id = 1");
    expect(off!.containers).toEqual([]);
  });

  it("a token for a container: Coolify's checks, then the mode", async () => {
    issued.length = 0;
    const target = `${SERVER}:${CONTAINER}`;
    const r = await withCtx({ ps, inspect: running, stdin: "true\n" }, async (ctx, seen) => {
      const out = await issueContainerTerminal(ctx, issuer, actor, "application", APP, { target });
      const last = seen.map((c) => c[0]!).slice(-3);
      expect(last[0]).toContain(`docker inspect --format '{{json .}}' '${CONTAINER}'`);
      expect(last.slice(1)).toEqual([shellAvailabilityCommand("root", CONTAINER), keepsStdinOpenCommand("root", CONTAINER)]);
      return out;
    });
    expect(r).toMatchObject({ server: SERVER, container: CONTAINER, mode: "attach", attachAvailable: true, hasShell: true });
    expect(issued[0]!.grant).toMatchObject({ container: CONTAINER, mode: "attach" });
    const shell = await withCtx({ ps, inspect: running, stdin: "true" }, (ctx) => issueContainerTerminal(ctx, issuer, actor, "application", APP, { target, mode: "shell" }));
    expect(shell!.mode).toBe("shell");
    const refused = (body: { target?: unknown; mode?: unknown }, script: Script) => withCtx(script, (ctx) => issueContainerTerminal(ctx, issuer, actor, "application", APP, body));
    await expect(refused({}, { ps })).rejects.toThrow(TERMINAL_PAGE_MESSAGES.selectContainer);
    await expect(refused({ target: `${SERVER}:bad name` }, { ps })).rejects.toThrow(TERMINAL_MESSAGES.invalidContainer);
    await expect(refused({ target: `${SERVER}:${APP}-pr-2` }, { ps })).rejects.toThrow(TERMINAL_PAGE_MESSAGES.containerNotFound);
    await expect(refused({ target: `${SERVER}:someone-elses` }, { ps })).rejects.toThrow(TERMINAL_PAGE_MESSAGES.containerNotFound);
    await expect(refused({ target }, { ps, inspect: JSON.stringify({ State: { Status: "exited" } }) })).rejects.toThrow(TERMINAL_MESSAGES.notRunning);
    await expect(refused({ target }, { ps, inspect: running, shell: false })).rejects.toThrow(TERMINAL_MESSAGES.noShell);
    // Without a shell, the console (attach) still opens.
    expect((await refused({ target, mode: "attach" }, { ps, inspect: running, shell: false, stdin: "true" }))!.mode).toBe("attach");
  });

  it("redeem(): the connection with the decrypted key and the remote command", async () => {
    const grant: TerminalGrant = { orgId: ORG, subjectId: "usr_1", subjectType: "user", sessionId: null, serverUuid: SERVER, container: CONTAINER, mode: "shell", expiresAt: 0 };
    const r = await withCtx({ inspect: running }, (ctx) => redeemTerminal(ctx, grant));
    expect(r.conn.privateKey).toContain("PRIVATE KEY");
    expect(r.command).toBe(terminalContainerCommand(r.conn.user, CONTAINER, "shell"));
    expect(r.attach).toBe(false);
    expect((await withCtx({}, (ctx) => redeemTerminal(ctx, { ...grant, container: null }))).command).toBe(terminalShellCommand());
    await expect(withCtx({ inspect: "" }, (ctx) => redeemTerminal(ctx, grant))).rejects.toBeInstanceOf(TerminalRefusal);
    await expect(withCtx({ inspect: running }, (ctx) => redeemTerminal(ctx, grant), "UPDATE deploy.server_settings SET is_terminal_enabled = false WHERE server_id = 1")).rejects.toThrow("Terminal target is not authorized.");
  });

  it("the routes ask for canAccessTerminal (deploy.resource.write); a denial is a 404", async () => {
    const runner: TerminalRunner = (_e, _o, fn) => fixture.inCase((db) => withOrg(db, ORG, async (tx) => (await tx.execute("UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1"), fn({ tx, orgId: ORG, env: { DEPLOY_ENCRYPTION_KEY: TEST_KEK }, remote: remote({ ps }, []) }))));
    expect((await handleServerTerminal(env(false), "req", actor, ORG, SERVER, new Request("https://x/terminal"), runner)).status).toBe(404);
    expect((await handleServerTerminal(env(true), "req", actor, ORG, SERVER, new Request("https://x/terminal"), runner)).status).toBe(200);
    // Without the SSH executor a token cannot be used: 501.
    expect((await handleServerTerminal(env(true), "req", actor, ORG, SERVER, new Request("https://x/terminal", { method: "POST" }), runner)).status).toBe(501);
    const posted = await handleServerTerminal(env(true), "req", actor, ORG, SERVER, new Request("https://x/terminal", { method: "POST" }), runner, issuer);
    expect(((await posted.json()) as { data: { token: string } }).data.token).toMatch(/^[a-zA-Z0-9]{64}$/);
    expect((await handleResourceTerminal(env(false), "req", actor, ORG, "application", [APP, "terminal"], new Request("https://x/terminal"), runner)).status).toBe(404);
    const page = await handleResourceTerminal(env(true), "req", actor, ORG, "application", [APP, "terminal"], new Request("https://x/terminal"), runner);
    const body = ((await page.json()) as { data: Record<string, unknown> }).data;
    expect((body.application as { uuid: string }).uuid).toBe(APP);
    expect(body.autoConnect).toBe(`${SERVER}:${CONTAINER}`);
    const bad = await handleResourceTerminal(env(true), "req", actor, ORG, "application", [APP, "terminal"], new Request("https://x/terminal", { method: "POST", body: "{}" }), runner, undefined, issuer);
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: { message: string } }).error.message).toBe(TERMINAL_PAGE_MESSAGES.selectContainer);
  });

  describe("the WebSocket", () => {
    const token = "T".repeat(64);
    const PUBLIC_ORG = orgPublicId(ORG);
    const upgrade = (q: string) => new Request(`https://deploy-core.internal/v1/organizations/${ORG}/deploy/terminal/ws?${q}`, { headers: { upgrade: "websocket" } });
    function deps(grant: TerminalGrant | null) {
      const calls: { pulled: Array<[string, string]>; tracked: Array<[string, string, LiveTerminal]>; audited: TerminalAuditEntry[]; connected: Array<[string, string]>; rejected: Array<[number, string]> } = { pulled: [], tracked: [], audited: [], connected: [], rejected: [] };
      const d: TerminalSocketDeps = {
        pull: async (s, k) => (calls.pulled.push([s, k]), grant),
        track: async (s, id, live) => void calls.tracked.push([s, id, live]),
        audit: async (entries) => void calls.audited.push(...entries),
        connect: async (s, h) => (calls.connected.push([s, h]), new Response("upgraded", { status: 200 })),
        reject: (code, reason) => (calls.rejected.push([code, reason]), new Response(reason, { status: 403 })),
        runner: (_e, _o, fn) => fixture.inCase((db) => withOrg(db, ORG, (tx) => fn({ tx, orgId: ORG, env: { DEPLOY_ENCRYPTION_KEY: TEST_KEK }, remote: remote({ inspect: running }, []) }))),
      };
      return { d, calls };
    }
    const grant: TerminalGrant = { orgId: ORG, subjectId: "usr_1", subjectType: "user", sessionId: `ses_${"b".repeat(32)}`, serverUuid: SERVER, container: null, mode: "shell", expiresAt: Date.now() + 60_000 };

    it("redeems the token once, asks again for canAccessTerminal, and hands the executor the session", async () => {
      const { d, calls } = deps(grant);
      const res = await handleTerminalSocket(env(true), "req", upgrade(`server=${SERVER}&token=${token}`), PUBLIC_ORG, d);
      expect(await res.text()).toBe("upgraded");
      expect(calls.pulled).toEqual([[SERVER, await terminalTokenKey(token)]]);
      const [server, header] = calls.connected[0]!;
      expect(server).toBe(SERVER);
      const session = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { conn: { privateKey: string }; command: string; attach: boolean; session: string };
      expect(session.command).toBe(terminalShellCommand());
      expect(session.conn.privateKey).toContain("PRIVATE KEY");
      expect(session.attach).toBe(false);
      // DP-235: the live session the server's SshSession watches, under the id the executor got; no key or command.
      expect(calls.tracked).toHaveLength(1);
      const [trackedServer, id, live] = calls.tracked[0]!;
      expect(trackedServer).toBe(SERVER);
      expect(id).toMatch(/^[A-Za-z0-9]{64}$/);
      expect(session.session).toBe(id);
      expect(live).toMatchObject({ orgId: ORG, subjectId: "usr_1", subjectType: "user", sessionId: grant.sessionId, serverUuid: SERVER, container: null, mode: "host", failures: 0 });
      expect(JSON.stringify(live)).not.toContain("PRIVATE KEY");
      // DP-236: terminal.session.started for the same session.
      expect(calls.audited).toEqual([{ action: "started", live, at: live.startedAt }]);
    });

    it("closes with 4403 for a bad, unknown, foreign or no-longer-allowed token", async () => {
      const cases: Array<[string, TerminalGrant | null, boolean]> = [
        [`server=${SERVER}&token=short`, grant, true],
        [`server=${SERVER}&token=${token}`, null, true],
        [`server=${SERVER}&token=${token}`, { ...grant, orgId: ORG_UUID[2]! }, true],
        [`server=${SERVER}&token=${token}`, { ...grant, serverUuid: "other" }, true],
        [`server=${SERVER}&token=${token}`, grant, false],
      ];
      for (const [q, g, write] of cases) {
        const { d, calls } = deps(g);
        await handleTerminalSocket(env(write), "req", upgrade(q), PUBLIC_ORG, d);
        expect(calls.connected).toEqual([]);
        expect(calls.rejected[0]![0]).toBe(TERMINAL_CLOSE_CODES.TOKEN_REJECTED);
      }
    });

    it("needs an upgrade, and the SSH executor", async () => {
      expect((await handleTerminalSocket(env(true), "req", new Request(`https://x/ws?token=${token}`), PUBLIC_ORG, deps(grant).d)).status).toBe(426);
      expect((await handleTerminalSocket(env(true), "req", upgrade(`server=${SERVER}&token=${token}`), PUBLIC_ORG, null)).status).toBe(501);
    });
  });
});
