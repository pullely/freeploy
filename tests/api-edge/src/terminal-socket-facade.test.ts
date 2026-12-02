// The terminal's WebSocket at the edge (DP-192): GET with Upgrade only, from the console's origin, with no session (the
// one-time token in the query is the authentication, which deploy-core-worker redeems); only the upgrade's headers go
// on, and the answer (the 101 with the socket) comes back as it is.
import { isTerminalSocketRoute, handleTerminalSocketRoute } from "@api-edge/terminal-socket-facade";
import type { Env } from "@api-edge/env";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function fakeDeployCore(answer: () => Response = () => new Response("socket", { status: 200 })): { fetcher: Fetcher; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetcher = {
    fetch(input: string, init?: RequestInit): Promise<Response> {
      calls.push({ url: input, init: init ?? {} });
      return Promise.resolve(answer());
    },
  } as unknown as Fetcher;
  return { fetcher, calls };
}

const env = (fetcher?: Fetcher): Env => ({ DEPLOY_CORE_WORKER: fetcher, ENVIRONMENT: "stage" }) as unknown as Env;
const PATH = "/v1/organizations/org_0123/deploy/terminal/ws";
const upgrade = (headers: Record<string, string> = {}, method = "GET") =>
  new Request(`https://api.example${PATH}?server=s1&token=${"a".repeat(64)}`, { method, headers: { upgrade: "websocket", origin: "http://localhost:5173", "sec-websocket-key": "k==", "sec-websocket-version": "13", authorization: "Bearer not-forwarded", cookie: "c=1", ...headers } });

describe("isTerminalSocketRoute", () => {
  it("matches the WebSocket's path only", () => {
    expect(isTerminalSocketRoute(PATH)).toBe(true);
    expect(isTerminalSocketRoute(PATH + "/")).toBe(true);
    for (const p of ["/v1/organizations/org_0123/deploy/servers/s1/terminal", "/v1/organizations/org_0123/deploy/terminal", "/terminal/ws"]) expect(isTerminalSocketRoute(p)).toBe(false);
  });
});

describe("handleTerminalSocketRoute", () => {
  it("passes the upgrade with the query to deploy-core-worker, and its answer back", async () => {
    const { fetcher, calls } = fakeDeployCore();
    const res = await handleTerminalSocketRoute(upgrade(), env(fetcher), "req_1", PATH);
    expect(await res.text()).toBe("socket");
    expect(calls[0]!.url).toBe(`https://deploy-core.internal${PATH}?server=s1&token=${"a".repeat(64)}`);
    const headers = calls[0]!.init.headers as Headers;
    expect(headers.get("upgrade")).toBe("websocket");
    expect(headers.get("sec-websocket-key")).toBe("k==");
    expect(headers.get("x-request-id")).toBe("req_1");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("cookie")).toBeNull();
  });

  it("refuses what is not the console's WebSocket", async () => {
    const { fetcher, calls } = fakeDeployCore();
    expect((await handleTerminalSocketRoute(upgrade({}, "POST"), env(fetcher), "r", PATH)).status).toBe(405);
    expect((await handleTerminalSocketRoute(upgrade({ upgrade: "h2c" }), env(fetcher), "r", PATH)).status).toBe(426);
    expect((await handleTerminalSocketRoute(upgrade({ origin: "https://evil.example" }), env(fetcher), "r", PATH)).status).toBe(403);
    expect((await handleTerminalSocketRoute(upgrade(), env(undefined), "r", PATH)).status).toBe(503);
    expect(calls).toHaveLength(0);
  });
});
