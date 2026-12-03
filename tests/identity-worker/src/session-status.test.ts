/// <reference types="@cloudflare/workers-types" />
// DP-235: whether a sign-in session is still live, for the terminal's 60-second check (Coolify's `auth` middleware on
// terminal.session.check: a logout ends a running terminal).
import type { Env } from "../../../apps/identity-worker/src/env";
import {
  PASSWORD_CONFIRMATION_RE,
  SESSION_STATUS_RE,
  handlePasswordConfirmationStatus,
  handleSessionStatus,
  type PasswordConfirmationLookup,
  type SessionActive,
} from "../../../apps/identity-worker/src/handlers/session-status";
import { PASSWORD_TIMEOUT_SECONDS } from "../../../apps/identity-worker/src/handlers/two-factor";
import { route } from "../../../apps/identity-worker/src/router";

const HEX = "0123456789abcdef0123456789abcdef";
const env = { PLATFORM_DB: { connectionString: "postgres://unused" } } as unknown as Env;

describe("GET /v1/internal/sessions/{ses_<hex>}", () => {
  it("answers whether the session is live, by its uuid", async () => {
    const asked: string[] = [];
    const active: SessionActive = async (_e, uuid) => (asked.push(uuid), uuid.startsWith("01234567"));
    const res = await handleSessionStatus(new Request("https://i/x"), env, "req", `ses_${HEX}`, active);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { active: boolean } }).data).toEqual({ active: true });
    expect(asked).toEqual(["01234567-89ab-cdef-0123-456789abcdef"]);
    const revoked = await handleSessionStatus(new Request("https://i/x"), env, "req", `ses_${HEX}`, async () => false);
    expect(((await revoked.json()) as { data: { active: boolean } }).data).toEqual({ active: false });
  });
  it("an unanswerable lookup is a 503, not an inactive session; only GET", async () => {
    const res = await handleSessionStatus(new Request("https://i/x"), env, "req", `ses_${HEX}`, async () => {
      throw new Error("db down");
    });
    expect(res.status).toBe(503);
    expect((await handleSessionStatus(new Request("https://i/x", { method: "POST" }), env, "req", `ses_${HEX}`, async () => true)).status).toBe(405);
    expect((await handleSessionStatus(new Request("https://i/x"), {} as Env, "req", `ses_${HEX}`)).status).toBe(503);
  });
  it("the route takes only a session's public id", async () => {
    expect(SESSION_STATUS_RE.test(`/v1/internal/sessions/ses_${HEX}`)).toBe(true);
    expect(SESSION_STATUS_RE.test(`/v1/internal/sessions/usr_${HEX}`)).toBe(false);
    expect(SESSION_STATUS_RE.test(`/v1/internal/sessions/ses_${HEX}/x`)).toBe(false);
    const res = await route(new Request(`https://i/v1/internal/sessions/ses_${HEX}`), {} as Env);
    expect(res.status).toBe(503);
  });
});

describe("GET /v1/internal/sessions/{ses_<hex>}/password-confirmation (DP-243)", () => {
  const get = (method = "GET") => new Request(`https://i/v1/internal/sessions/ses_${HEX}/password-confirmation`, { method });
  const data = async (res: Response) => ((await res.json()) as { data: unknown }).data;

  it("answers the session's facts by its uuid, and never anything of the password", async () => {
    const asked: string[] = [];
    const lookup: PasswordConfirmationLookup = async (_e, uuid) => (asked.push(uuid), { active: true, required: true, confirmed: true });
    const res = await handlePasswordConfirmationStatus(get(), env, "req", `ses_${HEX}`, lookup);
    expect(res.status).toBe(200);
    const body = await data(res);
    expect(body).toEqual({ active: true, required: true, confirmed: true });
    expect(Object.keys(body as object).sort()).toEqual(["active", "confirmed", "required"]);
    expect(asked).toEqual(["01234567-89ab-cdef-0123-456789abcdef"]);
    const noPassword = await handlePasswordConfirmationStatus(get(), env, "req", `ses_${HEX}`, async () => ({ active: true, required: false, confirmed: false }));
    expect(await data(noPassword)).toEqual({ active: true, required: false, confirmed: false });
  });

  it("a session that is revoked, expired or missing is not confirmed", async () => {
    const none = { active: false, required: true, confirmed: false };
    expect(await data(await handlePasswordConfirmationStatus(get(), env, "req", `ses_${HEX}`, async () => null))).toEqual(none);
    const revoked = await handlePasswordConfirmationStatus(get(), env, "req", `ses_${HEX}`, async () => ({ active: false, required: false, confirmed: true }));
    expect(await data(revoked)).toEqual(none);
  });

  it("an unanswerable lookup is a 503; only GET; routed for a session's public id only", async () => {
    expect((await handlePasswordConfirmationStatus(get(), env, "req", `ses_${HEX}`, () => Promise.reject(new Error("db down")))).status).toBe(503);
    expect((await handlePasswordConfirmationStatus(get("POST"), env, "req", `ses_${HEX}`, async () => null)).status).toBe(405);
    expect((await handlePasswordConfirmationStatus(get(), {} as Env, "req", `ses_${HEX}`)).status).toBe(503);
    expect(PASSWORD_CONFIRMATION_RE.test(`/v1/internal/sessions/ses_${HEX}/password-confirmation`)).toBe(true);
    expect(PASSWORD_CONFIRMATION_RE.test(`/v1/internal/sessions/usr_${HEX}/password-confirmation`)).toBe(false);
    expect((await route(get(), {} as Env)).status).toBe(503);
  });

  it("the window is Fortify's password_timeout: 3 hours", () => {
    expect(PASSWORD_TIMEOUT_SECONDS).toBe(10800);
  });
});
