// DP-271: the Freeploy GitHub App's failed relays, retried from deploy-core-worker's cron — claimed from
// integrations-worker over the INTEGRATIONS_WORKER binding (integrations-worker binds nothing of deploy-core-worker),
// run through the same handler api-edge's relay reaches, each outcome reported back — and the platform operator's
// list of the relays whose attempts are spent.
import { relayRequest, retryPlatformRelays, type ClaimedRelay } from "@deploy-core-worker/sources/platform-relays";
import { handlePlatformRelays, isPlatformRelaysPage } from "@deploy-core-worker/handlers/platform-relays";
import type { Env } from "@deploy-core-worker/env";

const ORG = "11111111-1111-4111-8111-111111111111";
const CONN = "33333333-3333-4333-8333-333333333333";
const D1 = "55555555-5555-4555-8555-555555555551";
const D2 = "55555555-5555-4555-8555-555555555552";
const D3 = "55555555-5555-4555-8555-555555555553";

const relay = (id: string, deliveryKey: string): ClaimedRelay => ({ id, deliveryKey, eventType: "push", orgId: ORG, connectionId: CONN, installationId: 9912345, attempts: 1, payload: { ref: "refs/heads/main", installation: { id: 9912345 } } });

function fakeIntegrations(opts: { claim?: ClaimedRelay[]; failed?: unknown[]; claimStatus?: number } = {}) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const worker = {
    async fetch(input: string, init?: RequestInit): Promise<Response> {
      const url = new URL(input);
      const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : null;
      calls.push({ method: init?.method ?? "GET", path: url.pathname + url.search, body });
      if (url.pathname === "/v1/internal/github/relays/claim") return Response.json({ data: { relays: opts.claim ?? [] } }, { status: opts.claimStatus ?? 200 });
      if (url.pathname.endsWith("/outcome")) return Response.json({ data: { relay: {} } });
      if (url.pathname === "/v1/internal/github/relays") return Response.json({ data: { relays: opts.failed ?? [] } });
      if (url.pathname.endsWith("/retry")) return url.pathname.includes(D1) ? Response.json({ data: { relay: {} } }) : Response.json({ error: { code: "not_found" } }, { status: 404 });
      return new Response("no", { status: 404 });
    },
  };
  return { worker, calls };
}

describe("the cron retries the due relays", () => {
  it("claims them, runs each through the relay's handler, and reports each outcome", async () => {
    const integrations = fakeIntegrations({ claim: [relay(D1, "gh-1"), relay(D2, "gh-2"), relay(D3, "gh-3")] });
    const seen: Request[] = [];
    const summary = await retryPlatformRelays({
      fetcher: integrations.worker,
      handle: async (request) => {
        seen.push(request);
        const delivery = request.headers.get("x-github-delivery");
        if (delivery === "gh-2") return new Response("boom", { status: 502 });
        if (delivery === "gh-3") throw new Error("handler threw");
        return new Response("Deployment queued.", { status: 200 });
      },
    });
    expect(summary).toEqual({ claimed: 3, relayed: 1, failed: 2 });
    expect(integrations.calls[0]).toEqual({ method: "POST", path: "/v1/internal/github/relays/claim", body: { limit: 5 } });
    expect(integrations.calls.slice(1)).toEqual([
      { method: "POST", path: `/v1/internal/github/relays/${D1}/outcome`, body: { ok: true, status: 200 } },
      { method: "POST", path: `/v1/internal/github/relays/${D2}/outcome`, body: { ok: false, status: 502, error: "http_502" } },
      { method: "POST", path: `/v1/internal/github/relays/${D3}/outcome`, body: { ok: false, status: 0, error: "handler_error" } },
    ]);
    // The request is api-edge's relay: the route, the event and the delivery id (the handler's claim), no signature.
    const first = seen[0]!;
    expect(new URL(first.url).pathname).toBe("/v1/internal/webhooks/platform/github");
    expect(first.headers.get("x-freeploy-relay-org")).toBe(ORG);
    expect(first.headers.get("x-freeploy-relay-connection")).toBe(CONN);
    expect(first.headers.get("x-freeploy-relay-installation")).toBe("9912345");
    expect(first.headers.get("x-github-event")).toBe("push");
    expect(first.headers.get("x-github-delivery")).toBe("gh-1");
    expect(first.headers.get("x-hub-signature-256")).toBeNull();
    expect(await first.json()).toEqual({ ref: "refs/heads/main", installation: { id: 9912345 } });
  });

  it("does nothing without the binding, or when integrations-worker cannot be reached", async () => {
    expect(await retryPlatformRelays({ fetcher: null, handle: async () => new Response("") })).toBeNull();
    const down = fakeIntegrations({ claimStatus: 503 });
    expect(await retryPlatformRelays({ fetcher: down.worker, handle: async () => new Response("") })).toEqual({ claimed: 0, relayed: 0, failed: 0 });
  });

  it("builds the relay's request from the row", () => {
    const r = relayRequest(relay(D1, "gh-9"));
    expect(r.method).toBe("POST");
    expect(r.headers.get("content-type")).toBe("application/json");
  });
});

describe("the platform operator's failed relays", () => {
  const env = { ENVIRONMENT: "test" } as unknown as Env;
  const allow = async () => null;
  const deny = async () => new Response("not found", { status: 404 });

  it("lists them behind platform.admin.read, and re-queues one behind platform.settings.update", async () => {
    const failed = [{ id: D1, publicId: "igd_x", deliveryKey: "gh-1", eventType: "push", status: "failed", attempts: 6, lastStatus: 502, lastError: "http_502" }];
    const integrations = fakeIntegrations({ failed });
    const asked: string[] = [];
    const gate = async (action: string) => (asked.push(action), null);
    const list = await handlePlatformRelays(env, "r1", "admin/github-relays", new Request("https://x/v1/platform/admin/github-relays"), gate, integrations.worker);
    expect(list.status).toBe(200);
    expect(((await list.json()) as { data: { relays: unknown[] } }).data.relays).toEqual(failed);
    expect(integrations.calls[0]!.path).toBe("/v1/internal/github/relays?status=failed&limit=50");
    const retry = await handlePlatformRelays(env, "r1", `admin/github-relays/${D1}/retry`, new Request("https://x", { method: "POST" }), gate, integrations.worker);
    expect(retry.status).toBe(200);
    expect(asked).toEqual(["platform.admin.read", "platform.settings.update"]);
    const missing = await handlePlatformRelays(env, "r1", `admin/github-relays/${D2}/retry`, new Request("https://x", { method: "POST" }), allow, integrations.worker);
    expect(missing.status).toBe(404);
  });

  it("answers a denial's 404 to anyone else, and only its methods", async () => {
    const integrations = fakeIntegrations();
    expect((await handlePlatformRelays(env, "r1", "admin/github-relays", new Request("https://x"), deny, integrations.worker)).status).toBe(404);
    expect((await handlePlatformRelays(env, "r1", `admin/github-relays/${D1}/retry`, new Request("https://x", { method: "POST" }), deny, integrations.worker)).status).toBe(404);
    expect(integrations.calls).toEqual([]);
    expect((await handlePlatformRelays(env, "r1", "admin/github-relays", new Request("https://x", { method: "POST" }), allow, integrations.worker)).status).toBe(405);
    expect(isPlatformRelaysPage("admin/github-relays")).toBe(true);
    expect(isPlatformRelaysPage(`admin/github-relays/${D1}/retry`)).toBe(true);
    expect(isPlatformRelaysPage("admin/github-relays/x/retry")).toBe(false);
  });
});
