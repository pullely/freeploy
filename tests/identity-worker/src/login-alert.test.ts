/// <reference types="@cloudflare/workers-types" />
// Operator sign-in alert (apps/identity-worker/src/login-alert.ts): one email per
// successful sign-in to the LOGIN_ALERT_EMAIL address(es), sent after the
// response, and never able to slow or fail the sign-in.
import { createFakeRepository } from "./helpers/fake-repository";
import crypto from "node:crypto";

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, "crypto", { value: crypto.webcrypto });
}
if (typeof globalThis.crypto.randomUUID !== "function") {
  (globalThis.crypto as unknown as { randomUUID: () => string }).randomUUID = () => crypto.randomUUID();
}

import type { Env } from "../../../apps/identity-worker/src/env";
import type { EnqueueNotificationRequest } from "@saas/contracts/notifications";
import { sendLoginAlert, loginAlertRecipients, LOGIN_ALERT_TEMPLATE, type LoginAlertDeps } from "../../../apps/identity-worker/src/login-alert";

type Enqueue = NonNullable<LoginAlertDeps["enqueue"]>;
import { runWithBackground } from "../../../apps/identity-worker/src/background";
import { handleOAuthStart } from "../../../apps/identity-worker/src/handlers/oauth-start";
import { handleOAuthCallback } from "../../../apps/identity-worker/src/handlers/oauth-callback";
import type { OAuthProvider } from "../../../apps/identity-worker/src/oauth/providers";

const USER = { id: "usr_abc", email: "ada@example.com", displayName: "Ada" };

function signInRequest(): Request {
  return new Request("http://localhost/v1/auth/password/login", {
    method: "POST",
    headers: { "cf-connecting-ip": "203.0.113.7", "user-agent": "TestBrowser/1.0" },
  });
}

function recorder() {
  const calls: EnqueueNotificationRequest[] = [];
  const enqueue = (async (_env: unknown, _ctx: unknown, req: EnqueueNotificationRequest) => {
    calls.push(req);
    return { ok: true as const, notificationId: `n_${calls.length}` };
  }) as unknown as Enqueue;
  return { calls, enqueue };
}

/** A fake ExecutionContext that collects waitUntil promises. */
function fakeCtx() {
  const pending: Promise<unknown>[] = [];
  return { pending, ctx: { waitUntil: (p: Promise<unknown>) => void pending.push(p) } };
}

describe("loginAlertRecipients", () => {
  it("reads a comma-separated list and drops blanks", () => {
    expect(loginAlertRecipients({ LOGIN_ALERT_EMAIL: " a@x.io , ,b@y.io" })).toEqual(["a@x.io", "b@y.io"]);
    expect(loginAlertRecipients({})).toEqual([]);
    expect(loginAlertRecipients({ LOGIN_ALERT_EMAIL: "not-an-address" })).toEqual([]);
  });
});

describe("sendLoginAlert", () => {
  const base: Env = { ENVIRONMENT: "prod", DEBUG_DELIVERY: "false" };

  it("sends nothing when LOGIN_ALERT_EMAIL is unset", async () => {
    const r = recorder();
    await sendLoginAlert(base, signInRequest(), "req_1", USER, "password", { enqueue: r.enqueue });
    expect(r.calls).toHaveLength(0);
  });

  it("emails each address who signed in, how, when, from where", async () => {
    const r = recorder();
    const env = { ...base, LOGIN_ALERT_EMAIL: "ops@example.com,second@example.com" };
    await sendLoginAlert(env, signInRequest(), "req_2", USER, "passkey", {
      enqueue: r.enqueue,
      now: () => new Date("2026-12-17T12:00:00Z"),
    });
    expect(r.calls.map((c) => c.recipient)).toEqual([
      { channel: "email", address: "ops@example.com" },
      { channel: "email", address: "second@example.com" },
    ]);
    const c = r.calls[0]!;
    expect(c.templateKey).toBe(LOGIN_ALERT_TEMPLATE);
    expect(c.category).toBe("security");
    expect(c.templateData).toEqual({
      email: "ada@example.com",
      userId: "usr_abc",
      displayName: "Ada",
      method: "passkey",
      at: "2026-12-17T12:00:00.000Z",
      ip: "203.0.113.7",
      userAgent: "TestBrowser/1.0",
      environment: "prod",
    });
    // One key per address, so the two sends never collapse into one.
    expect(r.calls[0]!.idempotencyKey).not.toBe(r.calls[1]!.idempotencyKey);
  });

  it("swallows a failing send and keeps going", async () => {
    let n = 0;
    const enqueue = (async () => {
      n++;
      throw new Error("binding down");
    }) as unknown as Enqueue;
    const env = { ...base, LOGIN_ALERT_EMAIL: "a@x.io,b@x.io" };
    await expect(sendLoginAlert(env, signInRequest(), "req_3", USER, "password", { enqueue })).resolves.toBeUndefined();
    expect(n).toBe(2);
  });

  it("hands the send to waitUntil so the response does not wait", async () => {
    const r = recorder();
    const { pending, ctx } = fakeCtx();
    const env = { ...base, LOGIN_ALERT_EMAIL: "ops@example.com" };
    runWithBackground(ctx, () => void sendLoginAlert(env, signInRequest(), "req_4", USER, "password", { enqueue: r.enqueue }));
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(r.calls).toHaveLength(1);
  });
});

describe("sign-in paths send the alert", () => {
  const ENV: Env = {
    ENVIRONMENT: "local",
    DEBUG_DELIVERY: "true",
    GITHUB_OAUTH_CLIENT_ID: "client-abc",
    GITHUB_OAUTH_CLIENT_SECRET: "secret-xyz",
    OAUTH_STATE_SECRET: "state-secret-0123456789abcdef",
    OAUTH_REDIRECT_BASE_URL: "http://localhost:8787",
    OAUTH_ALLOWED_CONSOLE_ORIGINS: "http://localhost:3000",
  };
  const RETURN_TO = "http://localhost:3000/auth/callback";
  const provider: OAuthProvider = {
    id: "github",
    displayName: "GitHub",
    buildAuthorizeUrl: () => "",
    exchangeCode: async () => "access-token",
    fetchIdentity: async () => ({ subject: "555", email: "u@example.com", emailVerified: true, displayName: "U" }),
  };

  async function oauthSignIn(env: Env) {
    const start = await handleOAuthStart(
      new Request(`http://localhost:8787/v1/auth/oauth/github/start?return_to=${encodeURIComponent(RETURN_TO)}`),
      env,
      "req_start",
    );
    const nonce = /sp_oauth_state=([0-9a-f]+)/.exec(start.headers.get("set-cookie")!)![1]!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const cb = new Request(`http://localhost:8787/v1/auth/oauth/github/callback?code=abc&state=${state}`, {
      headers: { cookie: `sp_oauth_state=${nonce}`, "user-agent": "TestBrowser/1.0" },
    });
    const { pending, ctx } = fakeCtx();
    const res = await runWithBackground(ctx, () => handleOAuthCallback(cb, env, "req_cb", { repo: createFakeRepository(), provider }));
    await Promise.all(pending);
    return res;
  }

  function fakeNotifications(fail = false) {
    const bodies: EnqueueNotificationRequest[] = [];
    const binding = {
      fetch: async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        if (fail) throw new Error("notifications down");
        return new Response(JSON.stringify({ data: { notificationId: "n_1", status: "queued" } }), { status: 202 });
      },
    } as unknown as Fetcher;
    return { bodies, binding };
  }

  it("emails the operator after an OAuth sign-in", async () => {
    const n = fakeNotifications();
    const res = await oauthSignIn({ ...ENV, NOTIFICATIONS_WORKER: n.binding, LOGIN_ALERT_EMAIL: "ops@example.com" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("token=");
    expect(n.bodies).toHaveLength(1);
    expect(n.bodies[0]!.templateKey).toBe("auth.login_alert");
    expect(n.bodies[0]!.recipient).toEqual({ channel: "email", address: "ops@example.com" });
    expect(n.bodies[0]!.templateData).toMatchObject({ email: "u@example.com", method: "oauth:github", userAgent: "TestBrowser/1.0" });
  });

  it("still signs the user in when the alert cannot be sent", async () => {
    const n = fakeNotifications(true);
    const res = await oauthSignIn({ ...ENV, NOTIFICATIONS_WORKER: n.binding, LOGIN_ALERT_EMAIL: "ops@example.com" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("token=");
  });

  it("sends nothing when no address is configured", async () => {
    const n = fakeNotifications();
    await oauthSignIn({ ...ENV, NOTIFICATIONS_WORKER: n.binding });
    expect(n.bodies).toHaveLength(0);
  });
});
