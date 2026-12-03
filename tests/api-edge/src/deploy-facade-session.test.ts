// DP-235: the deploy facade forwards the sign-in session's public id (never its secret), so a terminal opened from
// the session ends within a minute of a logout.
import { actorIpOf, handleDeployRoute, sessionPublicIdOf } from "@api-edge/deploy-facade";
import type { Env } from "@api-edge/env";

const HEX = "0123456789abcdef0123456789abcdef";

function fetcher(handler: (url: string, init: RequestInit) => Response): { fetcher: Fetcher; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return {
    calls,
    fetcher: {
      fetch(input: string | Request | URL, init?: RequestInit): Promise<Response> {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        calls.push({ url, init: init ?? {} });
        return Promise.resolve(handler(url, init ?? {}));
      },
      connect() {
        throw new Error("not implemented");
      },
    } as unknown as Fetcher,
  };
}

const identity = (actorType: string) =>
  fetcher(() => Response.json({ data: { actor: { actorType, actorId: "usr_1", email: "u@test.com" }, user: { id: "usr_1", email: "u@test.com" } } }));

describe("sessionPublicIdOf", () => {
  it("is ses_<hex> of a session bearer, and nothing of its secret", () => {
    expect(sessionPublicIdOf(`Bearer sps_ses_${HEX}.secretpart`)).toBe(`ses_${HEX}`);
    expect(sessionPublicIdOf(`Bearer sps_key_${HEX}`)).toBeNull();
    expect(sessionPublicIdOf(`Bearer sps_ses_${HEX}`)).toBeNull();
    expect(sessionPublicIdOf(null)).toBeNull();
  });
});

describe("handleDeployRoute's x-actor-session", () => {
  const cache = new Map<string, Response>();
  beforeAll(() => {
    (globalThis as unknown as { caches: unknown }).caches = { default: { match: async (k: string) => cache.get(k), put: async (k: string, v: Response) => void cache.set(k, v) } };
  });
  async function forwarded(authorization: string, actorType = "user"): Promise<Headers> {
    const deploy = fetcher(() => Response.json({ data: {} }));
    const env = { IDENTITY_WORKER: identity(actorType).fetcher, DEPLOY_CORE_WORKER: deploy.fetcher } as unknown as Env;
    const path = "/v1/organizations/org_1/deploy/servers";
    const res = await handleDeployRoute(new Request(`https://api.test${path}`, { headers: { authorization } }), env, "req_1", path);
    expect(res.status).toBe(200);
    return new Headers(deploy.calls[0]!.init.headers);
  }
  it("a user's session bearer: its public id goes on", async () => {
    const h = await forwarded(`Bearer sps_ses_${HEX}.s3cr3t`);
    expect(h.get("x-actor-session")).toBe(`ses_${HEX}`);
    expect([...h.values()].join(" ")).not.toContain("s3cr3t");
  });
  it("an API key: none", async () => {
    expect((await forwarded(`Bearer sps_key_${HEX}`, "service_principal")).get("x-actor-session")).toBeNull();
  });
});

describe("handleDeployRoute's x-actor-ip and x-actor-user-agent (DP-254)", () => {
  async function forwarded(headers: Record<string, string>): Promise<Headers> {
    const deploy = fetcher(() => Response.json({ data: {} }));
    const env = { IDENTITY_WORKER: identity("user").fetcher, DEPLOY_CORE_WORKER: deploy.fetcher } as unknown as Env;
    const path = "/v1/organizations/org_1/deploy/servers";
    await handleDeployRoute(new Request(`https://api.test${path}`, { headers: { authorization: `Bearer sps_ses_${HEX}.s`, ...headers } }), env, "req_1", path);
    return new Headers(deploy.calls[0]!.init.headers);
  }
  it("the browser's CF-Connecting-IP and User-Agent (200 characters) go on; a caller's own x-actor-ip does not", async () => {
    const h = await forwarded({ "cf-connecting-ip": "203.0.113.7", "user-agent": `Mozilla/5.0 ${"x".repeat(300)}`, "x-actor-ip": "10.0.0.1" });
    expect(h.get("x-actor-ip")).toBe("203.0.113.7");
    expect(h.get("x-actor-user-agent")).toHaveLength(200);
    const none = await forwarded({ "cf-connecting-ip": "not an ip", "x-actor-ip": "10.0.0.1", "x-actor-user-agent": "spoofed" });
    expect(none.get("x-actor-ip")).toBeNull();
    expect(none.get("x-actor-user-agent")).toBeNull();
  });
  it("actorIpOf(): IPv4 and IPv6 only", () => {
    expect(actorIpOf("2001:db8::1")).toBe("2001:db8::1");
    expect(actorIpOf("256.1.1.1")).toBeNull();
    expect(actorIpOf(null)).toBeNull();
  });
});
