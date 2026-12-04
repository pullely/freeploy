// DP-262: an ETag on the console's JSON reads, and 304 when the browser already holds the same bytes.
import { appendVary, withJsonValidators } from "@api-edge/http-cache";

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });
const get = (headers: Record<string, string> = {}, method = "GET") => new Request("https://api.test/v1/organizations/org_1/deploy/projects", { method, headers });

describe("withJsonValidators (DP-262)", () => {
  it("adds a weak ETag of the bytes, private no-cache, and Vary: Authorization; the body is unchanged", async () => {
    const res = await withJsonValidators(get(), json({ data: { projects: [] } }), "/v1/organizations/org_1/deploy/projects");
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toMatch(/^W\/"[0-9a-f]{32}"$/);
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    expect(res.headers.get("vary")).toBe("Authorization");
    expect(await res.json()).toEqual({ data: { projects: [] } });
  });

  it("answers 304 without a body when If-None-Match names the same bytes, 200 when they changed", async () => {
    const first = await withJsonValidators(get(), json({ a: 1 }), "/v1/x");
    const etag = first.headers.get("etag")!;
    const same = await withJsonValidators(get({ "if-none-match": etag }), json({ a: 1 }), "/v1/x");
    expect(same.status).toBe(304);
    expect(await same.text()).toBe("");
    expect(same.headers.get("etag")).toBe(etag);
    const strong = await withJsonValidators(get({ "if-none-match": `"x", ${etag.slice(2)}` }), json({ a: 1 }), "/v1/x");
    expect(strong.status).toBe(304);
    const changed = await withJsonValidators(get({ "if-none-match": etag }), json({ a: 2 }), "/v1/x");
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({ a: 2 });
  });

  it("another caller's bytes never match: the tag is of what this caller gets now", async () => {
    const a = await withJsonValidators(get(), json({ user: "a" }), "/v1/me");
    const b = await withJsonValidators(get({ "if-none-match": a.headers.get("etag")! }), json({ user: "b" }), "/v1/me");
    expect(b.status).toBe(200);
  });

  it("leaves writes, errors, non-JSON, /api/v1, and responses that already say how to cache alone", async () => {
    const cases: Array<[Request, Response, string]> = [
      [get({}, "POST"), json({}), "/v1/x"],
      [get(), new Response("{}", { status: 404, headers: { "content-type": "application/json" } }), "/v1/x"],
      [get(), new Response("text", { status: 200, headers: { "content-type": "text/plain" } }), "/v1/x"],
      [get(), json({}), "/api/v1/servers"],
      [get(), json({}, { "cache-control": "no-store" }), "/v1/x"],
      [get(), json({}, { "set-cookie": "a=b" }), "/v1/x"],
    ];
    for (const [req, res, path] of cases) {
      const out = await withJsonValidators(req, res, path);
      expect(out).toBe(res);
      expect(out.headers.get("etag")).toBeNull();
    }
  });

  it("appendVary keeps each name once", () => {
    expect(appendVary(null, "Origin")).toBe("Origin");
    expect(appendVary("Authorization", "Origin")).toBe("Authorization, Origin");
    expect(appendVary("origin", "Origin")).toBe("origin");
    expect(appendVary("*", "Origin")).toBe("*");
  });
});
