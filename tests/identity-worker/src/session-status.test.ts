/// <reference types="@cloudflare/workers-types" />
// DP-235: whether a sign-in session is still live, for the terminal's 60-second check (Coolify's `auth` middleware on
// terminal.session.check: a logout ends a running terminal).
import type { Env } from "../../../apps/identity-worker/src/env";
import { SESSION_STATUS_RE, handleSessionStatus, type SessionActive } from "../../../apps/identity-worker/src/handlers/session-status";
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
