// DP-245/DP-247: the single platform GitHub App's per-org connection, as deploy-core-worker sees it — the internal
// connections list and installation-token mint (over deploy-core's service binding), and the ingress's routing of a
// delivery by installation id to the owning org (the relay headers api-edge reads). Fake GitHub, fake SQL.
import { handleGithubWebhookIngest, RELAY_HEADERS } from "@integrations-worker/handlers/ingest";
import { handleInternalGithubInstallationToken, handleInternalListGithubConnections, parseOrgRef } from "@integrations-worker/handlers/internal";
import { route } from "@integrations-worker/router";
import type { Env } from "@integrations-worker/env";
import type { SqlExecutor, SqlExecutorResult, SqlRow } from "@saas/db/hyperdrive";
import { asUuid } from "@saas/db";

const ORG_UUID = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG_UUID = "22222222-2222-4222-8222-222222222222";
const CONNECTION_UUID = "33333333-3333-4333-8333-333333333333";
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

let TEST_PRIVATE_KEY_PEM = "";
beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  let bin = "";
  for (let i = 0; i < der.length; i++) bin += String.fromCharCode(der[i]!);
  TEST_PRIVATE_KEY_PEM = `-----BEGIN PRIVATE KEY-----\n${btoa(bin).match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}, 30_000);

function createEnv(overrides?: Partial<Record<string, unknown>>): Env {
  return {
    ENVIRONMENT: "test",
    PLATFORM_DB: { connectionString: "postgres://fake" },
    GITHUB_APP_ID: "4242",
    GITHUB_APP_SLUG: "freeploy-stage",
    GITHUB_APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM,
    GITHUB_APP_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ...overrides,
  } as unknown as Env;
}

function connectionRow(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: CONNECTION_UUID,
    org_id: ORG_UUID,
    provider: "github",
    status: "active",
    display_name: "acme",
    external_account_login: "acme",
    external_account_id: "42",
    external_account_type: "Organization",
    created_by: "usr_abc",
    state_expires_at: null,
    connected_at: NOW.toISOString(),
    suspended_at: null,
    revoked_at: null,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    ...overrides,
  };
}

function installationRow(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "inst-row",
    connection_id: CONNECTION_UUID,
    installation_id: String(INSTALLATION_ID),
    account_login: "acme",
    account_id: "42",
    account_type: "Organization",
    repository_selection: "selected",
    permissions: { contents: "read", pull_requests: "write", deployments: "write", metadata: "read" },
    events: ["push", "pull_request"],
    suspended_at: null,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    ...overrides,
  };
}

/** The org-scoped reads the internal endpoints make; another org sees nothing. */
function orgDb(opts?: { connection?: Record<string, unknown>; installation?: Record<string, unknown> | null }) {
  return fakeExecutor((text, params) => {
    if (text.includes("FROM integrations.connections WHERE org_id = $1 AND id = $2")) return params[0] === ORG_UUID && params[1] === CONNECTION_UUID ? [connectionRow(opts?.connection)] : [];
    if (text.includes("FROM integrations.connections WHERE org_id = $1")) return params[0] === ORG_UUID ? [connectionRow(opts?.connection), connectionRow({ id: "44444444-4444-4444-8444-444444444444", status: "pending" })] : [];
    if (text.includes("FROM integrations.github_installations WHERE connection_id = $1")) return params[0] === CONNECTION_UUID && opts?.installation !== null ? [installationRow(opts?.installation ?? undefined)] : [];
    return [];
  });
}

const tokenRequest = (body: unknown) => new Request("https://integrations.internal/v1/internal/organizations/x/github/installation-token", { method: "POST", body: JSON.stringify(body) });

describe("GET /v1/internal/organizations/{org}/github/connections", () => {
  it("lists the org's active connections with their installation, and the platform App's public facts", async () => {
    const { executor } = orgDb();
    const res = await handleInternalListGithubConnections(createEnv(), "req_1", asUuid(ORG_UUID), { executor });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { app: Record<string, unknown>; connections: Array<Record<string, unknown>> } };
    expect(body.data.app).toEqual({ appId: 4242, slug: "freeploy-stage", htmlUrl: "https://github.com", apiUrl: "https://api.github.com", configured: true });
    // The pending connect in flight is not listed.
    expect(body.data.connections).toHaveLength(1);
    expect(body.data.connections[0]).toMatchObject({ id: CONNECTION_UUID, status: "active", accountLogin: "acme", installationId: INSTALLATION_ID, repositorySelection: "selected" });
    expect(JSON.stringify(body)).not.toContain(TEST_PRIVATE_KEY_PEM.slice(40, 80));
  });

  it("another org's connections are not listed", async () => {
    const { executor } = orgDb();
    const res = await handleInternalListGithubConnections(createEnv(), "req_1", asUuid(OTHER_ORG_UUID), { executor });
    const body = (await res.json()) as { data: { connections: unknown[] } };
    expect(body.data.connections).toEqual([]);
  });

  it("parses an org as a UUID or an org_ public id", () => {
    expect(parseOrgRef(ORG_UUID)).toBe(ORG_UUID);
    expect(parseOrgRef(`org_${ORG_UUID.replace(/-/g, "")}`)).toBe(ORG_UUID);
    expect(parseOrgRef("nope")).toBeNull();
  });
});

describe("POST /v1/internal/organizations/{org}/github/installation-token", () => {
  function githubFetch(calls: string[]) {
    return (input: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${input}`);
      if (input === `https://api.github.com/app/installations/${INSTALLATION_ID}/access_tokens`) {
        expect(String((init?.headers as Record<string, string>).authorization)).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
        return Promise.resolve(Response.json({ token: "ghs_minted", expires_at: "2026-06-11T11:00:00Z", permissions: { contents: "read" } }, { status: 201 }));
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    };
  }

  it("mints a fresh installation token for an active connection of the org, never caching it", async () => {
    const calls: string[] = [];
    const { executor, queries } = orgDb();
    const res = await handleInternalGithubInstallationToken(tokenRequest({ connectionId: CONNECTION_UUID }), createEnv(), "req_1", asUuid(ORG_UUID), { executor, fetchImpl: githubFetch(calls) });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { token: string; expiresAt: string; installationId: number } };
    expect(body.data).toEqual({ token: "ghs_minted", expiresAt: "2026-06-11T11:00:00Z", installationId: INSTALLATION_ID });
    expect(calls).toEqual([`POST https://api.github.com/app/installations/${INSTALLATION_ID}/access_tokens`]);
    // Nothing written: no token cache, no event carrying the token.
    expect(queries.some((q) => /INSERT|UPDATE/.test(q.text))).toBe(false);
  });

  it("accepts the connection's int_ public id", async () => {
    const { executor } = orgDb();
    const res = await handleInternalGithubInstallationToken(tokenRequest({ connectionId: `int_${CONNECTION_UUID.replace(/-/g, "")}` }), createEnv(), "req_1", asUuid(ORG_UUID), { executor, fetchImpl: githubFetch([]) });
    expect(res.status).toBe(201);
  });

  it("another org cannot mint for this connection", async () => {
    const calls: string[] = [];
    const { executor } = orgDb();
    const res = await handleInternalGithubInstallationToken(tokenRequest({ connectionId: CONNECTION_UUID }), createEnv(), "req_1", asUuid(OTHER_ORG_UUID), { executor, fetchImpl: githubFetch(calls) });
    expect(res.status).toBe(404);
    expect(calls).toEqual([]);
  });

  it("refuses a suspended or revoked connection", async () => {
    for (const connection of [{ status: "suspended" }, { status: "revoked" }]) {
      const { executor } = orgDb({ connection });
      const res = await handleInternalGithubInstallationToken(tokenRequest({ connectionId: CONNECTION_UUID }), createEnv(), "req_1", asUuid(ORG_UUID), { executor, fetchImpl: githubFetch([]) });
      expect(res.status).toBe(412);
    }
    const { executor } = orgDb({ installation: { suspended_at: NOW.toISOString() } });
    const res = await handleInternalGithubInstallationToken(tokenRequest({ connectionId: CONNECTION_UUID }), createEnv(), "req_1", asUuid(ORG_UUID), { executor, fetchImpl: githubFetch([]) });
    expect(res.status).toBe(412);
  });

  it("answers 412 not_configured until the App is registered for the environment", async () => {
    const { executor } = orgDb();
    const res = await handleInternalGithubInstallationToken(tokenRequest({ connectionId: CONNECTION_UUID }), createEnv({ GITHUB_APP_PRIVATE_KEY: undefined }), "req_1", asUuid(ORG_UUID), { executor });
    expect(res.status).toBe(412);
    expect(((await res.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe("not_configured");
  });

  it("validates the connection id", async () => {
    const { executor } = orgDb();
    const res = await handleInternalGithubInstallationToken(tokenRequest({}), createEnv(), "req_1", asUuid(ORG_UUID), { executor });
    expect(res.status).toBe(422);
  });

  it("the router serves /v1/internal/… without an actor (service binding only), and rejects other methods", async () => {
    const res = await route(new Request(`https://integrations.internal/v1/internal/organizations/${ORG_UUID}/github/installation-token`, { method: "GET" }), createEnv());
    expect(res.status).toBe(405);
    const bad = await route(new Request("https://integrations.internal/v1/internal/organizations/nope/github/connections"), createEnv());
    expect(bad.status).toBe(404);
  });
});

// ── The ingress routes each delivery by installation id (DP-247) ─────

async function signBody(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `sha256=${[...sig].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const ingestRequest = async (event: string, body: string, signature?: string) =>
  new Request("https://integrations.internal/ingress/github/webhook", {
    method: "POST",
    headers: { "x-github-delivery": "gh-delivery-1", "x-github-event": event, "x-hub-signature-256": signature ?? (await signBody(WEBHOOK_SECRET, body)), "content-type": "application/json" },
    body,
  });

function ingestDb(opts?: { created?: boolean; installation?: Record<string, unknown> | null; connection?: Record<string, unknown> }) {
  return fakeExecutor((text, params) => {
    if (text.includes("INSERT INTO integrations.inbound_deliveries")) {
      if (opts?.created === false) return [];
      return [{ id: "d1", provider: "github", delivery_key: "gh-delivery-1", event_type: "push", status: "received", payload: {}, signature_ok: true, attempts: 0, received_at: NOW.toISOString(), updated_at: NOW.toISOString() }];
    }
    if (text.includes("WHERE provider = $1 AND delivery_key = $2")) return [{ id: "d1", provider: "github", delivery_key: "gh-delivery-1", event_type: "push", status: "received", payload: {}, signature_ok: true, attempts: 0, received_at: NOW.toISOString(), updated_at: NOW.toISOString() }];
    if (text.includes("FROM integrations.github_installations WHERE installation_id = $1")) return params[0] === INSTALLATION_ID && opts?.installation !== null ? [installationRow(opts?.installation ?? undefined)] : [];
    if (text.includes("FROM integrations.connections WHERE id = $1")) return params[0] === CONNECTION_UUID ? [connectionRow(opts?.connection)] : [];
    return [];
  });
}

const PUSH = JSON.stringify({ ref: "refs/heads/main", after: "abc", repository: { id: 7, full_name: "acme/web" }, installation: { id: INSTALLATION_ID } });

describe("POST /ingress/github/webhook — routing to the owning org", () => {
  it("routes a push of a bound, active installation to its org and connection", async () => {
    const { executor } = ingestDb();
    const res = await handleGithubWebhookIngest(await ingestRequest("push", PUSH), createEnv(), "req_1", { executor });
    expect(res.status).toBe(202);
    expect(res.headers.get(RELAY_HEADERS.org)).toBe(ORG_UUID);
    expect(res.headers.get(RELAY_HEADERS.connection)).toBe(CONNECTION_UUID);
    expect(res.headers.get(RELAY_HEADERS.installation)).toBe(String(INSTALLATION_ID));
  });

  it("checks the signature once, with the platform webhook secret: a bad one is a 401 and nothing is routed", async () => {
    const { executor, queries } = ingestDb();
    const res = await handleGithubWebhookIngest(await ingestRequest("push", PUSH, await signBody("someone-elses-secret", PUSH)), createEnv(), "req_1", { executor });
    expect(res.status).toBe(401);
    expect(res.headers.get(RELAY_HEADERS.org)).toBeNull();
    expect(queries).toHaveLength(0);
  });

  it("does not route a redelivery, an event deploy-core does not act on, an orphaned or suspended installation, or an inactive connection", async () => {
    const cases: Array<{ event?: string; db: ReturnType<typeof ingestDb> }> = [
      { db: ingestDb({ created: false }) },
      { event: "installation", db: ingestDb() },
      { db: ingestDb({ installation: { connection_id: null } }) },
      { db: ingestDb({ installation: { suspended_at: NOW.toISOString() } }) },
      { db: ingestDb({ installation: null }) },
      { db: ingestDb({ connection: { status: "revoked" } }) },
    ];
    for (const c of cases) {
      const res = await handleGithubWebhookIngest(await ingestRequest(c.event ?? "push", PUSH), createEnv(), "req_1", { executor: c.db.executor });
      expect(res.status).toBeLessThan(300);
      expect(res.headers.get(RELAY_HEADERS.org)).toBeNull();
    }
  });

  it("routes pull_request and workflow_job too", async () => {
    for (const event of ["pull_request", "workflow_job"]) {
      const { executor } = ingestDb();
      const res = await handleGithubWebhookIngest(await ingestRequest(event, PUSH), createEnv(), "req_1", { executor });
      expect(res.headers.get(RELAY_HEADERS.org)).toBe(ORG_UUID);
    }
  });
});
