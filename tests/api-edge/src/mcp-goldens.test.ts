// freeploy-mcp-server MC2's exit criterion: the `tools/list` goldens match for every tool Freeploy serves, the prompts
// and the resources. fixtures/mcp/goldens.json is what coollabsio/coolify@91b7e3e's own /mcp answered to the list
// methods (fixtures/mcp/emit.php, through its HTTP kernel on PostgreSQL), for tokens of each ability and with and
// without a GitHub App. Each of Freeploy's answers is compared with it: the tools Freeploy serves (api-edge's
// edgeTools()) are the golden's tools of those names, in its order, each entry key for key and value for value — since
// MC3, every tool of the golden. The prompts and resources are compared whole.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { handleMcp } from "@api-edge/mcp/index";
import { edgeTools } from "@api-edge/mcp/registry";
import { memoryLimiterStore } from "@api-edge/api-v1/limiters";
import type { Env } from "@api-edge/env";

interface Golden {
  name: string;
  pages: Array<{ status: number; "content-type": string; text: string }>;
}
interface Cases {
  fixture: { tokens: Array<{ key: string; abilities: string[] }> };
  cases: Array<{ name: string; token: string; method: string; githubApp?: boolean }>;
}

const DIR = resolve(process.cwd(), "fixtures/mcp");
const CASES = JSON.parse(readFileSync(resolve(DIR, "cases.json"), "utf8")) as Cases;
const GOLDENS = (JSON.parse(readFileSync(resolve(DIR, "goldens.json"), "utf8")) as { cases: Golden[] }).cases;

const ORG = "org_" + "0".repeat(31) + "1";
const USER = "usr_" + "0".repeat(31) + "7";

function fetcher(handler: (req: Request) => Response | Promise<Response>): Fetcher {
  return { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) } as unknown as Fetcher;
}

/** The fixture's owner: every token of hers reads sensitive data when it holds root or read:sensitive. */
function post(abilities: string[], githubApp: boolean, payload: unknown): Promise<Response> {
  const env = {
    ENVIRONMENT: "test",
    IDENTITY_WORKER: fetcher(
      () =>
        Response.json({
          data: { status: "ok", tokenNumber: 5, orgId: ORG, userId: USER, abilities, canReadSensitive: abilities.includes("root") || abilities.includes("read:sensitive"), mcpEnabled: true },
        }),
    ),
    DEPLOY_CORE_WORKER: fetcher((req) =>
      new URL(req.url).pathname === "/v1/internal/mcp/enabled" ? Response.json({ enabled: true, github_app_exists: githubApp }) : new Response(null, { status: 204 }),
    ),
  } as unknown as Env;
  const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream", "cf-connecting-ip": "127.0.0.1", authorization: "Bearer 1|t" });
  return handleMcp(new Request("https://api.freeploy.io/mcp", { method: "POST", headers, body: JSON.stringify(payload) }), env, "req_test", { limiter: memoryLimiterStore(), now: () => 1767225600 });
}

const served = new Set(Object.keys(edgeTools()));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const resultsOf = (g: Golden) => g.pages.map((p) => (JSON.parse(p.text) as { result: Record<string, any> }).result);

describe("the list methods against Coolify's goldens (fixtures/mcp)", () => {
  it("has a golden for every case, each answered in one page", () => {
    expect(GOLDENS.map((g) => g.name)).toEqual(CASES.cases.map((c) => c.name));
    for (const g of GOLDENS) expect(g.pages.map((p) => [p.status, p["content-type"]])).toEqual([[200, "application/json"]]);
  });

  for (const c of CASES.cases) {
    it(c.name, async () => {
      const golden = GOLDENS.find((g) => g.name === c.name)!;
      const [expected] = resultsOf(golden);
      const abilities = CASES.fixture.tokens.find((t) => t.key === c.token)!.abilities;
      const res = await post(abilities, c.githubApp === true, { jsonrpc: "2.0", id: 1, method: c.method, params: {} });
      expect(res.status).toBe(200);
      const got = (JSON.parse(await res.text()) as { result: Record<string, unknown> }).result;
      if (c.method === "tools/list") {
        const tools = (expected!.tools as Array<{ name: string }>).filter((t) => served.has(t.name));
        // Key order too: the entries as JSON text.
        expect((got.tools as unknown[]).map((t) => JSON.stringify(t))).toEqual(tools.map((t) => JSON.stringify(t)));
        expect(got.nextCursor).toBeUndefined();
      } else {
        expect(JSON.stringify(got)).toBe(JSON.stringify(expected));
      }
    });
  }

  it("serves exactly the tools Coolify lists to a root token with a GitHub App: all of CoolifyServer::TOOLS (MC3)", () => {
    const [root] = resultsOf(GOLDENS.find((g) => g.name === "tools/list: root, with a GitHub App")!);
    const names = (root!.tools as Array<{ name: string }>).map((t) => t.name);
    expect([...served].sort()).toEqual([...names].sort());
    expect(names).toHaveLength(83);
  });
});
