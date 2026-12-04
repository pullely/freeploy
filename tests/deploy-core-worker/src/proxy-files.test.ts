// DP-209: the proxy once it runs — the default redirect, the maintenance pages, the dynamic configuration, the
// ProxyStatusChanged listener, the Traefik version check and the proxy page's dynamic configuration files — held to
// what Coolify's own PHP runs over SSH (fixtures/proxy-files/goldens.json): every batch's script and every upload's
// path and content, byte for byte, over a fake SSH executor that answers what each case scripts; the server's proxy
// and Traefik fields afterwards, the notifications and the toasts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import type { ServerSsh } from "@deploy-core-worker/servers/connection";
import { proxyJobOps, type ProxyServer, type ProxyStore } from "@deploy-core-worker/servers/proxy";
import {
  afterProxyRunning,
  applicationMaintenance,
  checkTraefikVersionForServer,
  deleteDynamicConfiguration,
  loadDynamicConfigurations,
  readByProxy,
  saveDynamicConfiguration,
  serviceMaintenance,
  setupDefaultRedirect,
  setupDynamicProxyConfiguration,
  setupMaintenancePages,
  DYNAMIC_CONFIGURATION_MESSAGES,
  type MaintenanceResource,
  type ProxyFilesDeps,
  type TraefikOutdated,
} from "@deploy-core-worker/servers/proxy-files";
import { DEFAULT_MAINTENANCE_PAGE, DEFAULT_PROXY_ERROR_PAGE } from "@deploy-core-worker/servers/proxy-pages";

const dir = join(process.cwd(), "fixtures", "proxy-files");

interface Rule {
  match: string;
  output?: string;
  errorOutput?: string;
  exitCode?: number;
  outputRepeat?: [string, number];
}
interface ResourceCase {
  kind: "application" | "service";
  uuid: string;
  fqdn?: string;
  build_pack?: string;
  docker_compose_domains?: string;
  custom_labels?: string;
  is_maintenance_enabled?: boolean;
  maintenance_page?: string;
  is_force_https_enabled?: boolean;
  is_container_label_readonly_enabled?: boolean;
  apps?: Array<{ fqdn: string; is_force_https_enabled?: boolean }>;
}
interface ServerCase {
  user: string;
  proxy: Record<string, unknown>;
  proxy_error_page: string | null;
  settings: Record<string, unknown>;
  detected_traefik_version?: string | null;
  traefik_outdated_info?: Record<string, unknown> | null;
}
interface RunCase {
  id: string;
  call: string;
  server: ServerCase;
  servers?: Array<Partial<ServerCase>>;
  resources: ResourceCase[];
  responses: Rule[];
  args: { fileName?: string; value?: string; newFile?: boolean };
  canUpdate?: boolean;
}
interface Golden {
  thrown?: string;
  processes: Array<{ script?: string; upload?: string; content?: string }>;
  value?: unknown;
  events?: unknown[][];
  servers: Array<{ proxy: Record<string, unknown>; detected_traefik_version: string | null; traefik_outdated_info: Record<string, unknown> | null }>;
  notifications: Array<{ class: string; servers: Array<{ uuid: string; outdatedInfo: unknown }> }>;
  jobs: string[];
}

const FILE = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8")) as { defaults: Omit<RunCase, "id" | "call">; runs: Array<Partial<RunCase> & { id: string; call: string }> };
const GOLDENS = JSON.parse(readFileSync(join(dir, "goldens.json"), "utf8")) as { pages: { error: string; maintenance: string }; runs: Record<string, Golden> };

function merged<T>(base: T, over: unknown): T {
  if (!over || typeof over !== "object" || Array.isArray(over)) return (over ?? base) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) {
    const b = out[k];
    out[k] = v && typeof v === "object" && !Array.isArray(v) && b && typeof b === "object" && !Array.isArray(b) ? merged(b, v) : v;
  }
  return out as T;
}
const CASES: RunCase[] = FILE.runs.map((r) => merged(FILE.defaults as RunCase, r));

/** Freeploy's footer on Coolify's pages (servers/proxy-pages.ts). */
const LOGO = /\n {8}<svg viewBox="0 0 352 352"[^\n]*<\/svg>/;
const rebrand = (html: string) => html.replace(LOGO, "").replace('<a href="https://coolify.io" rel="noopener noreferrer">Coolify</a>', '<a href="https://freeploy.io" rel="noopener noreferrer">Freeploy</a>');

/** maintenanceResources() of a case: its resources in maintenance, the applications first. */
function resourcesOf(c: RunCase): MaintenanceResource[] {
  const enabled = c.resources.filter((r) => r.is_maintenance_enabled ?? true);
  const apps = enabled.filter((r) => r.kind === "application");
  const services = enabled.filter((r) => r.kind === "service");
  return [
    ...apps.map((r) =>
      applicationMaintenance({
        uuid: r.uuid,
        build_pack: r.build_pack ?? "nixpacks",
        fqdn: r.fqdn ?? null,
        docker_compose_domains: r.docker_compose_domains ?? null,
        custom_labels: r.custom_labels ?? null,
        maintenance_page: r.maintenance_page ?? null,
        is_force_https_enabled: r.is_force_https_enabled ?? false,
        is_container_label_readonly_enabled: r.is_container_label_readonly_enabled ?? true,
      }),
    ),
    ...services.map((r) => serviceMaintenance({ uuid: r.uuid, maintenance_page: r.maintenance_page ?? null }, (r.apps ?? []).map((a) => ({ fqdn: a.fqdn, is_force_https_enabled: a.is_force_https_enabled ?? false })))),
  ];
}

interface World {
  deps: ProxyFilesDeps;
  processes: Golden["processes"];
  server: ProxyServer;
  traefik: { detected: string | null; outdated: Record<string, unknown> | null };
}

/** The fake server: what each case's responses answer (the first rule that matches, as emit.php's). */
function world(c: RunCase, s: ServerCase = c.server, n = 1): World {
  const processes: Golden["processes"] = [];
  const fetcher: ExecutorFetch = async (path, init) => {
    const body = JSON.parse(init.body) as { commands?: string[]; path?: string; contentBase64?: string };
    if (path === "/upload") {
      const bin = atob(body.contentBase64!);
      processes.push({ upload: body.path!, content: new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))) });
      return new Response(JSON.stringify({ exit: 0 }), { headers: { "content-type": "application/json" } });
    }
    const script = body.commands!.join("\n");
    processes.push({ script });
    const rule = c.responses.find((r) => script.includes(r.match));
    const out = rule?.outputRepeat ? rule.outputRepeat[0].repeat(rule.outputRepeat[1]) : (rule?.output ?? "");
    const events: unknown[] = [];
    for (const line of out.split("\n").filter((l) => l !== "")) events.push({ t: "out", line });
    for (const line of (rule?.errorOutput ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "err", line });
    events.push({ t: "exit", code: rule?.exitCode ?? 0 });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  const settings = s.settings;
  const server: ProxyServer = {
    id: n,
    uuid: `s${n}parityserveruuid00000${n}`,
    user: s.user,
    proxy: { ...s.proxy },
    functional: true,
    swarm: settings.is_swarm_manager === true || settings.is_swarm_worker === true,
    swarmManager: settings.is_swarm_manager === true,
    buildServer: false,
    cloudflareTunnel: false,
    trafficAnalytics: false,
    dockerVersion: null,
    destinationNetworks: ["coolify"],
    proxyErrorPage: s.proxy_error_page,
    // The column's default.
    traefikCertificateResolver: "traefik_certificate_resolver" in settings ? (settings.traefik_certificate_resolver as string) : "letsencrypt",
  };
  const ssh = {
    fetcher,
    store: { load: async () => ({ row: { is_ssh_host_key_check_disabled: false, is_ssh_host_key_check_enforced: false }, conn: { host: "203.0.113.11", port: 22, user: s.user, privateKey: "k", hostKey: "" } }) },
  } as unknown as ServerSsh;
  const store: ProxyStore = {
    load: async () => ({ ...server, proxy: { ...server.proxy } }),
    saveProxy: async (proxy) => void (server.proxy = { ...proxy }),
    networkSources: async () => ({ services: [], composeApplications: [], composePreviews: [] }),
  };
  return {
    deps: { ssh, store, maintenanceResources: async () => resourcesOf(c), randomHex: () => "X" },
    processes,
    server,
    traefik: { detected: s.detected_traefik_version ?? null, outdated: s.traefik_outdated_info ?? null },
  };
}

const NOW = new Date("2026-11-20T10:11:12Z");

function traefikStore(w: World) {
  return {
    load: async () => ({ uuid: w.server.uuid, name: "parity-server-1", detected: w.traefik.detected, outdated: w.traefik.outdated }),
    save: async (changes: { detected_traefik_version?: string | null; traefik_outdated_info?: TraefikOutdated | null }) => {
      if ("detected_traefik_version" in changes) w.traefik.detected = changes.detected_traefik_version ?? null;
      if ("traefik_outdated_info" in changes) w.traefik.outdated = (changes.traefik_outdated_info as unknown as Record<string, unknown>) ?? null;
    },
  };
}

/** What a golden's processes are compared by: the script, or the upload's path and content. */
const shape = (processes: Golden["processes"]) => processes.map((p) => (p.upload !== undefined ? { upload: p.upload, content: rebrand(p.content!) } : { script: p.script }));

describe("the proxy's pages", () => {
  it("are Coolify's error and maintenance pages with Freeploy's footer", () => {
    expect(DEFAULT_PROXY_ERROR_PAGE).toBe(rebrand(GOLDENS.pages.error));
    expect(DEFAULT_MAINTENANCE_PAGE).toBe(rebrand(GOLDENS.pages.maintenance));
    expect(DEFAULT_PROXY_ERROR_PAGE).not.toContain("coolify.io");
  });
});

describe("Coolify's proxy files over SSH (goldens)", () => {
  it.each(CASES.filter((c) => c.call !== "traefikJob").map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const golden = GOLDENS.runs[id]!;
    const w = world(c);
    const notifications: Golden["notifications"] = [];
    const jobs: string[] = [];
    let thrown: string | undefined;
    let error: string | undefined;
    let value: unknown;
    try {
      switch (c.call) {
        case "setupDefaultRedirect":
          await setupDefaultRedirect(w.deps);
          break;
        case "setupMaintenancePages":
          await setupMaintenancePages(w.deps);
          break;
        case "setupDynamicProxyConfiguration":
          await setupDynamicProxyConfiguration(w.deps);
          break;
        case "listener": {
          // The proxy job's ProxyStatusChanged step, with DP-209's files as its hook.
          const ops = proxyJobOps(async () => w.deps, { afterRunning: () => afterProxyRunning(w.deps) });
          if ((await ops.statusChanged()) === true) jobs.push(`CheckTraefikVersionForServerJob:${w.server.uuid}`);
          break;
        }
        case "traefikCheck":
          await checkTraefikVersionForServer(
            w.deps,
            traefikStore(w),
            async (server) => void notifications.push({ class: "TraefikVersionOutdated", servers: [{ uuid: server.uuid, outdatedInfo: server.outdatedInfo }] }),
            undefined,
            () => NOW,
          );
          break;
        case "dynamicLoad": {
          const loaded = await loadDynamicConfigurations(w.deps, c.canUpdate ?? true);
          value = loaded;
          break;
        }
        case "dynamicSave":
          value = await saveDynamicConfiguration(w.deps, { fileName: c.args.fileName!, value: c.args.value!, newFile: c.args.newFile! });
          break;
        case "dynamicDelete":
          await deleteDynamicConfiguration(w.deps, c.args.fileName!);
          break;
        default:
          throw new Error(c.call);
      }
    } catch (e) {
      if (c.call.startsWith("dynamic")) error = e instanceof Error ? e.message : String(e);
      else thrown = e instanceof Error ? e.message : String(e);
    }
    expect(thrown).toBe(golden.thrown);
    expect(shape(w.processes)).toEqual(shape(golden.processes));
    expect(w.server.proxy).toEqual(golden.servers[0]!.proxy);
    expect({ detected: w.traefik.detected, outdated: w.traefik.outdated }).toEqual({ detected: golden.servers[0]!.detected_traefik_version, outdated: golden.servers[0]!.traefik_outdated_info });
    expect(notifications).toEqual(golden.notifications);
    expect(jobs).toEqual(golden.jobs);

    // The Livewire components' toasts and state.
    const events = golden.events ?? [];
    const goldenError = events.find((e) => e[0] === "error")?.[1];
    if (c.call.startsWith("dynamic")) expect(error).toBe(goldenError);
    if (c.call === "dynamicLoad" && !error) {
      const loaded = value as Awaited<ReturnType<typeof loadDynamicConfigurations>>;
      const expected = Array.isArray(golden.value) ? {} : (golden.value as Record<string, unknown>);
      expect(loaded.contents.map(([k]) => k)).toEqual(Object.keys(expected));
      expect(Object.fromEntries(loaded.contents)).toEqual(expected);
      expect(loaded.warning).toBe((events.find((e) => e[0] === "warning")?.[1] as string | undefined) ?? null);
      // The success toast only when the contents were read.
      expect(events.some((e) => e[0] === "success" && e[1] === DYNAMIC_CONFIGURATION_MESSAGES.loaded)).toBe(c.canUpdate ?? true);
    }
    if (c.call === "dynamicSave" && !error) {
      expect(value).toEqual(golden.value);
      expect(events).toContainEqual(["success", DYNAMIC_CONFIGURATION_MESSAGES.saved]);
    }
    if (c.call === "dynamicDelete" && !error) expect(events).toContainEqual(["success", DYNAMIC_CONFIGURATION_MESSAGES.deleted]);
  });
});

describe("DP-304: the dynamic configurations of the server's proxy only", () => {
  const listing = async (type: string): Promise<string[]> => {
    const c = merged(FILE.defaults as RunCase, {
      id: "dp304",
      call: "dynamicLoad",
      server: { proxy: { type } },
      responses: [
        { match: "ls -1", output: "Caddyfile\ncoolify.caddy\ndefault_redirect_503.yaml\nmy.yml\nrules.toml\nsite.caddy\nnotes.txt\n" },
        { match: "head -c", output: "x" },
      ],
    });
    const loaded = await loadDynamicConfigurations(world(c).deps, true);
    return loaded.contents.map(([k]) => k.replaceAll("|", "."));
  };

  it("lists Traefik's yaml and toml files on a Traefik server, not the Caddyfile StartProxy writes for every proxy", async () => {
    expect(await listing("TRAEFIK")).toEqual(["default_redirect_503.yaml", "my.yml", "rules.toml"]);
    expect(readByProxy("TRAEFIK", "Caddyfile")).toBe(false);
  });

  it("lists the Caddyfile and the *.caddy files on a Caddy server, not files left from Traefik", async () => {
    expect(await listing("CADDY")).toEqual(["Caddyfile", "coolify.caddy", "site.caddy"]);
    expect(readByProxy("CADDY", "default_redirect_503.yaml")).toBe(false);
  });
});
