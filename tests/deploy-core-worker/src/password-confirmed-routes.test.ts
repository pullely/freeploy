/// <reference types="@cloudflare/workers-types" />
// DP-266: the other actions whose Livewire method calls verifyPasswordConfirmation() — Danger::delete and flush,
// Service\Index's deletes, the storages' and file mounts' deletes, BackupEdit, the backup executions, ImportForm,
// VolumeBackups and the server's TerminalAccess and HostKey — answer 423 until the session confirmed its password,
// once the actor is authorized (authorizeDeploy()).
import type { Env } from "@deploy-core-worker/env";
import { auditDeps, route, type ActorContext } from "@deploy-core-worker/router";
import { PASSWORD_CONFIRMED_ROUTES, passwordConfirmedRoute, passwordGate, passwordConfirmationDeps, type PasswordConfirmationDeps, type SessionPasswordConfirmation } from "@deploy-core-worker/password-confirmation";
import { authorizeDeploy } from "@deploy-core-worker/handlers/cloud-tokens";

const SESSION = "ses_0123456789abcdef0123456789abcdef";
const ORG = "org_" + "0".repeat(31) + "a";
const ORG_UUID = "00000000-0000-0000-0000-00000000000a";
const U = "11111111-2222-3333-4444-555555555555";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function fetcher(handler: (req: Request) => Promise<Response> | Response): Fetcher {
  return { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) } as unknown as Fetcher;
}
const deps = (state: SessionPasswordConfirmation): PasswordConfirmationDeps => ({ twoStepConfirmationDisabled: async () => false, session: async () => state });
const UNCONFIRMED = { active: true, required: true, confirmed: false };
const CONFIRMED = { active: true, required: true, confirmed: true };

const env = (allow = true) =>
  ({
    ENVIRONMENT: "test",
    PLATFORM_DB: { connectionString: "postgres://unused.invalid:1/x" },
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(() => json({ data: { decision: allow ? "allow" : "deny", allow } })),
  }) as unknown as Env;

describe("PASSWORD_CONFIRMED_ROUTES", () => {
  it("lists the console routes of the actions that call verifyPasswordConfirmation()", () => {
    const asked: Array<[string, string]> = [
      ["DELETE", `applications/${U}`],
      ["DELETE", `databases/${U}`],
      ["DELETE", `services/${U}/danger`],
      ["POST", `databases/${U}/danger/flush`],
      ["DELETE", `services/${U}/parts/${U}`],
      ["DELETE", `applications/${U}/storages/volumes/3`],
      ["DELETE", `databases/${U}/storages/files/3`],
      ["DELETE", `services/${U}/storages/${U}/volumes/3`],
      ["DELETE", `services/${U}/storages/${U}/files/3`],
      ["DELETE", `databases/${U}/backups/${U}`],
      ["DELETE", `services/${U}/databases/${U}/backups/${U}`],
      ["DELETE", `databases/${U}/backups/${U}/executions/${U}`],
      ["POST", `databases/${U}/import`],
      ["POST", `services/${U}/databases/${U}/import`],
      ["DELETE", `applications/${U}/backups/${U}`],
      ["DELETE", `services/${U}/storage-backups/${U}`],
      ["DELETE", `applications/${U}/backups/${U}/executions/12`],
      ["DELETE", `services/${U}/storage-backups/${U}/executions/12`],
      ["POST", `servers/${U}/security/terminal`],
      ["POST", `servers/${U}/security/host-key/trust`],
      ["POST", `servers/${U}/security/host-key/reset`],
      ["POST", `servers/${U}/security/host-key/check`],
    ];
    for (const [method, path] of asked) expect([method, path, passwordConfirmedRoute(method, path) !== null]).toEqual([method, path, true]);
    // Coolify's other dialogs (:confirmWithPassword="false"), its reads, and the actions that do not check it.
    const not: Array<[string, string]> = [
      ["GET", `applications/${U}`],
      ["PATCH", `applications/${U}`],
      ["DELETE", `projects/${U}`],
      ["DELETE", `projects/${U}/environments/${U}`],
      ["DELETE", `applications/${U}/tags/3`],
      ["PATCH", `applications/${U}/storages/volumes/3`],
      ["POST", `databases/${U}/import/check`],
      ["POST", `applications/${U}/backups/${U}/executions/cleanup-deleted`],
      ["PATCH", `servers/${U}/security/host-key/mode`],
      ["DELETE", `servers/${U}`],
      ["DELETE", `services/${U}/scheduled-tasks/${U}`],
    ];
    for (const [method, path] of not) expect([method, path, passwordConfirmedRoute(method, path)]).toEqual([method, path, null]);
    expect(PASSWORD_CONFIRMED_ROUTES.every((r) => r.coolify.includes("::"))).toBe(true);
  });
});

describe("authorizeDeploy(): authorize, then the password", () => {
  const user = (confirmation?: PasswordConfirmationDeps): ActorContext => ({ subjectId: "usr_1", subjectType: "user", sessionId: SESSION, ...(confirmation ? { passwordConfirmation: confirmation } : {}) });

  it("asks for a write of a listed route, after the policy allowed it", async () => {
    const refused = await authorizeDeploy(env(), "r", user(deps(UNCONFIRMED)), ORG_UUID, true);
    expect(refused.ok ? 200 : refused.response.status).toBe(423);
    const ok = await authorizeDeploy(env(), "r", user(deps(CONFIRMED)), ORG_UUID, true);
    expect(ok.ok).toBe(true);
    // A denied actor gets the usual 404, never the question.
    const denied = await authorizeDeploy(env(false), "r", user(deps(UNCONFIRMED)), ORG_UUID, true);
    expect(denied.ok ? 200 : denied.response.status).toBe(404);
    // A read, and a request route() did not mark, are not asked.
    expect((await authorizeDeploy(env(), "r", user(deps(UNCONFIRMED)), ORG_UUID, false)).ok).toBe(true);
    expect((await authorizeDeploy(env(), "r", user(), ORG_UUID, true)).ok).toBe(true);
  });
});

describe("route() marks the listed console routes", () => {
  const saved = { gate: passwordGate.deps, sink: auditDeps.sink, rows: auditDeps.rows, fields: auditDeps.fields };
  afterEach(() => {
    passwordGate.deps = saved.gate;
    auditDeps.sink = saved.sink;
    auditDeps.rows = saved.rows;
    if (saved.fields) auditDeps.fields = saved.fields;
  });
  const headers = { "x-actor-subject-id": "usr_1", "x-actor-subject-type": "user", "x-actor-session": SESSION };
  const req = (method: string, path: string) => new Request(`https://x/v1/organizations/${ORG}/deploy/${path}`, { method, headers });

  it("answers 423 (no-store) for an unconfirmed session, 404 for a denied actor, and leaves other routes alone", async () => {
    const lines: string[] = [];
    auditDeps.sink = () => async (_a, event) => (lines.push(event), true);
    auditDeps.rows = () => async () => null;
    auditDeps.fields = () => async () => null;
    passwordGate.deps = () => deps(UNCONFIRMED);
    for (const [method, path] of [
      ["DELETE", `applications/${U}`],
      ["POST", `servers/${U}/security/terminal`],
      ["DELETE", `services/${U}/storage-backups/${U}/executions/12`],
      ["POST", `databases/${U}/import`],
    ] as const) {
      const res = await route(req(method, path), env());
      expect([method, path, res.status, res.headers.get("cache-control")]).toEqual([method, path, 423, "no-store"]);
      expect([method, path, (await route(req(method, path), env(false))).status]).toEqual([method, path, 404]);
    }
    // No audit line for a refused action.
    expect(lines).toEqual([]);
    // The API's own routes and the console's other actions are not asked: the handler runs (and fails on the
    // unreachable database here), the answer is never 423.
    const other = await route(req("PATCH", `servers/${U}/security/host-key/mode`), env());
    expect(other.status).not.toBe(423);
  });

  it("the default questions are identity's over IDENTITY_WORKER", () => {
    expect(passwordGate.deps).toBe(passwordConfirmationDeps);
  });
});
