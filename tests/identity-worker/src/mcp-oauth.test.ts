/// <reference types="@cloudflare/workers-types" />
// freeploy-mcp-oauth: MCP clients connect to /mcp by signing in in a browser. Registration, the consent page's
// authorize, the token endpoint (code with PKCE, rotating refresh tokens, replay), the access token at /mcp (and not
// at /api/v1), and the MCP connections list and disconnect.
import type { Env } from "../../../apps/identity-worker/src/env";
import { resolveApiToken } from "../../../apps/identity-worker/src/handlers/api-tokens";
import { handleMcpOauthRegister, handleMcpOauthSession, handleMcpOauthToken, type McpOauthDeps } from "../../../apps/identity-worker/src/handlers/mcp-oauth";
import { checkMetadataDocument, checkRedirectUri, checkRegistration, isMetadataDocumentClientId, redirectUriMatches, s256 } from "../../../apps/identity-worker/src/mcp-oauth/rules";
import type { CoolifyRole } from "../../../apps/identity-worker/src/api-tokens/rules";
import type { ApiTokenRow, ApiTokenStore, McpOauthClientRow, McpOauthCodeRow, McpOauthGrantRow, McpOauthStore, NewApiToken, NewMcpOauthGrant } from "@saas/db/identity";

const env = { ENVIRONMENT: "test" } as Env;
const USER_UUID = "00000000-0000-4000-8000-000000000001";
const USER = "usr_00000000000040008000000000000001";
const OTHER_UUID = "00000000-0000-4000-8000-000000000002";
const OTHER = "usr_00000000000040008000000000000002";
const ORG_UUID = "00000000-0000-4000-8000-00000000000a";
const ORG = "org_0000000000004000800000000000000a";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

/** identity.api_keys, mcp_oauth_clients, mcp_oauth_codes and mcp_oauth_grants, in memory. */
class Memory {
  now = new Date("2026-01-01T00:00:00Z");
  tokens: ApiTokenRow[] = [];
  clients = new Map<string, McpOauthClientRow>();
  codes = new Map<string, McpOauthCodeRow>();
  grants = new Map<string, NewMcpOauthGrant & { previousRefreshHash: string | null; lastUsedAt: Date | null; revokedAt: Date | null }>();
  next = 1;
  seq = 0;
  roles: Record<string, CoolifyRole | null> = { [USER]: "owner", [OTHER]: "member" };
  /** Client ID metadata documents by URL, and the URLs fetched. */
  documents: Record<string, { status?: number; body: unknown }> = {};
  fetched: Array<{ url: string; redirect: string | undefined }> = [];

  grantRow(id: string): McpOauthGrantRow | null {
    const g = this.grants.get(id);
    if (!g) return null;
    const t = this.tokens.find((x) => x.id === g.apiKeyId)!;
    return { ...g, tokenNumber: t.tokenNumber, abilities: t.abilities, tokenActive: t.status === "active" && !t.revokedAt };
  }

  tokenStore(): ApiTokenStore {
    return {
      create: async (t: NewApiToken) => {
        const row: ApiTokenRow = { id: t.id, tokenNumber: this.next++, orgId: t.orgId, userId: t.userId, name: t.name, abilities: t.abilities, keyHash: t.keyHash, status: "active", expiresAt: t.expiresAt, lastUsedAt: null, revokedAt: null, createdAt: t.createdAt };
        this.tokens.push(row);
        return row;
      },
      findByNumber: async (n: number) => this.tokens.find((r) => r.tokenNumber === n) ?? null,
      findByHash: async (h: string) => this.tokens.find((r) => r.keyHash === h) ?? null,
      touch: async () => undefined,
      userIsActive: async () => true,
      teamMcpEnabled: async () => true,
    } as unknown as ApiTokenStore;
  }

  oauthStore(): McpOauthStore {
    const revoke = async (id: string, userId: string | null, at: Date) => {
      const g = this.grants.get(id);
      if (!g || g.revokedAt || (userId !== null && g.userId !== userId)) return null;
      g.revokedAt = at;
      const t = this.tokens.find((x) => x.id === g.apiKeyId)!;
      t.status = "revoked";
      t.revokedAt = at;
      return this.grantRow(id);
    };
    return {
      createClient: async (c: { clientId: string; clientName: string; redirectUris: string[]; createdAt: Date; expiresAt: Date }) => {
        const row = { ...c, lastUsedAt: null };
        this.clients.set(c.clientId, row);
        return row;
      },
      findClient: async (id: string) => this.clients.get(id) ?? null,
      touchClient: async () => undefined,
      collectExpired: async () => undefined,
      createCode: async (c: Omit<McpOauthCodeRow, "usedAt" | "grantId">) => void this.codes.set(c.codeHash, { ...c, usedAt: null, grantId: null }),
      findCode: async (h: string) => this.codes.get(h) ?? null,
      markCodeUsed: async (h: string, at: Date, grantId: string | null) => {
        const c = this.codes.get(h)!;
        c.usedAt = at;
        c.grantId = grantId;
      },
      createGrant: async (g: NewMcpOauthGrant) => void this.grants.set(g.id, { ...g, previousRefreshHash: null, lastUsedAt: g.createdAt, revokedAt: null }),
      findGrantByAccess: async (h: string) => {
        const g = [...this.grants.values()].find((x) => x.accessHash === h);
        return g ? this.grantRow(g.id) : null;
      },
      findGrantByRefresh: async (h: string) => {
        const g = [...this.grants.values()].find((x) => x.refreshHash === h || x.previousRefreshHash === h);
        return g ? { grant: this.grantRow(g.id)!, current: g.refreshHash === h } : null;
      },
      rotateGrant: async (id: string, t: { accessHash: string; accessExpiresAt: Date; refreshHash: string; previousRefreshHash: string; refreshExpiresAt: Date; at: Date }) => {
        Object.assign(this.grants.get(id)!, { accessHash: t.accessHash, accessExpiresAt: t.accessExpiresAt, refreshHash: t.refreshHash, previousRefreshHash: t.previousRefreshHash, refreshExpiresAt: t.refreshExpiresAt, lastUsedAt: t.at });
      },
      touchGrant: async () => undefined,
      revokeGrant: revoke,
      listGrants: async (userId: string, at: Date) =>
        [...this.grants.values()]
          .filter((g) => g.userId === userId && !g.revokedAt && g.refreshExpiresAt > at)
          .map((g) => this.grantRow(g.id)!)
          .filter((g) => g.tokenActive),
    } as unknown as McpOauthStore;
  }

  deps(): McpOauthDeps & { mcpOauth: McpOauthDeps } {
    const base: McpOauthDeps = {
      withStores: (fn) => fn({ tokens: this.tokenStore(), oauth: this.oauthStore() }),
      roleOf: async (userId) => this.roles[userId] ?? null,
      now: () => this.now,
      random: (n) => Uint8Array.from({ length: n }, () => (this.seq++ * 37 + 11) % 256),
      fetchMetadata: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        this.fetched.push({ url, redirect: init?.redirect });
        const doc = this.documents[url];
        if (!doc) return new Response("not found", { status: 404 });
        return new Response(typeof doc.body === "string" ? doc.body : JSON.stringify(doc.body), { status: doc.status ?? 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    };
    return { ...base, mcpOauth: base };
  }

  /** resolveApiToken's deps: the same tokens, and these OAuth stores. */
  tokenDeps() {
    return { withStore: <T>(fn: (s: ApiTokenStore) => Promise<T>) => fn(this.tokenStore()), roleOf: async (u: string) => this.roles[u] ?? null, now: () => this.now, mcpOauth: this.deps() };
  }
}

const json = (body: unknown, headers: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const asUser = (user: string) => ({ "x-actor-subject-id": user, "x-actor-subject-type": "user" });

async function register(m: Memory, body: Record<string, unknown> = { client_name: "Claude", redirect_uris: [REDIRECT] }) {
  const r = await handleMcpOauthRegister(new Request("https://identity.internal/v1/internal/mcp-oauth/register", json(body)), env, "req", m.deps());
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

async function authorize(m: Memory, clientId: string, over: Record<string, unknown> = {}, user = USER) {
  const body = { clientId, redirectUri: REDIRECT, codeChallenge: await s256(VERIFIER), codeChallengeMethod: "S256", orgId: ORG, abilities: ["read", "deploy"], ...over };
  const r = await handleMcpOauthSession(new Request("https://identity.internal/v1/mcp-oauth/authorize", json(body, asUser(user))), env, "req", m.deps());
  return { status: r.status, body: (await r.json()) as { data?: { code: string }; error?: { message: string } } };
}

async function token(m: Memory, params: Record<string, string>, form = true) {
  const init = form
    ? { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString() }
    : json(params);
  const r = await handleMcpOauthToken(new Request("https://identity.internal/v1/internal/mcp-oauth/token", init), env, "req", m.deps());
  return { status: r.status, cache: r.headers.get("cache-control"), body: (await r.json()) as Record<string, string | number> };
}

async function connect(m: Memory) {
  const reg = await register(m);
  const clientId = String(reg.body.client_id);
  const a = await authorize(m, clientId);
  const t = await token(m, { grant_type: "authorization_code", code: a.body.data!.code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER });
  return { clientId, code: a.body.data!.code, tokens: t };
}

describe("MCP OAuth rules", () => {
  it("allows the MCP hosts' callbacks, loopback and editor schemes, and nothing else", () => {
    expect(checkRedirectUri("https://claude.ai/api/mcp/auth_callback").ok).toBe(true);
    expect(checkRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect").ok).toBe(true);
    expect(checkRedirectUri("http://localhost:33418/callback").ok).toBe(true);
    expect(checkRedirectUri("http://127.0.0.1/callback").ok).toBe(true);
    expect(checkRedirectUri("cursor://anysphere.cursor-retrieval/oauth/callback").ok).toBe(true);
    expect(checkRedirectUri("https://evil.example/callback").ok).toBe(false);
    expect(checkRedirectUri("http://claude.ai/cb").ok).toBe(false);
    expect(checkRedirectUri("https://claude.ai/cb#x").ok).toBe(false);
    expect(checkRedirectUri("javascript:alert(1)").ok).toBe(false);
  });

  it("matches redirect URIs exactly, except a loopback port", () => {
    expect(redirectUriMatches("http://localhost:1/cb", "http://localhost:5555/cb")).toBe(true);
    expect(redirectUriMatches("http://localhost:1/cb", "http://localhost:5555/other")).toBe(false);
    expect(redirectUriMatches(REDIRECT, `${REDIRECT}?x=1`)).toBe(false);
  });

  it("registers public clients only", () => {
    expect(checkRegistration({ client_name: "x", redirect_uris: [REDIRECT], client_secret: "s" }).ok).toBe(false);
    expect(checkRegistration({ client_name: "x", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" }).ok).toBe(false);
    expect(checkRegistration({ client_name: "x", redirect_uris: [REDIRECT], grant_types: ["client_credentials"] }).ok).toBe(false);
    expect(checkRegistration({ client_name: "", redirect_uris: [REDIRECT] }).ok).toBe(false);
    expect(checkRegistration({ client_name: "x", redirect_uris: [] }).ok).toBe(false);
  });
});

describe("MCP OAuth flow", () => {
  it("registers a client: dcr_ id, no secret", async () => {
    const m = new Memory();
    const r = await register(m);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
    expect(String(r.body.client_id)).toMatch(/^dcr_[0-9a-f]{32}$/);
    expect(r.body).not.toHaveProperty("client_secret");
    expect((await register(m, { client_name: "Bad", redirect_uris: ["https://evil.example/cb"] })).body).toMatchObject({ error: "invalid_redirect_uri" });
  });

  it("the consent page reads the client and whether the redirect URI is its own", async () => {
    const m = new Memory();
    const id = String((await register(m)).body.client_id);
    const get = async (q: string) => {
      const r = await handleMcpOauthSession(new Request(`https://identity.internal/v1/mcp-oauth/clients/${id}?${q}`, { headers: asUser(USER) }), env, "req", m.deps());
      return (await r.json()) as { data: { clientName: string; redirectUriValid: boolean } };
    };
    expect((await get(`redirect_uri=${encodeURIComponent(REDIRECT)}`)).data).toEqual({ clientId: id, clientName: "Claude", redirectUriValid: true, verifiedHost: null });
    expect((await get("redirect_uri=https%3A%2F%2Fevil.example%2Fcb")).data.redirectUriValid).toBe(false);
  });

  it("authorize checks PKCE, the redirect, the team and the abilities the user may give", async () => {
    const m = new Memory();
    const id = String((await register(m)).body.client_id);
    expect((await authorize(m, id, { codeChallengeMethod: "plain" })).status).toBe(422);
    expect((await authorize(m, id, { redirectUri: "https://claude.ai/other" })).status).toBe(422);
    expect((await authorize(m, id, { orgId: "nope" })).status).toBe(422);
    m.roles[USER] = null;
    expect((await authorize(m, id)).status).toBe(404);
    m.roles[USER] = "owner";
    // A member may not give root (the API Tokens page's rule).
    const member = await authorize(m, id, { abilities: ["root"] }, OTHER);
    expect(member.status).toBe(422);
    const ok = await authorize(m, id);
    expect(ok.status).toBe(201);
    expect(ok.body.data!.code).toMatch(/^fpmcp_code_[0-9a-f]{64}$/);
  });

  it("exchanges the code with PKCE for an access and a refresh token, backed by an API token", async () => {
    const m = new Memory();
    const { tokens } = await connect(m);
    expect(tokens.status).toBe(200);
    expect(tokens.cache).toBe("no-store");
    expect(tokens.body).toMatchObject({ token_type: "Bearer", expires_in: 8 * 3600 });
    expect(String(tokens.body.access_token)).toMatch(/^fpmcp_at_[0-9a-f]{64}$/);
    expect(String(tokens.body.refresh_token)).toMatch(/^fpmcp_rt_[0-9a-f]{64}$/);
    expect(m.tokens).toHaveLength(1);
    expect(m.tokens[0]).toMatchObject({ name: "MCP: Claude", orgId: ORG_UUID, userId: USER_UUID, abilities: ["deploy", "read"], expiresAt: null });
  });

  it("refuses a wrong verifier, client or redirect; a replayed code revokes the connection", async () => {
    const m = new Memory();
    const id = String((await register(m)).body.client_id);
    const code = (await authorize(m, id)).body.data!.code;
    const base = { grant_type: "authorization_code", code, client_id: id, redirect_uri: REDIRECT, code_verifier: VERIFIER };
    expect((await token(m, { ...base, code_verifier: "x".repeat(43) })).body.error).toBe("invalid_grant");
    expect((await token(m, { ...base, redirect_uri: "https://claude.ai/x" })).body.error).toBe("invalid_grant");
    expect((await token(m, { ...base, client_id: "dcr_other" })).body.error).toBe("invalid_grant");
    const first = await token(m, base, false);
    expect(first.status).toBe(200);
    expect((await token(m, base)).body.error).toBe("invalid_grant");
    const resolved = await resolveApiToken(`Bearer ${first.body.access_token}`, env, "req", m.tokenDeps(), { mcp: true });
    expect(resolved.status).toBe("unauthenticated");
  });

  it("an expired code is refused", async () => {
    const m = new Memory();
    const id = String((await register(m)).body.client_id);
    const code = (await authorize(m, id)).body.data!.code;
    m.now = new Date(m.now.getTime() + 6 * 60 * 1000);
    expect((await token(m, { grant_type: "authorization_code", code, client_id: id, redirect_uri: REDIRECT, code_verifier: VERIFIER })).body.error).toBe("invalid_grant");
  });

  it("the access token authenticates /mcp as its team, with its abilities, and not /api/v1", async () => {
    const m = new Memory();
    const { tokens } = await connect(m);
    const header = `Bearer ${tokens.body.access_token}`;
    expect(await resolveApiToken(header, env, "req", m.tokenDeps(), { mcp: true })).toEqual({
      status: "ok",
      tokenNumber: 1,
      orgId: ORG,
      userId: USER,
      abilities: ["deploy", "read"],
      canReadSensitive: false,
      mcpEnabled: true,
    });
    expect((await resolveApiToken(header, env, "req", m.tokenDeps())).status).toBe("unauthenticated");
    m.now = new Date(m.now.getTime() + 9 * 3600 * 1000);
    expect((await resolveApiToken(header, env, "req", m.tokenDeps(), { mcp: true })).status).toBe("unauthenticated");
  });

  it("refresh rotates both tokens; a rotated-out refresh token revokes the connection", async () => {
    const m = new Memory();
    const { clientId, tokens } = await connect(m);
    const refreshed = await token(m, { grant_type: "refresh_token", refresh_token: String(tokens.body.refresh_token), client_id: clientId });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.refresh_token).not.toBe(tokens.body.refresh_token);
    expect((await resolveApiToken(`Bearer ${refreshed.body.access_token}`, env, "req", m.tokenDeps(), { mcp: true })).status).toBe("ok");
    expect((await resolveApiToken(`Bearer ${tokens.body.access_token}`, env, "req", m.tokenDeps(), { mcp: true })).status).toBe("unauthenticated");
    expect((await token(m, { grant_type: "refresh_token", refresh_token: String(refreshed.body.refresh_token), client_id: "dcr_other" })).body.error).toBe("invalid_grant");
    // Replay of the first refresh token.
    expect((await token(m, { grant_type: "refresh_token", refresh_token: String(tokens.body.refresh_token), client_id: clientId })).body.error).toBe("invalid_grant");
    expect((await resolveApiToken(`Bearer ${refreshed.body.access_token}`, env, "req", m.tokenDeps(), { mcp: true })).status).toBe("unauthenticated");
    expect(m.tokens[0]!.status).toBe("revoked");
  });

  it("only authorization_code and refresh_token are granted", async () => {
    const m = new Memory();
    expect((await token(m, { grant_type: "client_credentials", client_id: "dcr_x" })).body.error).toBe("unsupported_grant_type");
    expect((await token(m, { grant_type: "refresh_token" })).status).toBe(401);
  });

  it("lists the user's connections and disconnects one; another user's is not found", async () => {
    const m = new Memory();
    const { clientId, tokens } = await connect(m);
    const list = async (user: string) => {
      const r = await handleMcpOauthSession(new Request("https://identity.internal/v1/mcp-oauth/connections", { headers: asUser(user) }), env, "req", m.deps());
      return ((await r.json()) as { data: { connections: Array<Record<string, unknown>> } }).data.connections;
    };
    const [c] = await list(USER);
    expect(c).toMatchObject({ clientId, clientName: "Claude", orgId: ORG, abilities: ["deploy", "read"], tokenId: 1 });
    expect(await list(OTHER)).toEqual([]);
    const del = (user: string) => handleMcpOauthSession(new Request(`https://identity.internal/v1/mcp-oauth/connections/${String(c!.id)}`, { method: "DELETE", headers: asUser(user) }), env, "req", m.deps());
    expect((await del(OTHER)).status).toBe(404);
    expect((await del(USER)).status).toBe(200);
    expect(await list(USER)).toEqual([]);
    expect((await resolveApiToken(`Bearer ${tokens.body.access_token}`, env, "req", m.tokenDeps(), { mcp: true })).status).toBe("unauthenticated");
    expect((await token(m, { grant_type: "refresh_token", refresh_token: String(tokens.body.refresh_token), client_id: clientId })).body.error).toBe("invalid_grant");
  });

  it("the session routes need a signed-in user", async () => {
    const m = new Memory();
    const r = await handleMcpOauthSession(new Request("https://identity.internal/v1/mcp-oauth/connections"), env, "req", m.deps());
    expect(r.status).toBe(401);
  });
});

const CLAUDE_CIMD = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_DOCUMENT = {
  client_id: CLAUDE_CIMD,
  client_name: "Claude",
  client_uri: "https://claude.ai",
  redirect_uris: [REDIRECT],
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

describe("Client ID Metadata Documents (Claude's OAuth client)", () => {
  it("an https client_id with a path is a metadata document URL; others are not", () => {
    expect(isMetadataDocumentClientId(CLAUDE_CIMD)).toBe(true);
    for (const id of ["dcr_abc", "http://claude.ai/x", "https://claude.ai", "https://claude.ai/", "https://claude.ai/a?b=1", "https://claude.ai/a#b", "https://u:p@claude.ai/a", "https://claude.ai/a/../b", "https://127.0.0.1/a", "https://[::1]/a", "https://localhost/a", "https://intranet/a"]) {
      expect(isMetadataDocumentClientId(id)).toBe(false);
    }
  });

  it("a document must name itself, be public, and list an allowed redirect URI", () => {
    expect(checkMetadataDocument(CLAUDE_CIMD, CLAUDE_DOCUMENT)).toEqual({ ok: true, value: { clientId: CLAUDE_CIMD, clientName: "Claude", redirectUris: [REDIRECT] } });
    expect(checkMetadataDocument(CLAUDE_CIMD, { ...CLAUDE_DOCUMENT, client_id: "https://evil.example/doc" }).ok).toBe(false);
    expect(checkMetadataDocument(CLAUDE_CIMD, { ...CLAUDE_DOCUMENT, token_endpoint_auth_method: "private_key_jwt" }).ok).toBe(false);
    expect(checkMetadataDocument(CLAUDE_CIMD, { ...CLAUDE_DOCUMENT, client_secret: "x" }).ok).toBe(false);
    expect(checkMetadataDocument(CLAUDE_CIMD, { ...CLAUDE_DOCUMENT, redirect_uris: ["https://evil.example/cb"] }).ok).toBe(false);
    expect(checkMetadataDocument(CLAUDE_CIMD, { ...CLAUDE_DOCUMENT, grant_types: ["client_credentials"] }).ok).toBe(false);
    expect(checkMetadataDocument(CLAUDE_CIMD, { ...CLAUDE_DOCUMENT, client_name: undefined })).toMatchObject({ ok: true, value: { clientName: "claude.ai" } });
    expect(checkMetadataDocument(CLAUDE_CIMD, { ...CLAUDE_DOCUMENT, redirect_uris: ["https://evil.example/cb", REDIRECT] })).toMatchObject({ ok: true, value: { redirectUris: [REDIRECT] } });
  });

  it("the consent page reads the client from its document, vouched for by its host, fetched without following redirects", async () => {
    const m = new Memory();
    m.documents[CLAUDE_CIMD] = { body: CLAUDE_DOCUMENT };
    const r = await handleMcpOauthSession(new Request(`https://identity.internal/v1/mcp-oauth/clients/${encodeURIComponent(CLAUDE_CIMD)}?redirect_uri=${encodeURIComponent(REDIRECT)}`, { headers: asUser(USER) }), env, "req", m.deps());
    expect(r.status).toBe(200);
    expect(((await r.json()) as { data: unknown }).data).toEqual({ clientId: CLAUDE_CIMD, clientName: "Claude", redirectUriValid: true, verifiedHost: "claude.ai" });
    expect(m.fetched).toEqual([{ url: CLAUDE_CIMD, redirect: "manual" }]);
  });

  it("a missing, redirected, oversized or invalid document is not a client", async () => {
    const m = new Memory();
    const get = async () => (await handleMcpOauthSession(new Request(`https://identity.internal/v1/mcp-oauth/clients/${encodeURIComponent(CLAUDE_CIMD)}`, { headers: asUser(USER) }), env, "req", m.deps())).status;
    expect(await get()).toBe(404);
    m.documents[CLAUDE_CIMD] = { status: 302, body: CLAUDE_DOCUMENT };
    expect(await get()).toBe(404);
    m.documents[CLAUDE_CIMD] = { body: { ...CLAUDE_DOCUMENT, client_name: "x".repeat(20_000) } };
    expect(await get()).toBe(404);
    m.documents[CLAUDE_CIMD] = { body: "not json" };
    expect(await get()).toBe(404);
  });

  it("connects end to end: authorize, code for tokens, refresh, /mcp", async () => {
    const m = new Memory();
    m.documents[CLAUDE_CIMD] = { body: CLAUDE_DOCUMENT };
    expect((await authorize(m, CLAUDE_CIMD, { redirectUri: "https://evil.example/cb" })).status).toBe(422);
    const a = await authorize(m, CLAUDE_CIMD);
    expect(a.status).toBe(201);
    const t = await token(m, { grant_type: "authorization_code", client_id: CLAUDE_CIMD, code: a.body.data!.code, redirect_uri: REDIRECT, code_verifier: VERIFIER });
    expect(t.status).toBe(200);
    expect(m.tokens[0]).toMatchObject({ name: "MCP: Claude", abilities: ["deploy", "read"] });
    expect((await token(m, { grant_type: "refresh_token", client_id: "dcr_other", refresh_token: String(t.body.refresh_token) })).body.error).toBe("invalid_grant");
    const r = await token(m, { grant_type: "refresh_token", client_id: CLAUDE_CIMD, refresh_token: String(t.body.refresh_token) });
    expect(r.status).toBe(200);
    const resolved = await resolveApiToken(`Bearer ${r.body.access_token}`, env, "req", m.tokenDeps(), { mcp: true });
    expect(resolved).toMatchObject({ status: "ok" });
  });
});
