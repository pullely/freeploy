// A clone's volume data (DP-173): VolumeCloneJob's target volume command held to Coolify's PHP
// (fixtures/volume-clone/goldens.json), and the Workflow job — the copy on one server, the copy across servers through
// the Workflow in pieces with the archive's checksum, the clone directories removed, the plain local target remembered,
// a failed copy told to the team — over the API fixture's database and fake SSH sessions; and where a clone queues it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { insertServer, withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import type { NotificationInput } from "@deploy-core-worker/notifications/payloads";
import {
  createTargetVolumeCommand,
  isBindVolume,
  isVolumeCloneJob,
  runVolumeCloneJob,
  volumeConfigurationFrom,
  dispatchVolumeCloneJob,
  VOLUME_CLONE_MESSAGES,
  type VolumeClonePlan,
} from "@deploy-core-worker/deployments/volume-clone-job";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const fixtureFile = (name: string) => JSON.parse(readFileSync(join(process.cwd(), "fixtures", "volume-clone", name), "utf8"));
const CASES = fixtureFile("cases.json") as Array<{ id: string; target: string; driver: string; options: Record<string, string>; owner: string | null; project: string | null }>;
const GOLDENS = fixtureFile("goldens.json") as Record<string, { command: string; bind: boolean }>;

describe("VolumeCloneJob's target volume (Coolify's PHP)", () => {
  it.each(CASES.map((c) => [c.id, c] as const))("%s", (id, c) => {
    const configuration = { driver: c.driver, options: c.options };
    expect(createTargetVolumeCommand(configuration, c.target, c.owner === null ? null : c.project)).toBe(GOLDENS[id]!.command);
    expect(isBindVolume(configuration)).toBe(GOLDENS[id]!.bind);
  });
  it("reads the source's driver and options, local without a volume", () => {
    expect(volumeConfigurationFrom("[]")).toEqual({ driver: "local", options: {} });
    expect(volumeConfigurationFrom("not json")).toEqual({ driver: "local", options: {} });
    expect(volumeConfigurationFrom('[{"Driver":"local","Options":{"type":"nfs","":"x","n":3,"o":null}}]')).toEqual({ driver: "local", options: { type: "nfs", n: "3" } });
  });
});

describe("dispatch", () => {
  it("queues an instance of the deployment Workflow, nothing without volumes", async () => {
    const created: Array<{ id: string; params: unknown }> = [];
    const env = { DEPLOYMENT_WORKFLOW: { create: async (o: { id: string; params: unknown }) => void created.push(o) } };
    const plan: VolumeClonePlan = { source: { kind: "database", id: "1", uuid: "db1", name: "pg", serverId: "1", wasRunning: false }, volumes: [] };
    await dispatchVolumeCloneJob(env, "org", plan);
    expect(created).toEqual([]);
    await dispatchVolumeCloneJob(env, "org", { ...plan, volumes: [{ source: "a", target: "b", targetServerId: "1", project: "c" }] }, new Date(0));
    expect(created).toEqual([{ id: "volume-clone-db1-0", params: { orgId: "org", volumeClone: { ...plan, volumes: [{ source: "a", target: "b", targetServerId: "1", project: "c" }] } } }]);
    expect(isVolumeCloneJob(created[0]!.params as object)).toBe(true);
    expect(isVolumeCloneJob({ orgId: "o", deploymentUuid: "d" })).toBe(false);
  });
});

interface Rule {
  match: string;
  output?: string | (() => string);
  exitCode?: number;
}

function fakeServer(rules: Rule[]) {
  const scripts: string[] = [];
  const uploads: Array<{ path: string; bytes: Buffer }> = [];
  const fetch: ExecutorFetch = async (path, init) => {
    const body = JSON.parse(init.body) as { commands?: string[]; path?: string; contentBase64?: string };
    if (path === "/upload") {
      uploads.push({ path: body.path!, bytes: Buffer.from(body.contentBase64!, "base64") });
      return Response.json({ exit: 0 });
    }
    const script = body.commands!.join("\n");
    scripts.push(script);
    const rule = rules.find((r) => script.includes(r.match)) ?? { match: "" };
    const output = typeof rule.output === "function" ? rule.output() : (rule.output ?? "");
    const events: unknown[] = [];
    if (output) for (const line of output.split("\n")) events.push({ t: "out", line });
    events.push(rule.exitCode ? { t: "err", line: "boom" } : null, { t: "exit", code: rule.exitCode ?? 0 });
    return new Response(events.filter(Boolean).map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  return { fetch, scripts, uploads };
}

describe("the job over the fixture's database", () => {
  let fixture: FixtureDatabase;
  beforeAll(async () => {
    fixture = await fixtureDatabase();
  }, 120_000);
  afterAll(async () => fixture?.pg.close());

  const ORG = ORG_UUID[1]!;
  const SERVER = "s1parityserveruuid000001";
  const OTHER = "s9secondserveruuid000009";

  async function world(db: TransactionalSqlExecutor, targets: string[]): Promise<string> {
    return withOrg(db, ORG, async (tx) => {
      const other = await insertServer(tx, { orgId: ORG, uuid: OTHER, name: "second", description: null, ip: "203.0.113.99", user: "root", port: 22, privateKeyId: 1, proxy: {}, serverRole: "both", imageScanEnabled: false, defaultDestinationUuid: "d9secondserverdest000009" });
      for (const name of targets) {
        await tx.execute("INSERT INTO deploy.local_persistent_volumes (uuid, name, mount_path, resource_type, resource_id, org_id) VALUES ($1, $1, '/data', 'App\\Models\\Application', 2, $2)", [name, ORG]);
      }
      return String(other.id);
    });
  }

  function harness(db: TransactionalSqlExecutor, servers: Record<string, ReturnType<typeof fakeServer>>) {
    const names: string[] = [];
    const notified: NotificationInput[] = [];
    const steps = {
      do: async (name: string, fn: () => Promise<string>) => {
        if (names.includes(name)) throw new Error(`step ${name} twice`);
        names.push(name);
        const answer = await fn();
        // A step's answer is the Workflow's state: never a key.
        expect(answer).not.toContain("PRIVATE KEY");
        return answer;
      },
      sleep: async () => undefined,
    };
    const deps = {
      db: () => ({ ...db, dispose: async () => undefined }) as never,
      executorFetch: (uuid: string) => servers[uuid]!.fetch,
      secret: TEST_KEK,
      dispatch: async () => undefined,
      notify: async (_org: string, n: NotificationInput) => void notified.push(n),
    };
    return { steps, deps, names, notified };
  }

  it("copies on one server: the source's configuration, the target created with Compose's labels, cp -a; a plain local target remembered", async () => {
    await fixture.inCase(async (db) => {
      await world(db, ["clone1-data"]);
      const server = fakeServer([{ match: "docker volume inspect", output: '[{"Driver":"local","Options":null}]' }]);
      const h = harness(db, { [SERVER]: server });
      const plan: VolumeClonePlan = { source: { kind: "application", id: "1", uuid: "src1", name: "web", serverId: "1", wasRunning: false }, volumes: [{ source: "src1-data", target: "clone1-data", targetServerId: "1", project: "clone1" }] };
      expect(await runVolumeCloneJob(h.steps, h.deps, { orgId: ORG, volumeClone: plan })).toEqual({ error: null });
      expect(server.scripts).toEqual([
        "docker volume inspect 'src1-data' 2>/dev/null || echo '[]'",
        `sh -c 'docker volume create --label '\\''com.docker.compose.project=clone1'\\'' --label '\\''com.docker.compose.volume=clone1-data'\\'' '\\''clone1-data'\\'''\ndocker run --rm -v 'src1-data':/source -v 'clone1-data':/target alpine sh -c 'cp -a /source/. /target/'`,
      ]);
      const r = await withOrg(db, ORG, (tx) => tx.execute<{ v: boolean }>("SELECT ignores_compose_driver_options AS v FROM deploy.local_persistent_volumes WHERE name = 'clone1-data'"));
      expect(r.rows[0]!.v).toBe(true);
    });
  });

  it("copies across servers through the Workflow: archive, pieces, checksum, extract, both directories removed", async () => {
    await fixture.inCase(async (db) => {
      const otherId = await world(db, ["clone2-data"]);
      const archive = Buffer.from("not really a tar.gz, but bytes all the same");
      const sha = createHash("sha256").update(archive).digest("hex");
      const source = fakeServer([
        { match: "docker volume inspect", output: '[{"Driver":"local","Options":{"type":"nfs","o":"addr=10.0.0.5"}}]' },
        { match: "stat -c %s", output: `${archive.length}\n${sha}` },
        { match: "dd if=", output: archive.toString("base64") },
      ]);
      const target = fakeServer([{ match: "stat -c %s", output: `${archive.length}\n${sha}` }]);
      const h = harness(db, { [SERVER]: source, [OTHER]: target });
      const plan: VolumeClonePlan = { source: { kind: "database", id: "1", uuid: "src2", name: "pg", serverId: "1", wasRunning: false }, volumes: [{ source: "src2-data", target: "clone2-data", targetServerId: otherId, project: "clone2" }] };
      expect(await runVolumeCloneJob(h.steps, h.deps, { orgId: ORG, volumeClone: plan })).toEqual({ error: null });
      expect(source.scripts).toEqual([
        "docker volume inspect 'src2-data' 2>/dev/null || echo '[]'",
        "mkdir -p '/data/coolify/clone/src2-data'\nchmod 777 '/data/coolify/clone/src2-data'",
        "docker run --rm -v 'src2-data':/source -v '/data/coolify/clone/src2-data':/clone alpine sh -c 'cd /source && tar czf /clone/volume-data.tar.gz .'",
        "stat -c %s '/data/coolify/clone/src2-data/volume-data.tar.gz' && sha256sum '/data/coolify/clone/src2-data/volume-data.tar.gz' | cut -d' ' -f1",
        "dd if='/data/coolify/clone/src2-data/volume-data.tar.gz' bs=4194304 skip=0 count=1 2>/dev/null | base64 -w0",
        "rm -rf '/data/coolify/clone/src2-data'",
      ]);
      expect(target.uploads).toEqual([{ path: "/data/coolify/clone/clone2-data/piece", bytes: archive }]);
      expect(target.scripts[0]).toBe("mkdir -p '/data/coolify/clone/clone2-data'\nchmod 777 '/data/coolify/clone/clone2-data'\nrm -f '/data/coolify/clone/clone2-data/volume-data.tar.gz'");
      expect(target.scripts[1]).toBe("cat '/data/coolify/clone/clone2-data/piece' >> '/data/coolify/clone/clone2-data/volume-data.tar.gz' && rm -f '/data/coolify/clone/clone2-data/piece'");
      expect(target.scripts[3]).toContain("docker volume create --opt '\\''type=nfs'\\'' --opt '\\''o=addr=10.0.0.5'\\''");
      expect(target.scripts[3]).toContain("docker run --rm -v 'clone2-data':/target -v '/data/coolify/clone/clone2-data':/clone alpine sh -c 'cd /target && tar xzf /clone/volume-data.tar.gz'");
      expect(target.scripts[4]).toBe("rm -rf '/data/coolify/clone/clone2-data'");
      // Driver options: the volume's Compose declaration keeps them.
      const r = await withOrg(db, ORG, (tx) => tx.execute<{ v: boolean }>("SELECT ignores_compose_driver_options AS v FROM deploy.local_persistent_volumes WHERE name = 'clone2-data'"));
      expect(r.rows[0]!.v).toBe(false);
    });
  });

  it("a checksum that differs fails the copy: the team is told, the directories removed", async () => {
    await fixture.inCase(async (db) => {
      const otherId = await world(db, ["clone3-data"]);
      const source = fakeServer([
        { match: "stat -c %s", output: "4\naaaa" },
        { match: "dd if=", output: Buffer.from("abcd").toString("base64") },
      ]);
      const target = fakeServer([{ match: "stat -c %s", output: "4\nbbbb" }]);
      const h = harness(db, { [SERVER]: source, [OTHER]: target });
      const plan: VolumeClonePlan = { source: { kind: "service", id: "1", uuid: "src3", name: "svc", serverId: "1", wasRunning: false }, volumes: [{ source: "src3-data", target: "clone3-data", targetServerId: otherId, project: "clone3" }] };
      expect(await runVolumeCloneJob(h.steps, h.deps, { orgId: ORG, volumeClone: plan })).toEqual({ error: VOLUME_CLONE_MESSAGES.checksum });
      expect(h.notified).toEqual([
        { class: "GeneralNotification", input: { success: false, message: `Copying the volume data of 'svc' to its clone failed. The clone may have no or partial data. Error: ${VOLUME_CLONE_MESSAGES.checksum}` } },
      ]);
      expect(source.scripts.at(-1)).toBe("rm -rf '/data/coolify/clone/src3-data'");
      expect(target.scripts.at(-1)).toBe("rm -rf '/data/coolify/clone/clone3-data'");
      expect(target.scripts.join("\n")).not.toContain("tar xzf");
    });
  });

  it("waits for the clone's rows, and gives up when they never come", async () => {
    await fixture.inCase(async (db) => {
      const h = harness(db, {});
      const plan: VolumeClonePlan = { source: { kind: "database", id: "1", uuid: "src4", name: "pg", serverId: "1", wasRunning: true }, volumes: [{ source: "a", target: "never-there", targetServerId: "1", project: null }] };
      expect(await runVolumeCloneJob(h.steps, h.deps, { orgId: ORG, volumeClone: plan })).toEqual({ error: VOLUME_CLONE_MESSAGES.rowsMissing });
      expect(h.names.filter((n) => n.startsWith("volume clone rows "))).toHaveLength(6);
    });
  });
});
