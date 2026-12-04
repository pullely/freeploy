// DP-271: the Freeploy GitHub App's relays to deploy-core-worker, durable. The ingress marks a routed first receipt a
// pending relay (leased to api-edge's first attempt) and names its row to api-edge; the outcome of each attempt comes
// back over the internal endpoints, which deploy-core-worker's cron also uses to claim the due ones; failed relays are
// listed and queued again. Fake SQL; the SQL itself is checked against Postgres in tests/db.
import { handleGithubWebhookIngest, RELAY_HEADERS } from "@integrations-worker/handlers/ingest";
import {
  handleInternalClaimRelays,
  handleInternalListRelays,
  handleInternalRelayOutcome,
  handleInternalRetryRelay,
  RELAY_MAX_ATTEMPTS,
} from "@integrations-worker/handlers/relays";
import { toPublicInboundDelivery } from "@integrations-worker/mappers";
import { route } from "@integrations-worker/router";
import type { Env } from "@integrations-worker/env";
import type { SqlExecutor, SqlExecutorResult, SqlRow } from "@saas/db/hyperdrive";

const ORG_UUID = "11111111-1111-4111-8111-111111111111";
const CONNECTION_UUID = "33333333-3333-4333-8333-333333333333";
const DELIVERY_UUID = "55555555-5555-4555-8555-555555555555";
const INSTALLATION_ID = 9912345;
const WEBHOOK_SECRET = "whsec-test";
const NOW = new Date("2026-06-11T10:00:00Z");

type QueryRecord = { text: string; params: unknown[] };
function fakeExecutor(respond: (text: string, params: unknown[]) => Record<string, unknown>[] | null): { executor: SqlExecutor; queries: QueryRecord[] } {
  const queries: QueryRecord[] = [];
  const executor: SqlExecutor = {
    async execute<T extends SqlRow = SqlRow>(text: string, params?: unknown[]): Promise<SqlExecutorResult<T>> {
      queries.push({ text, params: params ?? [] });
      const rows = (respond(text, params ?? []) ?? []) as unknown as T[];
      return { rows, rowCount: rows.length };
    },
  };
  return { executor, queries };
}

const env = (): Env =>
  ({ ENVIRONMENT: "test", PLATFORM_DB: { connectionString: "postgres://fake" }, GITHUB_APP_ID: "4242", GITHUB_APP_SLUG: "freeploy-test", GITHUB_APP_PRIVATE_KEY: "x", GITHUB_APP_WEBHOOK_SECRET: WEBHOOK_SECRET }) as unknown as Env;

function deliveryRow(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: DELIVERY_UUID,
    org_id: ORG_UUID,
    connection_id: CONNECTION_UUID,
    provider: "github",
    delivery_key: "gh-delivery-1",
    event_type: "push",
    action: null,
    payload: { ref: "refs/heads/main", installation: { id: INSTALLATION_ID } },
    signature_ok: true,
    status: "received",
    attempts: 0,
    next_attempt_at: null,
    failure_reason: null,
    emitted_event_id: null,
    received_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    relay_status: "pending",
    relay_org_id: ORG_UUID,
    relay_connection_id: CONNECTION_UUID,
    relay_installation_id: String(INSTALLATION_ID),
    relay_attempts: 0,
    relay_next_attempt_at: NOW.toISOString(),
    relay_last_status: null,
    relay_last_error: null,
    relayed_at: null,
    ...overrides,
  };
}

async function signBody(body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `sha256=${[...sig].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const post = (path: string, body: unknown) => new Request(`https://integrations.internal${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("the ingress makes a routed delivery a durable relay", () => {
  const PUSH = JSON.stringify({ ref: "refs/heads/main", installation: { id: INSTALLATION_ID } });

  function ingestDb(opts: { created?: boolean } = {}) {
    return fakeExecutor((text) => {
      if (text.includes("INSERT INTO integrations.inbound_deliveries")) return opts.created === false ? [] : [deliveryRow({ relay_status: null, org_id: null, connection_id: null })];
      if (text.includes("WHERE provider = $1 AND delivery_key = $2")) return [deliveryRow()];
      if (text.includes("FROM integrations.github_installations WHERE installation_id = $1"))
        return [{ id: "i1", connection_id: CONNECTION_UUID, installation_id: String(INSTALLATION_ID), account_login: "acme", account_type: "Organization", suspended_at: null, created_at: NOW.toISOString(), updated_at: NOW.toISOString() }];
      if (text.includes("FROM integrations.connections WHERE id = $1"))
        return [{ id: CONNECTION_UUID, org_id: ORG_UUID, provider: "github", status: "active", created_at: NOW.toISOString(), updated_at: NOW.toISOString() }];
      if (text.includes("SET relay_status = 'pending'")) return [deliveryRow()];
      return [];
    });
  }

  it("marks the first receipt a pending relay leased to api-edge's attempt, attributed to the org, and names the row", async () => {
    const { executor, queries } = ingestDb();
    const req = new Request("https://integrations.internal/ingress/github/webhook", { method: "POST", headers: { "x-github-delivery": "gh-delivery-1", "x-github-event": "push", "x-hub-signature-256": await signBody(PUSH) }, body: PUSH });
    const res = await handleGithubWebhookIngest(req, env(), "req_1", { executor, now: () => NOW });
    expect(res.status).toBe(202);
    expect(res.headers.get(RELAY_HEADERS.delivery)).toBe(DELIVERY_UUID);
    const mark = queries.find((q) => q.text.includes("SET relay_status = 'pending'"))!;
    expect(mark.text).toContain("WHERE id = $1 AND relay_status IS NULL");
    expect(mark.text).toContain("org_id = COALESCE(org_id, $2)");
    expect(mark.params).toEqual([DELIVERY_UUID, ORG_UUID, CONNECTION_UUID, INSTALLATION_ID, new Date(NOW.getTime() + 2 * 60_000).toISOString()]);
  });

  it("a redelivery is not relayed again and makes no relay", async () => {
    const { executor, queries } = ingestDb({ created: false });
    const req = new Request("https://integrations.internal/ingress/github/webhook", { method: "POST", headers: { "x-github-delivery": "gh-delivery-1", "x-github-event": "push", "x-hub-signature-256": await signBody(PUSH) }, body: PUSH });
    const res = await handleGithubWebhookIngest(req, env(), "req_1", { executor, now: () => NOW });
    expect(res.status).toBe(200);
    expect(res.headers.get(RELAY_HEADERS.delivery)).toBeNull();
    expect(queries.some((q) => q.text.includes("relay_status"))).toBe(false);
  });
});

describe("an attempt's outcome", () => {
  it("a success marks the relay relayed", async () => {
    const { executor, queries } = fakeExecutor(() => [deliveryRow({ relay_status: "relayed", relay_attempts: 1, relay_last_status: 200, relayed_at: NOW.toISOString(), relay_next_attempt_at: null })]);
    const res = await handleInternalRelayOutcome(post(`/v1/internal/github/relays/${DELIVERY_UUID}/outcome`, { ok: true, status: 200 }), env(), "r1", DELIVERY_UUID, { executor });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { relay: { status: string } } }).data.relay.status).toBe("relayed");
    expect(queries[0]!.text).toContain("SET relay_status = 'relayed'");
    expect(queries[0]!.params).toEqual([DELIVERY_UUID, 200]);
  });

  it("a failure is due again with backoff, up to the attempts' budget; only a safe code is kept", async () => {
    const { executor, queries } = fakeExecutor(() => [deliveryRow({ relay_attempts: 1, relay_last_status: 502, relay_last_error: "http_502" })]);
    await handleInternalRelayOutcome(post(`/v1/internal/github/relays/${DELIVERY_UUID}/outcome`, { ok: false, status: 502, error: "http_502" }), env(), "r1", DELIVERY_UUID, { executor });
    expect(queries[0]!.text).toContain("CASE WHEN relay_attempts + 1 >= $4 THEN 'failed' ELSE 'pending' END");
    expect(queries[0]!.text).toContain("make_interval(mins => LEAST(power(2, relay_attempts)::int, 30))");
    expect(queries[0]!.params).toEqual([DELIVERY_UUID, 502, "http_502", RELAY_MAX_ATTEMPTS]);
    // Anything but a short code (a body, a stack) is replaced by the status.
    await handleInternalRelayOutcome(post(`/v1/internal/github/relays/${DELIVERY_UUID}/outcome`, { ok: false, status: 500, error: "Error: secret token ghs_xxx in body" }), env(), "r1", DELIVERY_UUID, { executor });
    expect(queries[1]!.params[2]).toBe("http_500");
    await handleInternalRelayOutcome(post(`/v1/internal/github/relays/${DELIVERY_UUID}/outcome`, { ok: false, status: 0 }), env(), "r1", DELIVERY_UUID, { executor });
    expect(queries[2]!.params[2]).toBe("relay_error");
  });

  it("the attempt that spends the budget fails the relay and says so in the log (ids only)", async () => {
    const warned: string[] = [];
    const original = console.warn;
    console.warn = (line: unknown) => void warned.push(String(line));
    const { executor } = fakeExecutor(() => [deliveryRow({ relay_status: "failed", relay_attempts: RELAY_MAX_ATTEMPTS, relay_last_status: 0, relay_last_error: "binding_error", relay_next_attempt_at: null })]);
    const res = await handleInternalRelayOutcome(post(`/v1/internal/github/relays/${DELIVERY_UUID}/outcome`, { ok: false, status: 0, error: "binding_error" }), env(), "r1", DELIVERY_UUID, { executor });
    expect(((await res.json()) as { data: { relay: { status: string } } }).data.relay.status).toBe("failed");
    console.warn = original;
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/failed after 6 attempts: igd_[0-9a-f]{32} push/);
    expect(warned[0]).not.toContain("refs/heads");
  });

  it("an outcome for no pending relay is a 404, and the body must say ok", async () => {
    const { executor } = fakeExecutor(() => []);
    expect((await handleInternalRelayOutcome(post("/x", { ok: false, status: 500 }), env(), "r1", DELIVERY_UUID, { executor })).status).toBe(404);
    expect((await handleInternalRelayOutcome(post("/x", { status: 500 }), env(), "r1", DELIVERY_UUID, { executor })).status).toBe(422);
  });
});

describe("deploy-core-worker's sweep and the operator", () => {
  it("claims the due relays with their payloads, leased, at most ten", async () => {
    const { executor, queries } = fakeExecutor(() => [deliveryRow({ relay_attempts: 2 })]);
    const res = await handleInternalClaimRelays(post("/v1/internal/github/relays/claim", { limit: 50 }), env(), "r1", { executor, now: () => NOW });
    const body = (await res.json()) as { data: { relays: Array<Record<string, unknown>> } };
    expect(body.data.relays).toEqual([
      { id: DELIVERY_UUID, deliveryKey: "gh-delivery-1", eventType: "push", orgId: ORG_UUID, connectionId: CONNECTION_UUID, installationId: INSTALLATION_ID, attempts: 2, payload: { ref: "refs/heads/main", installation: { id: INSTALLATION_ID } } },
    ]);
    expect(queries[0]!.text).toContain("FOR UPDATE SKIP LOCKED");
    expect(queries[0]!.params).toEqual([10, new Date(NOW.getTime() + 5 * 60_000).toISOString()]);
  });

  it("lists the failed relays without their payloads, and queues one again", async () => {
    const failed = deliveryRow({ relay_status: "failed", relay_attempts: 6, relay_last_status: 502, relay_last_error: "http_502", relay_next_attempt_at: null });
    const list = fakeExecutor(() => [failed]);
    const res = await handleInternalListRelays(new Request("https://integrations.internal/v1/internal/github/relays?status=failed"), env(), "r1", { executor: list.executor });
    const relays = ((await res.json()) as { data: { relays: Array<Record<string, unknown>> } }).data.relays;
    expect(relays[0]).toMatchObject({ id: DELIVERY_UUID, status: "failed", attempts: 6, lastStatus: 502, lastError: "http_502", orgId: ORG_UUID });
    expect(relays[0]).not.toHaveProperty("payload");
    expect((await handleInternalListRelays(new Request("https://integrations.internal/v1/internal/github/relays"), env(), "r1", { executor: list.executor })).status).toBe(422);

    const retry = fakeExecutor(() => [deliveryRow({ relay_attempts: 0 })]);
    expect((await handleInternalRetryRelay(env(), "r1", DELIVERY_UUID, { executor: retry.executor })).status).toBe(200);
    expect(retry.queries[0]!.text).toContain("WHERE id = $1 AND relay_status = 'failed'");
    const none = fakeExecutor(() => []);
    expect((await handleInternalRetryRelay(env(), "r1", DELIVERY_UUID, { executor: none.executor })).status).toBe(404);
  });

  it("the router serves the relay endpoints to bindings only (no actor), and rejects other methods", async () => {
    expect((await route(new Request("https://integrations.internal/v1/internal/github/relays/claim"), env())).status).toBe(405);
    expect((await route(new Request(`https://integrations.internal/v1/internal/github/relays/${DELIVERY_UUID}/outcome`), env())).status).toBe(405);
    expect((await route(new Request("https://integrations.internal/v1/internal/github/relays", { method: "POST" }), env())).status).toBe(405);
  });

  it("the console's delivery log shows the relay", () => {
    const view = toPublicInboundDelivery({
      id: DELIVERY_UUID, orgId: ORG_UUID, connectionId: CONNECTION_UUID, provider: "github", deliveryKey: "k", eventType: "push", action: null, payload: {}, signatureOk: true, status: "received", attempts: 0, nextAttemptAt: null, failureReason: null, emittedEventId: null, receivedAt: NOW, updatedAt: NOW,
      relay: { status: "failed", orgId: ORG_UUID, connectionId: CONNECTION_UUID, installationId: INSTALLATION_ID, attempts: 6, nextAttemptAt: null, lastStatus: 0, lastError: "binding_error", relayedAt: null },
    });
    expect(view.relay).toEqual({ status: "failed", attempts: 6, lastStatus: 0, lastError: "binding_error", nextAttemptAt: null, relayedAt: null });
  });
});
