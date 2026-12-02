// DP-210: DeleteServer at the cloud providers — Hetzner, Vultr, DigitalOcean and Hostinger — held to what Coolify's
// own DeleteServer::handle() asks them (fixtures/delete-from-provider/goldens.json): every request (method, URL, the
// token it carries), the error that ends the job, HetznerDeletionFailed, and whether the server goes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cloudDeletionError, cloudDeletionSteps, type CloudDeletion, type CloudProviderName } from "@deploy-core-worker/servers/delete-from-provider";

const dir = join(process.cwd(), "fixtures", "delete-from-provider");

interface Token {
  name: string;
  provider: CloudProviderName;
  token: string;
}
interface Case {
  id: string;
  tokens: Token[];
  server: { hetzner_server_id?: number; vultr_instance_id?: string; digitalocean_droplet_id?: number; hostinger_virtual_machine_id?: number; token?: string; server_metadata?: { transfer?: { status?: string } } };
  http: Array<{ method: string; url: string; sequence: Array<{ status?: number; body?: unknown }> }>;
  args: { hetzner: boolean; vultr: boolean; digitalocean: boolean; hostinger: boolean };
}
interface Golden {
  thrown: string | null;
  requests: Array<{ method: string; url: string; token: string | null; body: string }>;
  notifications: Array<{ class: string; hetznerServerId: number; errorMessage: string }>;
  serverDeleted: boolean;
}

const FILE = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8")) as { defaults: Omit<Case, "id">; cases: Array<Partial<Case> & { id: string }> };
const GOLDENS = JSON.parse(readFileSync(join(dir, "goldens.json"), "utf8")) as Record<string, Golden>;
const CASES: Case[] = FILE.cases.map((c) => ({ ...FILE.defaults, ...c, args: { ...FILE.defaults.args, ...(c.args ?? {}) } }) as Case);

describe("DeleteServer at the cloud providers (goldens)", () => {
  it.each(CASES.map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const golden = GOLDENS[id]!;
    const requests: Golden["requests"] = [];
    const used = new Map<number, number>();
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("Authorization");
      requests.push({ method, url, token: c.tokens.find((t) => auth === `Bearer ${t.token}`)?.name ?? null, body: typeof init?.body === "string" ? init.body : "" });
      const i = c.http.findIndex((a) => a.url === url && a.method === method);
      if (i === -1) return new Response(JSON.stringify({ error: "unexpected" }), { status: 599 });
      const n = (used.get(i) ?? 0) + 1;
      used.set(i, n);
      const r = c.http[i]!.sequence[n - 1] ?? c.http[i]!.sequence.at(-1)!;
      return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;
    const notifications: Golden["notifications"] = [];
    const serverTokenId = c.server.token ? c.tokens.findIndex((t) => t.name === c.server.token) : null;
    const cloud: CloudDeletion = {
      hetzner: c.args.hetzner,
      vultr: c.args.vultr,
      digitalocean: c.args.digitalocean,
      hostinger: c.args.hostinger,
      hetznerServerId: c.server.hetzner_server_id ?? null,
      vultrInstanceId: c.server.vultr_instance_id ?? null,
      digitalOceanDropletId: c.server.digitalocean_droplet_id ?? null,
      hostingerVirtualMachineId: c.server.hostinger_virtual_machine_id ?? null,
      cloudProviderTokenId: serverTokenId,
    };
    const deps = {
      // The token with the server's id and the provider, else the team's first of the provider.
      token: async (provider: CloudProviderName, tokenId: string | number | null) => {
        const byId = tokenId === null ? undefined : c.tokens[Number(tokenId)];
        return (byId && byId.provider === provider ? byId : c.tokens.find((t) => t.provider === provider))?.token ?? null;
      },
      net: { fetch, sleep: async () => undefined },
      notifyHetznerFailed: async (hetznerServerId: number, errorMessage: string) => void notifications.push({ class: "HetznerDeletionFailed", hetznerServerId, errorMessage }),
    };
    // A transferred server: another instance manages its cloud server (the job skips every provider).
    const transferred = c.server.server_metadata?.transfer?.status === "transferred";
    let thrown: string | null = null;
    try {
      for (const step of transferred ? [] : cloudDeletionSteps(cloud, deps)) await step.run();
    } catch (e) {
      thrown = cloudDeletionError(e);
    }
    expect(requests).toEqual(golden.requests);
    expect(thrown).toBe(golden.thrown === null ? null : golden.thrown.slice(golden.thrown.indexOf(": ") + 2));
    expect(notifications).toEqual(golden.notifications);
    // The server's rows go unless a step ended the job.
    expect(thrown === null).toBe(golden.serverDeleted);
  });
});
