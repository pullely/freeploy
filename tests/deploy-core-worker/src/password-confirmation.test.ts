/// <reference types="@cloudflare/workers-types" />
// DP-243, DP-244: Coolify's shouldSkipPasswordConfirmation() over identity's answer for the actor's session, and the
// console's question (GET …/deploy/password-confirmation).
import type { Env } from "@deploy-core-worker/env";
import { route } from "@deploy-core-worker/router";
import {
  passwordConfirmationDeps,
  requirePasswordConfirmation,
  shouldSkipPasswordConfirmation,
  type PasswordConfirmationDeps,
  type SessionPasswordConfirmation,
} from "@deploy-core-worker/password-confirmation";
import { ORG_DEPLOY_PASSWORD_CONFIRMATION_RE, handlePasswordConfirmation } from "@deploy-core-worker/handlers/password-confirmation";

const SESSION = "ses_0123456789abcdef0123456789abcdef";
const ORG = "org_" + "0".repeat(31) + "a";
const ORG_UUID = "00000000-0000-0000-0000-00000000000a";
const user = { subjectId: "usr_1", subjectType: "user", sessionId: SESSION };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function fetcher(handler: (req: Request) => Promise<Response> | Response): Fetcher {
  return { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) } as unknown as Fetcher;
}
const deps = (state: SessionPasswordConfirmation, disabled = false): PasswordConfirmationDeps => ({ twoStepConfirmationDisabled: async () => disabled, session: async () => state });

describe("shouldSkipPasswordConfirmation()", () => {
  it("skips for the instance setting, a user who has no password to confirm, and a fresh confirmation", async () => {
    expect(await shouldSkipPasswordConfirmation(user, deps({ active: true, required: true, confirmed: false }, true))).toBe(true);
    expect(await shouldSkipPasswordConfirmation(user, deps({ active: true, required: false, confirmed: false }))).toBe(true);
    expect(await shouldSkipPasswordConfirmation(user, deps({ active: true, required: true, confirmed: true }))).toBe(true);
    expect(await shouldSkipPasswordConfirmation(user, deps({ active: true, required: true, confirmed: false }))).toBe(false);
    // A revoked or expired session, and a request without a session (an API token), are never confirmed.
    expect(await shouldSkipPasswordConfirmation(user, deps({ active: false, required: false, confirmed: true }))).toBe(false);
    expect(await shouldSkipPasswordConfirmation({ subjectId: "usr_1", subjectType: "user" }, deps({ active: true, required: true, confirmed: true }))).toBe(false);
  });

  it("requirePasswordConfirmation(): 423 to ask, 503 when it cannot be answered", async () => {
    expect(await requirePasswordConfirmation(user, "r", deps({ active: true, required: true, confirmed: true }))).toBeNull();
    const asked = (await requirePasswordConfirmation(user, "r", deps({ active: true, required: true, confirmed: false })))!;
    expect(asked.status).toBe(423);
    expect(((await asked.json()) as { error: { code: string; message: string } }).error).toMatchObject({ code: "password_confirmation_required", message: "Password confirmation required." });
    const down = await requirePasswordConfirmation(user, "r", { twoStepConfirmationDisabled: async () => false, session: () => Promise.reject(new Error("x")) });
    expect(down!.status).toBe(503);
  });
});

describe("passwordConfirmationDeps(): identity over IDENTITY_WORKER", () => {
  it("asks identity's internal route with the session's public id, and reads three booleans", async () => {
    const seen: Array<{ url: string; requestId: string | null; authorization: string | null }> = [];
    const env = {
      IDENTITY_WORKER: fetcher((req) => {
        seen.push({ url: req.url, requestId: req.headers.get("x-request-id"), authorization: req.headers.get("authorization") });
        return json({ data: { active: true, required: true, confirmed: true } });
      }),
    } as unknown as Env;
    expect(await passwordConfirmationDeps(env, "req_9").session(SESSION)).toEqual({ active: true, required: true, confirmed: true });
    expect(seen).toEqual([{ url: `http://identity-worker/v1/internal/sessions/${SESSION}/password-confirmation`, requestId: "req_9", authorization: null }]);
  });

  it("an unbound identity, an error status or an incomplete answer is unanswered, never a yes", async () => {
    await expect(passwordConfirmationDeps({} as Env, "r").session(SESSION)).rejects.toThrow();
    await expect(passwordConfirmationDeps({ IDENTITY_WORKER: fetcher(() => json({}, 503)) } as unknown as Env, "r").session(SESSION)).rejects.toThrow();
    await expect(passwordConfirmationDeps({ IDENTITY_WORKER: fetcher(() => json({ data: { active: true, confirmed: true } })) } as unknown as Env, "r").session(SESSION)).rejects.toThrow();
    await expect(passwordConfirmationDeps({} as Env, "r").twoStepConfirmationDisabled()).rejects.toThrow();
  });
});

describe("GET /v1/organizations/{org}/deploy/password-confirmation", () => {
  const env = (allow = true) =>
    ({
      ENVIRONMENT: "test",
      PLATFORM_DB: { connectionString: "postgres://unused" },
      MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
      POLICY_WORKER: fetcher(() => json({ data: { decision: allow ? "allow" : "deny", allow } })),
    }) as unknown as Env;
  const get = (method = "GET") => new Request(`https://x/v1/organizations/${ORG}/deploy/password-confirmation`, { method });

  it("answers skip for a member; a non-member gets the usual 404", async () => {
    const yes = await handlePasswordConfirmation(env(), "r", user, ORG_UUID, get(), deps({ active: true, required: true, confirmed: true }));
    expect([yes.status, ((await yes.json()) as { data: unknown }).data]).toEqual([200, { skip: true }]);
    const no = await handlePasswordConfirmation(env(), "r", user, ORG_UUID, get(), deps({ active: true, required: true, confirmed: false }));
    expect(((await no.json()) as { data: unknown }).data).toEqual({ skip: false });
    expect((await handlePasswordConfirmation(env(false), "r", user, ORG_UUID, get(), deps({ active: true, required: true, confirmed: true }))).status).toBe(404);
    expect((await handlePasswordConfirmation(env(), "r", user, ORG_UUID, get("POST"), deps({ active: true, required: true, confirmed: true }))).status).toBe(405);
    const down = await handlePasswordConfirmation(env(), "r", user, ORG_UUID, get(), { twoStepConfirmationDisabled: async () => false, session: () => Promise.reject(new Error("x")) });
    expect(down.status).toBe(503);
  });

  it("is routed, and needs an actor", async () => {
    expect(ORG_DEPLOY_PASSWORD_CONFIRMATION_RE.test(`/v1/organizations/${ORG}/deploy/password-confirmation`)).toBe(true);
    expect(ORG_DEPLOY_PASSWORD_CONFIRMATION_RE.test(`/v1/organizations/${ORG}/deploy/password-confirmation/x`)).toBe(false);
    expect((await route(get(), env())).status).toBe(401);
  });
});
