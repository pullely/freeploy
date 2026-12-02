// DP-235: the terminal's 60-second session check (terminal/session-check.ts, terminal/live.ts), from Coolify 91b7e3e's
// watchTerminalSession(), terminalSessionCheckResult() and TerminalSessionService::check().
// The Worker's own module order (the router first), as its import cycle needs.
import "@deploy-core-worker/router";
import { withOrg } from "@saas/db/deploy";
import type { Env } from "@deploy-core-worker/env";
import type { TokenStorage } from "@deploy-core-worker/terminal/tokens";
import { checkLiveTerminal, sessionCheckDeps, type LiveTerminal, type OrgReader, type SessionCheckDeps } from "@deploy-core-worker/terminal/session-check";
import { LIVE_UNLISTED_GRACE_MS, TERMINAL_SESSION_CHECK_MAX_FAILURES, liveTerminalRequest, listLive, putLive, runLiveChecks, type CloseReason, type LiveExecutor } from "@deploy-core-worker/terminal/live";
import { fixtureDatabase, ORG_UUID, type FixtureDatabase } from "./api-v1-database.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetcher = (handler: (req: Request) => Promise<Response> | Response): Fetcher =>
  ({ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) }) as unknown as Fetcher;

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

const SESSION = `ses_${"c".repeat(32)}`;
const live = (over: Partial<LiveTerminal> = {}): LiveTerminal => ({
  orgId: ORG_UUID[1]!,
  subjectId: "usr_1",
  subjectType: "user",
  sessionId: SESSION,
  serverUuid: "s1parityserveruuid000001",
  serverName: "localhost",
  container: null,
  mode: "host",
  startedAt: 0,
  failures: 0,
  ...over,
});
const id = (c: string) => c.repeat(64);

describe("TerminalSessionService::check(), as terminalSessionCheckResult()", () => {
  const deps = (over: Partial<SessionCheckDeps> = {}): SessionCheckDeps => ({
    sessionActive: async () => true,
    mayAccessTerminal: async () => true,
    serverAllows: async () => true,
    ...over,
  });
  it("active while the sign-in session, the role and the server all allow it", async () => {
    expect(await checkLiveTerminal(live(), deps())).toBe("active");
  });
  it("revoked after a logout, a lost role or a removal from the team, or the server's terminal turned off", async () => {
    expect(await checkLiveTerminal(live(), deps({ sessionActive: async () => false }))).toBe("revoked");
    expect(await checkLiveTerminal(live(), deps({ mayAccessTerminal: async () => false }))).toBe("revoked");
    expect(await checkLiveTerminal(live(), deps({ serverAllows: async () => false }))).toBe("revoked");
  });
  it("an actor without a sign-in session is not asked about one", async () => {
    let asked = false;
    expect(await checkLiveTerminal(live({ sessionId: null }), deps({ sessionActive: async () => ((asked = true), false) }))).toBe("active");
    expect(asked).toBe(false);
  });
  it("failed, never revoked, when an answer cannot be had", async () => {
    const boom = async (): Promise<boolean> => {
      throw new Error("unreachable");
    };
    expect(await checkLiveTerminal(live(), deps({ sessionActive: boom }))).toBe("failed");
    expect(await checkLiveTerminal(live(), deps({ mayAccessTerminal: boom }))).toBe("failed");
    expect(await checkLiveTerminal(live(), deps({ serverAllows: boom }))).toBe("failed");
  });
});

describe("the check's questions over the bindings", () => {
  const noDb: OrgReader = async () => {
    throw new Error("no database in this test");
  };
  function env(o: { identity?: (req: Request) => Response; membership?: () => Response; write?: boolean | "outage" }): Env {
    return {
      ENVIRONMENT: "test",
      PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
      ...(o.identity ? { IDENTITY_WORKER: fetcher(o.identity) } : {}),
      MEMBERSHIP_WORKER: fetcher(o.membership ?? (() => json({ data: { memberships: [] } }))),
      POLICY_WORKER: fetcher(async () => (o.write === "outage" ? json({}, 503) : json({ data: { decision: o.write ? "allow" : "deny", allow: Boolean(o.write) } }))),
    } as Env;
  }
  it("identity: the session by its public id; a missing binding or a 5xx is unanswered", async () => {
    const seen: string[] = [];
    const d = sessionCheckDeps(env({ identity: (req) => (seen.push(new URL(req.url).pathname), json({ data: { active: false } })) }), noDb);
    expect(await d.sessionActive(SESSION)).toBe(false);
    expect(seen).toEqual([`/v1/internal/sessions/${SESSION}`]);
    expect(await sessionCheckDeps(env({ identity: () => json({ data: { active: true } }) }), noDb).sessionActive(SESSION)).toBe(true);
    await expect(sessionCheckDeps(env({ identity: () => json({}, 503) }), noDb).sessionActive(SESSION)).rejects.toThrow();
    await expect(sessionCheckDeps(env({}), noDb).sessionActive(SESSION)).rejects.toThrow();
  });
  it("canAccessTerminal: deploy.resource.write again; an outage of membership or policy is unanswered", async () => {
    expect(await sessionCheckDeps(env({ write: true }), noDb).mayAccessTerminal(live())).toBe(true);
    expect(await sessionCheckDeps(env({ write: false }), noDb).mayAccessTerminal(live())).toBe(false);
    await expect(sessionCheckDeps(env({ write: "outage" }), noDb).mayAccessTerminal(live())).rejects.toThrow();
    await expect(sessionCheckDeps(env({ write: true, membership: () => json({}, 500) }), noDb).mayAccessTerminal(live())).rejects.toThrow();
  });

  describe("the server, over the fixture's database", () => {
    let fixture: FixtureDatabase;
    beforeAll(async () => {
      fixture = await fixtureDatabase();
    }, 120_000);
    afterAll(async () => fixture?.pg.close());
    const reader =
      (setup: string | null): OrgReader =>
      (_env, orgId, fn) =>
        fixture.inCase((db) => withOrg(db, orgId, async (tx) => (setup ? await tx.execute(setup) : undefined, fn(tx))));
    it("the org's server with its terminal enabled, not force-disabled", async () => {
      const e = env({ write: true });
      expect(await sessionCheckDeps(e, reader(null)).serverAllows(live())).toBe(true);
      expect(await sessionCheckDeps(e, reader("UPDATE deploy.server_settings SET is_terminal_enabled = false WHERE server_id = 1")).serverAllows(live())).toBe(false);
      expect(await sessionCheckDeps(e, reader("UPDATE deploy.server_settings SET force_disabled = true WHERE server_id = 1")).serverAllows(live())).toBe(false);
      expect(await sessionCheckDeps(e, reader(null)).serverAllows(live({ serverUuid: "nosuchserver" }))).toBe(false);
      // Another org cannot see the server.
      expect(await sessionCheckDeps(e, reader(null)).serverAllows(live({ orgId: ORG_UUID[2]! }))).toBe(false);
    });
  });
});

describe("the live sessions in the server's SshSession", () => {
  function executor(ids: string[] | null | "down", ended: Array<{ session: string; reason: string; endedAt: number }> = []) {
    const closed: Array<[string, CloseReason]> = [];
    const x: LiveExecutor = {
      sessions: async () => {
        if (ids === "down") throw new Error("no answer");
        return ids === null ? null : { live: ids, ended };
      },
      close: async (sid, reason) => void closed.push([sid, reason]),
    };
    return { x, closed };
  }

  it("POST /__terminal/live keeps a record under its id; anything else is a 400", async () => {
    const s = mapStorage();
    const post = (body: unknown) => new Request("http://ssh-executor/__terminal/live", { method: "POST", body: JSON.stringify(body) });
    expect((await liveTerminalRequest(s, post({ id: id("a"), live: live() }))).status).toBe(204);
    expect((await liveTerminalRequest(s, post({ id: "short", live: live() }))).status).toBe(400);
    expect((await liveTerminalRequest(s, post({ id: id("b"), live: { ...live(), mode: "root" } }))).status).toBe(400);
    expect((await liveTerminalRequest(s, new Request("http://ssh-executor/__terminal/live"))).status).toBe(405);
    expect([...(await listLive(s)).keys()]).toEqual([id("a")]);
  });

  it("a revoked session is ended in the executor and forgotten; an active one is kept", async () => {
    const s = mapStorage();
    await putLive(s, id("a"), live());
    await putLive(s, id("b"), live({ subjectId: "usr_2" }));
    const { x, closed } = executor([id("a"), id("b")]);
    const out = await runLiveChecks(s, x, async (l) => (l.subjectId === "usr_2" ? "revoked" : "active"), 1_000_000);
    expect(closed).toEqual([[id("b"), "revoked"]]);
    expect(out.remaining).toBe(1);
    expect(out.ended.map((e) => [e.id, e.reason, e.at])).toEqual([[id("b"), "revoked", 1_000_000]]);
    expect([...(await listLive(s)).keys()]).toEqual([id("a")]);
  });

  it("DP-236: an end the executor reports gives its reason and time; an unknown reason reads as disconnected", async () => {
    const s = mapStorage();
    await putLive(s, id("a"), live());
    await putLive(s, id("b"), live());
    await putLive(s, id("c"), live());
    const { x } = executor([id("a")], [
      { session: id("a"), reason: "exited", endedAt: 900_000 },
      { session: id("b"), reason: "max_duration", endedAt: 950_000 },
      { session: id("c"), reason: "nonsense", endedAt: 960_000 },
      { session: id("z"), reason: "idle", endedAt: 970_000 },
    ]);
    const checked: string[] = [];
    const out = await runLiveChecks(s, x, async (l) => (checked.push(l.subjectId), "active"), 1_000_000);
    expect(out.ended.map((e) => [e.id, e.reason, e.at])).toEqual([
      [id("a"), "exited", 900_000],
      [id("b"), "max_duration", 950_000],
      [id("c"), "disconnected", 960_000],
    ]);
    expect(checked).toEqual([]);
    expect(out.remaining).toBe(0);
  });

  it("three failed checks in a row end it with 'unverified'; an active check resets the count", async () => {
    const s = mapStorage();
    await putLive(s, id("a"), live());
    const { x, closed } = executor([id("a")]);
    for (let i = 1; i < TERMINAL_SESSION_CHECK_MAX_FAILURES; i++) {
      await runLiveChecks(s, x, async () => "failed", 1_000_000);
      expect((await listLive(s)).get(id("a"))!.failures).toBe(i);
    }
    await runLiveChecks(s, x, async () => "active", 1_000_000);
    expect((await listLive(s)).get(id("a"))!.failures).toBe(0);
    for (let i = 0; i < TERMINAL_SESSION_CHECK_MAX_FAILURES; i++) await runLiveChecks(s, x, async () => "failed", 1_000_000);
    expect(closed).toEqual([[id("a"), "unverified"]]);
    expect((await listLive(s)).size).toBe(0);
  });

  it("a session the executor no longer lists is forgotten unchecked, after a grace for its socket to open", async () => {
    const s = mapStorage();
    await putLive(s, id("a"), live({ startedAt: 0 }));
    await putLive(s, id("b"), live({ startedAt: 1_000_000 - 1_000 }));
    const checked: string[] = [];
    const { x, closed } = executor([]);
    const out = await runLiveChecks(s, x, async (l) => (checked.push(String(l.startedAt)), "active"), 1_000_000);
    expect(out.ended.map((e) => [e.id, e.reason])).toEqual([[id("a"), "disconnected"]]);
    expect(checked).toEqual([String(1_000_000 - 1_000)]);
    expect(closed).toEqual([]);
    expect(out.remaining).toBe(1);
    // The container is not running: no session is live.
    const stopped = await runLiveChecks(s, executor(null).x, async () => "active", 1_000_000 + LIVE_UNLISTED_GRACE_MS);
    expect(stopped.remaining).toBe(0);
  });

  it("an executor that does not answer forgets nothing, and a close that fails is asked again", async () => {
    const s = mapStorage();
    await putLive(s, id("a"), live());
    const out = await runLiveChecks(s, executor("down").x, async () => "active", 1_000_000);
    expect(out.remaining).toBe(1);
    const failing: LiveExecutor = {
      sessions: async () => ({ live: [id("a")], ended: [] }),
      close: async () => {
        throw new Error("no answer");
      },
    };
    expect((await runLiveChecks(s, failing, async () => "revoked", 1_000_000)).remaining).toBe(1);
    const { x, closed } = executor([id("a")]);
    expect((await runLiveChecks(s, x, async () => "revoked", 1_000_000)).remaining).toBe(0);
    expect(closed).toEqual([[id("a"), "revoked"]]);
  });

  it("nothing to do without records", async () => {
    let asked = false;
    const x: LiveExecutor = { sessions: async () => ((asked = true), { live: [], ended: [] }), close: async () => undefined };
    expect(await runLiveChecks(mapStorage(), x, async () => "active")).toEqual({ remaining: 0, ended: [] });
    expect(asked).toBe(false);
  });
});
