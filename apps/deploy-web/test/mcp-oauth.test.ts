// freeploy-mcp-oauth MO2: the consent page's rules and where sign-in returns to.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONNECTION_ABILITIES, parseAuthorizeRequest, protocolProblem, redirectWith, requestProblem, returnTarget } from "../src/lib/mcp-oauth.ts";
import { rememberReturnTo, safeReturnTo, takeReturnTo } from "../src/lib/return-to.ts";

const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

test("the authorization request is read from the query", () => {
  const req = parseAuthorizeRequest(`?response_type=code&client_id=dcr_1&redirect_uri=${encodeURIComponent("https://claude.ai/api/mcp/auth_callback")}&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=xyz&scope=mcp`);
  assert.deepEqual(req, { clientId: "dcr_1", redirectUri: "https://claude.ai/api/mcp/auth_callback", codeChallenge: CHALLENGE, codeChallengeMethod: "S256", state: "xyz", responseType: "code" });
  assert.equal(requestProblem(req), null);
  assert.equal(protocolProblem(req), null);
  assert.equal(parseAuthorizeRequest("?client_id=x").state, null);
});

test("a request without a client or redirect URI is shown, never redirected", () => {
  assert.match(requestProblem(parseAuthorizeRequest("?redirect_uri=https://a/")) ?? "", /client_id/);
  assert.match(requestProblem(parseAuthorizeRequest("?client_id=dcr_1")) ?? "", /redirect_uri/);
});

test("protocol errors go back to the client: response_type code and PKCE S256 only", () => {
  const base = { clientId: "dcr_1", redirectUri: "https://claude.ai/cb", codeChallenge: CHALLENGE, codeChallengeMethod: "S256", state: null, responseType: "code" };
  assert.equal(protocolProblem({ ...base, responseType: "token" })?.error, "unsupported_response_type");
  assert.equal(protocolProblem({ ...base, codeChallengeMethod: "plain" })?.error, "invalid_request");
  assert.equal(protocolProblem({ ...base, codeChallenge: "short" })?.error, "invalid_request");
});

test("the answer keeps the redirect URI's own query and adds state only when sent", () => {
  assert.equal(redirectWith("https://claude.ai/cb?x=1", { code: "fpmcp_code_a", state: "s" }), "https://claude.ai/cb?x=1&code=fpmcp_code_a&state=s");
  assert.equal(redirectWith("http://127.0.0.1:3334/cb", { error: "access_denied", state: null }), "http://127.0.0.1:3334/cb?error=access_denied");
  assert.equal(redirectWith("cursor://anysphere.cursor-mcp/oauth/callback", { code: "c" }), "cursor://anysphere.cursor-mcp/oauth/callback?code=c");
});

test("the consent page names where the answer goes", () => {
  assert.equal(returnTarget("https://claude.ai/api/mcp/auth_callback"), "https://claude.ai");
  assert.equal(returnTarget("cursor://anysphere.cursor-mcp/oauth/callback"), "cursor://anysphere.cursor-mcp");
  assert.equal(returnTarget("not a url"), "not a url");
});

test("abilities: read first and needing no permission; the rest by the team's role", () => {
  assert.equal(CONNECTION_ABILITIES[0]!.value, "read");
  assert.equal(CONNECTION_ABILITIES[0]!.can, null);
  assert.ok(CONNECTION_ABILITIES.slice(1).every((a) => a.can !== null));
});

test("sign-in returns only to a same-origin path, once", () => {
  const store = new Map<string, string>();
  (globalThis as { sessionStorage?: unknown }).sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) };
  for (const bad of ["//evil.example/x", "/\\evil.example", "https://evil.example/", "javascript:alert(1)", "/a\nb", null]) assert.equal(safeReturnTo(bad), null);
  assert.equal(takeReturnTo(), "/");
  rememberReturnTo("//evil.example/");
  assert.equal(takeReturnTo(), "/");
  rememberReturnTo("/oauth/authorize?client_id=dcr_1&state=s");
  assert.equal(takeReturnTo(), "/oauth/authorize?client_id=dcr_1&state=s");
  assert.equal(takeReturnTo(), "/");
});
