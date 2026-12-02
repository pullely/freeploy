// DP-237: the server Workflow's package jobs in Freeploy's database (PGlite with every deploy migration, row-level
// security on): ServerPatchCheckJob (WithoutOverlapping, the saved check, the running mark, ServerPatchCheck) and the
// package update's remote_process() with FinishServerPackagesUpdate (the activity, the marks, the follow-up check and
// host scan), over a fake SSH executor.
import "@deploy-core-worker/router";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { withOrg } from "@saas/db/deploy";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import {
  packagesUpdateKey,
  packagesUpdateRunningKey,
  patchCheck,
  patchCheckRunningKey,
  runPackagesUpdateJob,
  runPatchCheckJob,
  type PackageJobDeps,
} from "@deploy-core-worker/servers/package-update-jobs";
import type { NotificationInput } from "@deploy-core-worker/notifications/payloads";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const SERVER = "s1parityserveruuid000001";

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const q = (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

async function server(db: TransactionalSqlExecutor, settings = "is_reachable = true, is_usable = true, force_disabled = false"): Promise<string> {
  const id = String((await q(db, "SELECT id::text AS id FROM deploy.servers WHERE uuid = $1", [SERVER]))[0]!.id);
  await q(db, `UPDATE deploy.server_settings SET ${settings} WHERE server_id = $1`, [id]);
  return id;
}
const cache = async (db: TransactionalSqlExecutor, key: string) => (await q(db, "SELECT value FROM deploy.image_scan_cache WHERE key = $1 AND expires_at > now()", [key]))[0]?.value ?? null;

const APT_LIST = "Listing... Done\nopenssl/noble-security 3.0.2 amd64 [upgradable from: 3.0.1]";

/** A server that answers each batch by what it runs; the scripts recorded. */
function fakeServer(over: (script: string) => { out?: string; err?: string; exit?: number } | undefined = () => undefined) {
  const scripts: string[] = [];
  const fetch: ExecutorFetch = async (_path, init) => {
    const script = (JSON.parse(init.body) as { commands: string[] }).commands.join("\n");
    scripts.push(script);
    const a = over(script) ?? (script === "ls /" ? { out: "bin" } : script === "cat /etc/os-release" ? { out: "ID=ubuntu" } : script.includes("apt list --upgradable") ? { out: APT_LIST } : {});
    const events = [...(a.out ?? "").split("\n").filter(Boolean).map((line) => ({ t: "out", line })), ...(a.err ?? "").split("\n").filter(Boolean).map((line) => ({ t: "err", line })), { t: "exit", code: a.exit ?? 0 }];
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", { status: 200 });
  };
  return { scripts, fetch };
}

function depsOf(db: TransactionalSqlExecutor, fetch: ExecutorFetch) {
  const notified: NotificationInput[] = [];
  const created: Array<{ id: string; params: Record<string, unknown> }> = [];
  const deps: PackageJobDeps = {
    db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
    executorFetch: () => fetch,
    secret: TEST_KEK,
    workflow: { create: async (o) => void created.push(o as unknown as { id: string; params: Record<string, unknown> }) },
    notify: async (_org, input) => void notified.push(input),
  };
  const steps = { names: [] as string[], do: async (name: string, fn: () => Promise<string>) => (steps.names.push(name), fn()), sleep: async (name: string) => void steps.names.push(`sleep ${name}`) };
  return { deps, notified, created, steps };
}

describe("ServerPatchCheckJob", () => {
  it("a scheduled check saves the result, notifies the updates and forgets the running mark", async () => {
    await fixture.inCase(async (db) => {
      const id = await server(db);
      await q(db, "INSERT INTO deploy.image_scan_cache (org_id, key, value, expires_at) VALUES (deploy.current_org(), $1, 'true', now() + interval '15 minutes')", [patchCheckRunningKey(SERVER)]);
      const s = fakeServer();
      const { deps, notified } = depsOf(db, s.fetch);
      expect(await patchCheck(deps, { kind: "patch-check", orgId: ORG, serverId: id, manual: false })).toBe("checked");
      const row = (await q(db, "SELECT patch_check_result, patch_check_error, patch_checked_at FROM deploy.server_settings WHERE server_id = $1", [id]))[0]!;
      expect(row.patch_check_result).toMatchObject({ total_updates: 1, updates: [{ package: "openssl", security: true, risk: null }], security_updates: 1, osId: "ubuntu", package_manager: "apt" });
      expect([row.patch_check_error, row.patch_checked_at !== null]).toEqual([null, true]);
      expect(notified).toEqual([{ class: "ServerPatchCheck", input: { server: { uuid: SERVER, name: expect.any(String) }, patchData: row.patch_check_result } }]);
      expect(await cache(db, patchCheckRunningKey(SERVER))).toBeNull();
      expect(s.scripts.slice(0, 3)).toEqual(["ls /", "cat /etc/os-release", "apt-get update -qq"]);
      // A manual check sends no "updates available".
      const manual = depsOf(db, fakeServer().fetch);
      await patchCheck(manual.deps, { kind: "patch-check", orgId: ORG, serverId: id, manual: true });
      expect(manual.notified).toEqual([]);
    });
  });

  it("an error is saved with the osId only, and notified once; a manual check of a server that is not functional stores []", async () => {
    await fixture.inCase(async (db) => {
      const id = await server(db);
      const failing = fakeServer((script) => (script === "apt-get update -qq" ? { err: "E: lock", exit: 100 } : undefined));
      const first = depsOf(db, failing.fetch);
      await patchCheck(first.deps, { kind: "patch-check", orgId: ORG, serverId: id, manual: false });
      expect((await q(db, "SELECT patch_check_result::text AS r, patch_check_error FROM deploy.server_settings WHERE server_id = $1", [id]))[0]).toEqual({ r: '{"osId":"ubuntu","package_manager":"apt"}', patch_check_error: "E: lock" });
      expect(first.notified).toHaveLength(1);
      const again = depsOf(db, failing.fetch);
      await patchCheck(again.deps, { kind: "patch-check", orgId: ORG, serverId: id, manual: false });
      expect(again.notified).toEqual([]);
      await server(db, "is_reachable = false");
      const down = depsOf(db, fakeServer().fetch);
      expect(await patchCheck(down.deps, { kind: "patch-check", orgId: ORG, serverId: id, manual: true })).toBe("checked");
      expect((await q(db, "SELECT patch_check_result::text AS r, patch_check_error FROM deploy.server_settings WHERE server_id = $1", [id]))[0]).toEqual({ r: "[]", patch_check_error: "Server is not reachable or not ready." });
      expect(await patchCheck(down.deps, { kind: "patch-check", orgId: ORG, serverId: id, manual: false })).toBe("skipped");
    });
  });

  it("WithoutOverlapping: a check while another runs is dropped and keeps the running mark; the reboot's check sleeps first", async () => {
    await fixture.inCase(async (db) => {
      const id = await server(db);
      await q(db, "INSERT INTO deploy.image_scan_cache (org_id, key, value, expires_at) VALUES (deploy.current_org(), $1, '{\"owner\":\"other\"}', now() + interval '10 minutes'), (deploy.current_org(), $2, 'true', now() + interval '15 minutes')", [`server-patch-check-${SERVER}`, patchCheckRunningKey(SERVER)]);
      const s = fakeServer();
      const { deps } = depsOf(db, s.fetch);
      expect(await patchCheck(deps, { kind: "patch-check", orgId: ORG, serverId: id, manual: true })).toBe("overlapping");
      expect([s.scripts, await cache(db, patchCheckRunningKey(SERVER))]).toEqual([[], true]);
      await q(db, "DELETE FROM deploy.image_scan_cache WHERE key = $1", [`server-patch-check-${SERVER}`]);
      const later = depsOf(db, fakeServer().fetch);
      expect(await runPatchCheckJob(later.steps, later.deps, { kind: "patch-check", orgId: ORG, serverId: id, manual: true, delaySeconds: 300 })).toBe("checked");
      expect(later.steps.names).toEqual(["sleep wait for the server", "check for updates"]);
      expect(await cache(db, `server-patch-check-${SERVER}`)).toBeNull();
    });
  });
});

describe("the package update", () => {
  it("runs the commands, stores the activity, forgets its mark, then queues the patch check and the host scan", async () => {
    await fixture.inCase(async (db) => {
      const id = await server(db, "is_reachable = true, is_usable = true, force_disabled = false, is_image_scan_enabled = true");
      await q(db, "INSERT INTO deploy.image_scan_cache (org_id, key, value, expires_at) VALUES (deploy.current_org(), $1, 'true', now() + interval '1 hour')", [packagesUpdateRunningKey(id)]);
      const s = fakeServer((script) => (script.includes("--only-upgrade") ? { out: "Setting up openssl (3.0.2) ..." } : undefined));
      const { deps, created, steps } = depsOf(db, s.fetch);
      expect(await runPackagesUpdateJob(steps, deps, { kind: "packages-update", orgId: ORG, serverId: id, action: "update", packages: ["openssl", "libc6:amd64"], all: false, packageManager: "apt" })).toBe("finished");
      expect(s.scripts[0]).toBe("env DEBIAN_FRONTEND=noninteractive apt-get update -qq\nenv DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install --only-upgrade 'openssl' 'libc6:amd64'");
      expect(await cache(db, packagesUpdateKey(id))).toMatchObject({ action: "update", packages: ["openssl", "libc6:amd64"], status: "finished", exit_code: 0, output: "Setting up openssl (3.0.2) ..." });
      expect(await cache(db, packagesUpdateRunningKey(id))).toBeNull();
      expect(await cache(db, patchCheckRunningKey(SERVER))).toBe(true);
      expect(created.map((w) => w.params)).toEqual([
        { kind: "patch-check", orgId: ORG, serverId: id, manual: true },
        { kind: "host-scan", orgId: ORG, serverId: id },
      ]);
    });
  });

  it("a failed removal is recorded with its exit code; no host scan where scanning is off", async () => {
    await fixture.inCase(async (db) => {
      const id = await server(db, "is_reachable = true, is_usable = true, force_disabled = false, is_image_scan_enabled = false");
      const s = fakeServer((script) => (script.includes("autoremove") ? { err: "E: dpkg was interrupted", exit: 100 } : undefined));
      const { deps, created, steps } = depsOf(db, s.fetch);
      expect(await runPackagesUpdateJob(steps, deps, { kind: "packages-update", orgId: ORG, serverId: id, action: "remove_unused", packages: [], all: false, packageManager: "apt" })).toBe("failed");
      expect(s.scripts).toEqual(["env DEBIAN_FRONTEND=noninteractive apt-get -y autoremove"]);
      expect(await cache(db, packagesUpdateKey(id))).toMatchObject({ action: "remove_unused", packages: "unused", status: "failed", exit_code: 100, output: "E: dpkg was interrupted" });
      expect(created.map((w) => w.params.kind)).toEqual(["patch-check"]);
      expect(steps.names).toEqual(["update packages", "finish the update"]);
    });
  });
});
