// DP-170: rotating a private key — AuthorizedKeys::add() / undoAdd() and authorizedKeysLine() held to Coolify's PHP
// (fixtures/server-ssh-actions/rotate-goldens.json), and Rotate::rotate() with RotatePrivateKeyJob and
// RemoveRotatedAuthorizedKeyJob over the API fixture's database (PGlite) and a fake SSH executor.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { runInOrgOn } from "@deploy-core-worker/handlers/private-keys";
import type { Env } from "@deploy-core-worker/env";
import { addAuthorizedKeyCommands, authorizedKeysLine, publicKeyBody, undoAddAuthorizedKeyCommands } from "@deploy-core-worker/servers/authorized-keys";
import { forHumans, removalDelaySeconds, ROTATE_MESSAGES, rotationPage, runRotateKeyJob, startRotation, type RotationState } from "@deploy-core-worker/private-keys/rotate";
import { PrivateKeyError } from "@deploy-core-worker/private-keys/service";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const GOLDEN = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "server-ssh-actions", "rotate-goldens.json"), "utf8")) as { instance: string; newKeyUuid: string; authorizedKeysLine: string; add: string; undoAdd: string };
const keyFile = (name: string) => readFileSync(join(process.cwd(), "fixtures", "ssh-keys", name), "utf8");
const ORG = ORG_UUID[1]!;
const NOW = new Date("2026-11-20T10:11:12Z");

describe("AuthorizedKeys::add() and undoAdd(), against Coolify's", () => {
  it("the new key's line, and both batches, byte for byte", async () => {
    const line = await authorizedKeysLine(keyFile("rsa2048.openssh"), GOLDEN.newKeyUuid, GOLDEN.instance);
    expect(line).toBe(GOLDEN.authorizedKeysLine);
    const oldBody = await publicKeyBody(keyFile("ed25519.openssh"));
    expect(addAuthorizedKeyCommands(line, oldBody).join("\n")).toBe(GOLDEN.add);
    expect(undoAddAuthorizedKeyCommands(line, oldBody).join("\n")).toBe(GOLDEN.undoAdd);
  });

  it("RemoveRotatedAuthorizedKeyJob's delay and its words", () => {
    expect(removalDelaySeconds(null)).toBe(3600);
    expect(removalDelaySeconds(7200)).toBe(7500);
    expect(forHumans(3600)).toBe("1 hour");
    expect(forHumans(7500)).toBe("2 hours 5 minutes");
  });
});

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const env = { DEPLOY_ENCRYPTION_KEY: TEST_KEK } as unknown as Env;
const q = (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** The fake server: answers by what a batch is (add, the new key's `ls /`, undo, remove). */
function fakeServer(answers: { add?: number; probe?: number } = {}) {
  const batches: Array<{ kind: string; privateKey: string }> = [];
  const fetch: ExecutorFetch = async (_path, init) => {
    const body = JSON.parse(init.body) as { commands: string[]; conn: { privateKey: string } };
    const script = body.commands.join("\n");
    const kind = script === "ls /" ? "probe" : script.includes("cp -p \"$f\" \"$tmp\"\nold=") ? "undo" : script.includes("awk -v type") ? "add" : script.includes("grep -vF") ? "remove" : "other";
    batches.push({ kind, privateKey: body.conn.privateKey });
    const code = kind === "add" ? (answers.add ?? 0) : kind === "probe" ? (answers.probe ?? 0) : 0;
    return new Response(JSON.stringify({ t: "exit", code }) + "\n");
  };
  return { fetch, batches };
}

/** The fixture's first server with a key, made reachable; its key's uuid. */
async function aServer(db: TransactionalSqlExecutor) {
  const s = (await q(db, "SELECT s.id::text AS id, s.uuid, k.uuid AS key_uuid, k.id::text AS key_id FROM deploy.servers s JOIN deploy.private_keys k ON k.id = s.private_key_id WHERE s.deleted_at IS NULL AND s.ip NOT IN ('1.2.3.4', '0.0.0.0') ORDER BY s.id LIMIT 1"))[0]!;
  await q(db, "UPDATE deploy.server_settings SET force_disabled = false, is_reachable = true WHERE server_id = $1", [s.id]);
  return s as { id: string; uuid: string; key_uuid: string; key_id: string };
}

function job(db: TransactionalSqlExecutor, fetch: ExecutorFetch) {
  const answers: string[] = [];
  const sleeps: number[] = [];
  const steps = {
    do: async <T>(name: string, fn: () => Promise<T>) => {
      const v = await fn();
      answers.push(`${name}: ${JSON.stringify(v)}`);
      return v;
    },
    sleep: async (_name: string, seconds: number) => void sleeps.push(seconds),
  };
  const deps = { db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> }, executorFetch: () => fetch, secret: TEST_KEK, instance: "https://stage.freeploy.io", now: () => NOW };
  return { steps, deps, answers, sleeps };
}

describe("Rotate and RotatePrivateKeyJob", () => {
  it("moves the server to a new key once it logs in, then removes the old key after the delay", async () => {
    await fixture.inCase(async (db) => {
      const s = await aServer(db);
      const params = (await runInOrgOn(db)(env, ORG, (c) => startRotation(c, s.key_uuid, "ed25519", NOW)))!;
      expect(params).toMatchObject({ kind: "rotate-key", orgId: ORG, oldKeyUuid: s.key_uuid });
      // A second click while it runs.
      await expect(runInOrgOn(db)(env, ORG, (c) => startRotation(c, s.key_uuid, "ed25519", NOW))).rejects.toThrow(ROTATE_MESSAGES.running);
      const server = fakeServer();
      const j = job(db, server.fetch);
      const state = await runRotateKeyJob(j.steps, j.deps, params);
      expect(state.status).toBe("finished");
      expect(state.servers[s.uuid]!.status).toBe("moved_old_pending");
      expect(server.batches.map((b) => b.kind).slice(0, 2)).toEqual(["add", "probe"]);
      const moved = (await q(db, "SELECT k.uuid FROM deploy.servers s JOIN deploy.private_keys k ON k.id = s.private_key_id WHERE s.id = $1", [s.id]))[0]!;
      expect(moved.uuid).toBe(params.newKeyUuid);
      // The server's deployment timeout (3600) plus five minutes.
      expect(j.sleeps).toEqual([3900]);
      expect(server.batches.some((b) => b.kind === "remove")).toBe(true);
      const page = (await runInOrgOn(db)(env, ORG, (c) => rotationPage(c, s.key_uuid, NOW)))!;
      expect(page.state!.status).toBe("finished");
      expect(page.rows[s.uuid]!.status).toBe("moved");
      expect(page.newKey!.uuid).toBe(params.newKeyUuid);
      // No step answers a key.
      expect(j.answers.join("\n")).not.toMatch(/PRIVATE KEY/);
    });
  });

  it("an old key that is not in authorized_keys, and a new key that cannot log in, keep the server on the old key", async () => {
    await fixture.inCase(async (db) => {
      const s = await aServer(db);
      const params = (await runInOrgOn(db)(env, ORG, (c) => startRotation(c, s.key_uuid, "rsa", NOW)))!;
      let j = job(db, fakeServer({ add: 3 }).fetch);
      let state: RotationState = await runRotateKeyJob(j.steps, j.deps, params);
      expect(state.servers[s.uuid]).toMatchObject({ status: "old_key_not_found", message: ROTATE_MESSAGES.oldKeyNotFound });
      const server = fakeServer({ probe: 255 });
      j = job(db, server.fetch);
      state = await runRotateKeyJob(j.steps, j.deps, params);
      expect(state.servers[s.uuid]).toMatchObject({ status: "failed", message: ROTATE_MESSAGES.newKeyFailed });
      expect(server.batches.map((b) => b.kind)).toEqual(["add", "probe", "undo"]);
      expect((await q(db, "SELECT private_key_id::text AS id FROM deploy.servers WHERE id = $1", [s.id]))[0]!.id).toBe(s.key_id);
      expect(j.sleeps).toEqual([]);
    });
  });

  it("refuses a key no server uses and an unknown key type", async () => {
    await fixture.inCase(async (db) => {
      const s = await aServer(db);
      await expect(runInOrgOn(db)(env, ORG, (c) => startRotation(c, s.key_uuid, "dsa", NOW))).rejects.toThrow(PrivateKeyError);
      await q(db, "UPDATE deploy.servers SET private_key_id = (SELECT id FROM deploy.private_keys WHERE id <> $1 ORDER BY id LIMIT 1) WHERE private_key_id = $1", [s.key_id]);
      await expect(runInOrgOn(db)(env, ORG, (c) => startRotation(c, s.key_uuid, "ed25519", NOW))).rejects.toThrow(ROTATE_MESSAGES.noServers);
    });
  });
});
