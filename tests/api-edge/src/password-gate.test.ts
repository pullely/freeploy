// DP-321: Delete team and the subscription's cancellation wait for a password confirmation, checked by api-edge before
// it forwards them (membership-worker and billing-worker cannot ask identity without growing their binding loop):
// deploy-core-worker's shouldSkipPasswordConfirmation() for the actor's session, a 423 without it.
import { handleOrgRoute } from "@api-edge/org-facade";
import { handleBillingRoute } from "@api-edge/billing-facade";
import { passwordConfirmedOrg, PASSWORD_CONFIRMED_EDGE_ROUTES } from "@api-edge/password-gate";
import type { Env } from "@api-edge/env";

interface Call {
  url: string;
  headers: Headers;
}

const SESSION = "0123456789abcdef0123456789abcdef";
const BEARER = `Bearer sps_ses_${SESSION}.secret`;

function fetcher(answer: (url: string) => Response | Promise<Response>): { fetcher: Fetcher; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetcher: {
      fetch(input: string | Request | URL, init?: RequestInit): Promise<Response> {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        calls.push({ url, headers: new Headers(init?.headers) });
        return Promise.resolve(answer(url));
      },
      connect() {
        throw new Error("not implemented");
      },
    } as unknown as Fetcher,
  };
}

const identity = () =>
  fetcher(() =>
    Response.json({
      data: { actor: { actorType: "user", actorId: "usr_abc", email: "user@test.com" }, session: { id: `ses_${SESSION}` }, user: { id: "usr_abc", email: "user@test.com" } },
      meta: { requestId: "req_inner", cursor: null },
    }),
  );

const downstream = () => fetcher(() => Response.json({ data: { ok: true }, meta: { requestId: "req_test", cursor: null } }));

/** deploy-core's GET …/deploy/password-confirmation: `skip`, or a status. */
const deployCore = (skip: boolean | number) => fetcher(() => (typeof skip === "number" ? Response.json({ error: { code: "x", message: "x" } }, { status: skip }) : Response.json({ data: { skip } })));

const TEAM = "/v1/organizations/org_abc/team";
const CANCEL = "/v1/organizations/org_abc/billing/subscription/cancel";

async function deleteTeam(env: Partial<Env>) {
  const res = await handleOrgRoute(new Request(`https://api.example.com${TEAM}`, { method: "DELETE", headers: { authorization: BEARER } }), { ENVIRONMENT: "test", ...env } as Env, "req_test", TEAM);
  return { status: res.status, cache: res.headers.get("cache-control"), body: (await res.json()) as { error?: { code: string; message: string } } };
}

async function cancel(env: Partial<Env>) {
  const res = await handleBillingRoute(
    new Request(`https://api.example.com${CANCEL}`, { method: "POST", headers: { authorization: BEARER, "content-type": "application/json" }, body: "{}" }),
    { ENVIRONMENT: "test", ...env } as Env,
    "req_test",
    CANCEL,
  );
  return { status: res.status, cache: res.headers.get("cache-control"), body: (await res.json()) as { error?: { code: string; message: string } } };
}

describe("DP-321: the password check of Delete team and of the subscription's cancellation", () => {
  it("covers DELETE …/team and POST …/billing/subscription/cancel only", () => {
    expect(PASSWORD_CONFIRMED_EDGE_ROUTES.map((r) => r.coolify)).toEqual(["NavbarDeleteTeam::delete", "Subscription\\Actions::cancelAtPeriodEnd"]);
    expect(passwordConfirmedOrg("DELETE", TEAM)).toBe("org_abc");
    expect(passwordConfirmedOrg("POST", CANCEL)).toBe("org_abc");
    expect(passwordConfirmedOrg("GET", TEAM)).toBeNull();
    expect(passwordConfirmedOrg("PATCH", TEAM)).toBeNull();
    expect(passwordConfirmedOrg("DELETE", "/v1/organizations/org_abc/team/members/mem_1")).toBeNull();
    expect(passwordConfirmedOrg("POST", "/v1/organizations/org_abc/billing/subscription/change")).toBeNull();
  });

  it.each([
    ["Delete team", deleteTeam, "MEMBERSHIP_WORKER"],
    ["the cancellation", cancel, "BILLING_WORKER"],
  ] as const)("%s: answered 423 without a confirmed password, nothing forwarded", async (_what, send, worker) => {
    const id = identity();
    const core = deployCore(false);
    const target = downstream();
    const r = await send({ IDENTITY_WORKER: id.fetcher, DEPLOY_CORE_WORKER: core.fetcher, [worker]: target.fetcher });
    expect([r.status, r.body.error?.code, r.body.error?.message, r.cache]).toEqual([423, "password_confirmation_required", "Password confirmation required.", "no-store"]);
    expect(target.calls).toHaveLength(0);
    // deploy-core is asked about this org, for the actor and its sign-in session (its public id, never the secret).
    expect(core.calls).toHaveLength(1);
    expect(core.calls[0]!.url).toBe("https://deploy-core.internal/v1/organizations/org_abc/deploy/password-confirmation");
    expect(core.calls[0]!.headers.get("x-actor-subject-id")).toBe("usr_abc");
    expect(core.calls[0]!.headers.get("x-actor-session")).toBe(`ses_${SESSION}`);
    expect(core.calls[0]!.headers.get("authorization")).toBeNull();
  });

  it.each([
    ["Delete team", deleteTeam, "MEMBERSHIP_WORKER"],
    ["the cancellation", cancel, "BILLING_WORKER"],
  ] as const)("%s: forwarded once the session confirmed the password (or the step is skipped)", async (_what, send, worker) => {
    const target = downstream();
    const r = await send({ IDENTITY_WORKER: identity().fetcher, DEPLOY_CORE_WORKER: deployCore(true).fetcher, [worker]: target.fetcher });
    expect(r.status).toBe(200);
    expect(target.calls).toHaveLength(1);
  });

  it.each([
    ["Delete team", deleteTeam, "MEMBERSHIP_WORKER"],
    ["the cancellation", cancel, "BILLING_WORKER"],
  ] as const)("%s: never forwarded when the check cannot be asked; a non-member gets deploy-core's refusal", async (_what, send, worker) => {
    for (const [core, status] of [[undefined, 503], [deployCore(503).fetcher, 503], [deployCore(404).fetcher, 404]] as const) {
      const target = downstream();
      const r = await send({ IDENTITY_WORKER: identity().fetcher, ...(core ? { DEPLOY_CORE_WORKER: core } : {}), [worker]: target.fetcher });
      expect(r.status).toBe(status);
      expect(target.calls).toHaveLength(0);
    }
  });

  it("leaves the other team and billing routes alone", async () => {
    const core = deployCore(false);
    const target = downstream();
    const path = "/v1/organizations/org_abc/team";
    const res = await handleOrgRoute(new Request(`https://api.example.com${path}`, { method: "GET", headers: { authorization: BEARER } }), { ENVIRONMENT: "test", IDENTITY_WORKER: identity().fetcher, DEPLOY_CORE_WORKER: core.fetcher, MEMBERSHIP_WORKER: target.fetcher } as Env, "req_test", path);
    expect(res.status).toBe(200);
    expect(core.calls).toHaveLength(0);
  });
});
