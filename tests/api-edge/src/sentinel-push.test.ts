// DP-178: POST /api/v1/sentinel/push at the edge — outside auth:sanctum (identity-worker is never asked: the bearer is a
// Sentinel token), throttled by the client's IP, forwarded to deploy-core-worker's /v1/internal/sentinel/push with the
// headers SentinelController reads and the body as it came; its answer passes through.
import { handleApiV1 } from "@api-edge/api-v1/index";
import { memoryLimiterStore } from "@api-edge/api-v1/limiters";
import type { Env } from "@api-edge/env";

function fetcher(handler: (req: Request) => Response | Promise<Response>): Fetcher {
  return { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) } as unknown as Fetcher;
}

function world(rateLimit?: number) {
  const forwarded: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const identityAsked: string[] = [];
  const env = {
    ENVIRONMENT: "test",
    IDENTITY_WORKER: fetcher((req) => (identityAsked.push(req.url), Response.json({ data: { status: "unauthenticated" } }))),
    DEPLOY_CORE_WORKER: fetcher(async (req) => {
      forwarded.push({ url: req.url, headers: Object.fromEntries(req.headers), body: await req.text() });
      return new Response('{"message":"Invalid token"}', { status: 401, headers: { "content-type": "application/json", "retry-after": "3600" } });
    }),
    ...(rateLimit !== undefined && { API_RATE_LIMIT: String(rateLimit) }),
  } as Env;
  const limiter = memoryLimiterStore();
  const send = (method: string, headers: Record<string, string> = {}, body?: string) =>
    handleApiV1(new Request("https://api.freeploy.io/api/v1/sentinel/push", { method, headers: { "cf-connecting-ip": "203.0.113.9", ...headers }, ...(body !== undefined && { body }) }), env, "req_1", { limiter, now: () => 1767225600 });
  return { forwarded, identityAsked, send };
}

describe("POST /api/v1/sentinel/push", () => {
  it("forwards the token, Sentinel's version and the body; the worker's answer and Retry-After pass through", async () => {
    const w = world();
    const body = JSON.stringify({ containers: [] });
    const res = await w.send("POST", { authorization: "Bearer abc+/=", "content-type": "application/json", "x-sentinel-version": "1.1.5", "x-other": "dropped" }, body);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('{"message":"Invalid token"}');
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(res.headers.get("x-ratelimit-limit")).toBe("200");
    expect(w.forwarded).toHaveLength(1);
    expect(w.forwarded[0]!.url).toBe("https://deploy-core.internal/v1/internal/sentinel/push");
    expect(w.forwarded[0]!.headers).toMatchObject({ authorization: "Bearer abc+/=", "content-type": "application/json", "x-sentinel-version": "1.1.5", "x-internal-caller": "api-edge" });
    expect(w.forwarded[0]!.headers["x-other"]).toBeUndefined();
    expect(w.forwarded[0]!.body).toBe(body);
    expect(w.identityAsked).toEqual([]);
  });

  it("another method is Coolify's fallback (404), forwarded nowhere", async () => {
    const w = world();
    const res = await w.send("GET");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: "Not found.", docs: "https://coolify.io/docs" });
    expect(w.forwarded).toEqual([]);
  });

  it("throttle:api counts the pushes by IP", async () => {
    const w = world(1);
    expect((await w.send("POST", { authorization: "Bearer a" }, "{}")).status).toBe(401);
    expect((await w.send("POST", { authorization: "Bearer b" }, "{}")).status).toBe(429);
    expect(w.forwarded).toHaveLength(1);
  });
});
