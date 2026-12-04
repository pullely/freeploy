// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Security/PrivateKey/Rotate.php (rotate, createNewKey, servers,
// render), app/Jobs/RotatePrivateKeyJob.php (handle, rotateServer, errorWithoutHost), app/Jobs/
// RemoveRotatedAuthorizedKeyJob.php (delaySeconds, handle, serverUsesOldKey, report), app/Actions/Server/
// AuthorizedKeys.php (canRunOn, add, undoAdd, removePublicKey) and app/Models/Server.php (validateConnection's
// `ls /` with the new key) (Apache-2.0), modified.
//
// DP-170: rotating a private key. Rotate::rotate() makes the new key (or reuses the one of the previous run, so the
// servers that moved stay on it), stores the rotation's state (deploy.private_key_rotations: Coolify's cache entry for a
// day) and queues the job: a "rotate-key" instance of the server's Workflow (SERVER_INSTALL_WORKFLOW). For each server of
// the key — one step each — the new key is added to ~/.ssh/authorized_keys with the options of the old key's lines
// (AuthorizedKeys::add), the new key must log in (`ls /`, else undoAdd), and the server moves to it; its result is
// stored at once. RemoveRotatedAuthorizedKeyJob's delay is a sleep of the Workflow (the longest server's: at least an
// hour, a deployment's timeout plus five minutes), after which the old key is removed from each moved server unless it
// uses the old key again, Freeploy does not run commands on it, or another server for the host uses it.
//
// The keys never leave the steps: a step answers statuses and messages, and the state holds the new key's uuid only.
// Departures: the old key's removal waits for the longest delay of the run (Coolify delays each server by its own); the
// audit log is not written.
import {
  findPrivateKeyByUuid,
  findPrivateKeyRotation,
  moveServerToPrivateKey,
  putPrivateKeyRotation,
  serversUsingPrivateKey,
  withOrg,
  type RotationServerRow,
} from "@saas/db/deploy";
import { createSqlExecutor, type SqlExecutor, type TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { execBatch, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { remove_iip } from "../helpers/remote-process.js";
import {
  addAuthorizedKeyCommands,
  authorizedKeysLine,
  canRunOn,
  isUsedOnSameHost,
  OLD_KEY_NOT_FOUND,
  otherServersOfUser,
  privateKeyFingerprint,
  publicKeyBody,
  removePublicKeyCommands,
  undoAddAuthorizedKeyCommands,
} from "../servers/authorized-keys.js";
import { isTransferredAway } from "../servers/service.js";
import { generateSSHKey } from "../keys/ssh-keys.js";
import { createAndStore, PrivateKeyError, type OrgContext } from "./service.js";

/** RESULT_TTL_SECONDS */
export const ROTATION_TTL_SECONDS = 86_400;
/** RemoveRotatedAuthorizedKeyJob::GRACE_SECONDS */
export const GRACE_SECONDS = 3600;
/** RotatePrivateKeyJob::OLD_KEY_PENDING */
export const OLD_KEY_PENDING = "moved_old_pending";

export const ROTATE_MESSAGES = {
  noServers: "No server uses this key.",
  running: "A rotation of this key is already running.",
  started: "Key rotation started.",
  invalidKeyType: "The selected key type is invalid.",
  newKeyGone: "The new key does not exist anymore.",
  skipped: "Another Freeploy instance manages this server now.",
  cannotRun: "The server is disabled or has no IP address.",
  oldKeyNotFound: "The old key is not in ~/.ssh/authorized_keys of the SSH user, so Freeploy cannot replace it there. Add the new key on the server yourself.",
  couldNotConnect: (error: string) => `Could not connect: ${error}`,
  couldNotAdd: (error: string) => `Could not add the new key: ${error}`,
  newKeyFailed: "The new key could not log in. Check the AuthorizedKeysFile setting of sshd.",
  movedPending: (wait: string) => `Moved to the new key. The old key is removed from the server in ${wait}, when jobs that started before the rotation have finished.`,
  usesOldAgain: "The old key stays on the server, because the server uses it again.",
  notRunOn: "The old key stays on the server, because Freeploy does not run commands on it.",
  usedByOther: "The old key stays on the server, because another server for this host uses it.",
  removed: "Moved to the new key. The old key was removed.",
  notRemoved: (error: string) => `The old key was not removed: ${error}`,
} as const;

export interface ServerResult {
  name: string;
  status: "moved" | "moved_old_pending" | "moved_old_not_removed" | "failed" | "old_key_not_found" | "unreachable" | "skipped";
  message: string;
}

/** The cache entry: what Rotate::render() reads. */
export interface RotationState {
  status: "running" | "finished" | "failed";
  started_at?: string;
  new_private_key_uuid?: string;
  servers: Record<string, ServerResult>;
  error?: string;
}

export interface RotateKeyParams {
  kind: "rotate-key";
  orgId: string;
  oldKeyUuid: string;
  newKeyUuid: string;
}

/** CarbonInterval::seconds($delay)->cascade()->forHumans(['parts' => 2]) for whole minutes and hours. */
export function forHumans(seconds: number): string {
  const units: Array<[string, number]> = [["day", 86_400], ["hour", 3600], ["minute", 60], ["second", 1]];
  const parts: string[] = [];
  let rest = seconds;
  for (const [unit, size] of units) {
    const n = Math.floor(rest / size);
    rest -= n * size;
    if (n > 0 && parts.length < 2) parts.push(`${n} ${unit}${n === 1 ? "" : "s"}`);
  }
  return parts.length ? parts.join(" ") : "0 seconds";
}

/** RemoveRotatedAuthorizedKeyJob::delaySeconds() */
export const removalDelaySeconds = (dynamicTimeout: number | null): number => Math.max(GRACE_SECONDS, (dynamicTimeout ?? 0) + 300);

/** RotatePrivateKeyJob::errorWithoutHost(): the server's address removed from an SSH error. */
export function errorWithoutHost(ip: string, message: string): string {
  return remove_iip(message).split(ip).join("the server").replace(/^ssh: connect to host the server port \d+:\s*/i, "").trim();
}

// ── the job ─────────────────────────────────────────────────────────────────

export interface RotateKeyDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  /** config('app.id') ?: config('app.url'): the console's URL. */
  instance: string;
  now?: () => Date;
}

export interface RotateKeySteps {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, seconds: number): Promise<void>;
}

async function inOrg<T>(deps: RotateKeyDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

const now = (deps: RotateKeyDeps) => deps.now?.() ?? new Date();
const expiry = (deps: RotateKeyDeps) => new Date(now(deps).getTime() + ROTATION_TTL_SECONDS * 1000);

async function storeState(deps: RotateKeyDeps, orgId: string, oldKeyUuid: string, state: RotationState): Promise<void> {
  await inOrg(deps, orgId, (tx) => putPrivateKeyRotation(tx, orgId, oldKeyUuid, state as unknown as Record<string, unknown>, expiry(deps)));
}

interface Keys {
  oldId: string;
  newId: string;
  oldKey: string;
  newKey: string;
}

async function loadKeys(tx: SqlExecutor, orgId: string, secret: string | undefined, params: RotateKeyParams): Promise<Keys | null> {
  const oldRow = await findPrivateKeyByUuid(tx, params.oldKeyUuid);
  const newRow = await findPrivateKeyByUuid(tx, params.newKeyUuid);
  if (!oldRow || !newRow) return null;
  const cipher = columnCipher(tx, orgId, secret, "private_keys.private_key");
  return { oldId: String(oldRow.id), newId: String(newRow.id), oldKey: await cipher.decrypt(oldRow.private_key), newKey: await cipher.decrypt(newRow.private_key) };
}

const connOf = (s: RotationServerRow, privateKey: string): ExecutorConn => ({ host: s.ip, port: s.port, user: s.user, privateKey, hostKey: s.ssh_host_key ?? "" });

const authorizedKeysServer = (s: RotationServerRow, privateKeyId: string) => ({
  id: s.id,
  ip: s.ip,
  user: s.user,
  privateKeyId,
  sshHostKey: s.ssh_host_key,
  transferredAway: isTransferredAway({ server_metadata: s.server_metadata }),
  forceDisabled: s.force_disabled === true,
});

/** rotateServer(): one server's result, and whether the old key waits for its removal. */
async function rotateServer(deps: RotateKeyDeps, orgId: string, params: RotateKeyParams, serverId: string): Promise<{ result: ServerResult; delay: number | null }> {
  return inOrg(deps, orgId, async (tx) => {
    const keys = await loadKeys(tx, orgId, deps.secret, params);
    const s = (await serversUsingPrivateKey(tx, keys?.oldId ?? "0")).find((x) => x.id === serverId);
    if (!keys || !s) return { result: { name: s?.name ?? "", status: "failed", message: ROTATE_MESSAGES.newKeyGone }, delay: null };
    const target = authorizedKeysServer(s, keys.oldId);
    if (target.transferredAway) return { result: { name: s.name, status: "skipped", message: ROTATE_MESSAGES.skipped }, delay: null };
    if (!canRunOn(target)) return { result: { name: s.name, status: "unreachable", message: ROTATE_MESSAGES.cannotRun }, delay: null };
    const fetcher = deps.executorFetch(s.uuid);
    const line = await authorizedKeysLine(keys.newKey, params.newKeyUuid, deps.instance);
    const oldBody = await publicKeyBody(keys.oldKey);
    const added = await execBatch(fetcher, connOf(s, keys.oldKey), addAuthorizedKeyCommands(line, oldBody));
    if (added.error || added.exitCode !== 0) {
      const error = errorWithoutHost(s.ip, added.error ?? (added.stderr.join("\n") || added.stdout.join("\n")));
      if (!added.error && added.exitCode === OLD_KEY_NOT_FOUND) return { result: { name: s.name, status: "old_key_not_found", message: ROTATE_MESSAGES.oldKeyNotFound }, delay: null };
      // ssh exits with 255 when it cannot connect or log in.
      if (added.error || added.exitCode === 255) return { result: { name: s.name, status: "unreachable", message: ROTATE_MESSAGES.couldNotConnect(error) }, delay: null };
      return { result: { name: s.name, status: "failed", message: ROTATE_MESSAGES.couldNotAdd(error) }, delay: null };
    }
    // validateConnection(justCheckingNewKey: true): `ls /` with the new key.
    const probe = await execBatch(fetcher, connOf(s, keys.newKey), ["ls /"]);
    if (probe.error || probe.exitCode !== 0) {
      try {
        const others = await otherServersOfUser(tx, orgId, deps.secret, s.user, s.id);
        if (!(await isUsedOnSameHost(target, await privateKeyFingerprint(keys.newKey), keys.newId, others))) await execBatch(fetcher, connOf(s, keys.oldKey), undoAddAuthorizedKeyCommands(line, oldBody));
      } catch {
        // The server stays on the old key. The next rotation adds the same new key again.
      }
      return { result: { name: s.name, status: "failed", message: ROTATE_MESSAGES.newKeyFailed }, delay: null };
    }
    await moveServerToPrivateKey(tx, s.id, keys.oldId, keys.newId);
    const delay = removalDelaySeconds(s.dynamic_timeout);
    return { result: { name: s.name, status: OLD_KEY_PENDING, message: ROTATE_MESSAGES.movedPending(forHumans(delay)) }, delay };
  });
}

/** RemoveRotatedAuthorizedKeyJob::handle() for one moved server. */
async function removeOldKey(deps: RotateKeyDeps, orgId: string, params: RotateKeyParams, serverUuid: string): Promise<ServerResult | null> {
  return inOrg(deps, orgId, async (tx) => {
    const keys = await loadKeys(tx, orgId, deps.secret, params);
    const row = (await tx.execute<RotationServerRow & { private_key_id: string | null }>(
      `SELECT s.id::text AS id, s.uuid, s.name, s.ip, s."user", s.port, s.server_metadata, s.private_key_id::text AS private_key_id, ss.is_reachable, ss.force_disabled, ss.dynamic_timeout, ss.ssh_host_key
         FROM deploy.servers s LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id WHERE s.uuid = $1 AND s.deleted_at IS NULL`,
      [serverUuid],
    )).rows[0];
    if (!row || !keys) return null;
    const result = (status: ServerResult["status"], message: string): ServerResult => ({ name: row.name, status, message });
    if (row.private_key_id === keys.oldId) return result("moved_old_not_removed", ROTATE_MESSAGES.usesOldAgain);
    const target = authorizedKeysServer(row, row.private_key_id ?? "");
    if (!canRunOn(target)) return result("moved_old_not_removed", ROTATE_MESSAGES.notRunOn);
    const others = await otherServersOfUser(tx, orgId, deps.secret, row.user, row.id);
    if (await isUsedOnSameHost(target, await privateKeyFingerprint(keys.oldKey), keys.oldId, others)) return result("moved_old_not_removed", ROTATE_MESSAGES.usedByOther);
    // The server logs in with its current key (the new one) to remove the old one.
    const current = row.private_key_id === keys.newId ? keys.newKey : null;
    if (current === null) return result("moved_old_not_removed", ROTATE_MESSAGES.notRunOn);
    const r = await execBatch(deps.executorFetch(row.uuid), connOf(row, current), removePublicKeyCommands(await publicKeyBody(keys.oldKey)));
    if (r.error || r.exitCode !== 0) return result("moved_old_not_removed", ROTATE_MESSAGES.notRemoved(errorWithoutHost(row.ip, r.error ?? (r.stderr.join("\n") || `exit ${r.exitCode}`))));
    return result("moved", ROTATE_MESSAGES.removed);
  });
}

/** RotatePrivateKeyJob::handle(), then RemoveRotatedAuthorizedKeyJob after the delay. */
export async function runRotateKeyJob(steps: RotateKeySteps, deps: RotateKeyDeps, params: RotateKeyParams): Promise<RotationState> {
  const { orgId } = params;
  const base = await steps.do("servers", async () => {
    const prior = (await inOrg(deps, orgId, (tx) => findPrivateKeyRotation(tx, params.oldKeyUuid, now(deps)))) as RotationState | null;
    const servers = await inOrg(deps, orgId, async (tx) => {
      const old = await findPrivateKeyByUuid(tx, params.oldKeyUuid);
      const fresh = await findPrivateKeyByUuid(tx, params.newKeyUuid);
      if (!old || !fresh) return null;
      return (await serversUsingPrivateKey(tx, old.id)).map((s) => s.id);
    });
    const state: RotationState = { ...(prior ?? { servers: {} }), status: servers === null ? "failed" : "running", new_private_key_uuid: params.newKeyUuid, servers: {}, ...(servers === null ? { error: ROTATE_MESSAGES.newKeyGone } : {}) };
    await storeState(deps, orgId, params.oldKeyUuid, state);
    return { state, servers: servers ?? [] };
  });
  let state = base.state;
  if (state.status === "failed") return state;
  const pending: Array<{ uuid: string; delay: number }> = [];
  for (const serverId of base.servers) {
    const done = await steps.do(`server ${serverId}`, async () => {
      const r = await rotateServer(deps, orgId, params, serverId);
      const uuid = await inOrg(deps, orgId, async (tx) => (await tx.execute<{ uuid: string }>("SELECT uuid FROM deploy.servers WHERE id = $1", [serverId])).rows[0]?.uuid ?? serverId);
      return { uuid, ...r };
    });
    state = { ...state, servers: { ...state.servers, [done.uuid]: done.result } };
    if (done.delay !== null) pending.push({ uuid: done.uuid, delay: done.delay });
    await steps.do(`state ${serverId}`, async () => (await storeState(deps, orgId, params.oldKeyUuid, state), true));
  }
  state = { ...state, status: "finished" };
  await steps.do("finished", async () => (await storeState(deps, orgId, params.oldKeyUuid, state), true));
  if (pending.length === 0) return state;
  await steps.sleep("old key removal delay", Math.max(...pending.map((p) => p.delay)));
  for (const p of pending) {
    const removed = await steps.do(`remove old key ${p.uuid}`, async () => {
      try {
        return await removeOldKey(deps, orgId, params, p.uuid);
      } catch (e) {
        return { name: state.servers[p.uuid]?.name ?? "", status: "moved_old_not_removed", message: ROTATE_MESSAGES.notRemoved(e instanceof Error ? e.message : String(e)) } as ServerResult;
      }
    });
    if (!removed) continue;
    // report(): only while the rotation's row still waits for this job.
    await steps.do(`report ${p.uuid}`, async () => {
      const current = (await inOrg(deps, orgId, (tx) => findPrivateKeyRotation(tx, params.oldKeyUuid, now(deps)))) as RotationState | null;
      if (current?.servers?.[p.uuid]?.status !== OLD_KEY_PENDING) return false;
      await storeState(deps, orgId, params.oldKeyUuid, { ...current, servers: { ...current.servers, [p.uuid]: { ...current.servers[p.uuid]!, status: removed.status, message: removed.message } } });
      return true;
    });
  }
  return state;
}

// ── the page: Rotate::rotate() and render() ─────────────────────────────────

/** Rotate::rotate() up to the dispatch: the job's parameters (null when the key is not the org's). */
export async function startRotation(ctx: OrgContext, uuid: string, keyType: unknown, at: Date = new Date()): Promise<RotateKeyParams | null> {
  const tx = ctx.tx!;
  const orgId = ctx.orgId!;
  if (keyType !== "ed25519" && keyType !== "rsa") throw new PrivateKeyError(ROTATE_MESSAGES.invalidKeyType, "keyType");
  const key = await ctx.store.findByUuid(uuid);
  if (!key) return null;
  if ((await serversUsingPrivateKey(tx, key.id)).length === 0) throw new PrivateKeyError(ROTATE_MESSAGES.noServers);
  const state = (await findPrivateKeyRotation(tx, uuid, at)) as RotationState | null;
  if (state?.status === "running" && state.started_at && at.getTime() - Date.parse(state.started_at) < 3600_000) throw new PrivateKeyError(ROTATE_MESSAGES.running);
  // A second run reuses the new key of the previous run, so servers that already moved stay on it.
  let newKey: { uuid: unknown } | null = state?.new_private_key_uuid ? await ctx.store.findByUuid(state.new_private_key_uuid) : null;
  if (!newKey) {
    // createNewKey(): PrivateKey::generateNewKeyPair() of the type; the name without earlier "(rotated …)" suffixes.
    const pair = await generateSSHKey(keyType);
    const baseName = String(key.name).replace(/( \(rotated \d{4}-\d{2}-\d{2}\))+$/, "");
    newKey = (await createAndStore(ctx, { name: `${baseName.slice(0, 200)} (rotated ${at.toISOString().slice(0, 10)})`, description: key.description ?? null, privateKey: pair.private }));
  }
  const params: RotateKeyParams = { kind: "rotate-key", orgId, oldKeyUuid: uuid, newKeyUuid: String(newKey!.uuid) };
  await putPrivateKeyRotation(tx, orgId, uuid, { status: "running", started_at: at.toISOString(), new_private_key_uuid: params.newKeyUuid, servers: {} }, new Date(at.getTime() + ROTATION_TTL_SECONDS * 1000));
  return params;
}

export interface RotationPage {
  rows: Record<string, { name: string; status: string | null; message?: string; reachable: boolean; transferred?: boolean }>;
  hasServers: boolean;
  state: RotationState | null;
  newKey: { uuid: string; name: string } | null;
  isRunning: boolean;
}

/** Rotate::render(): one row per server — the servers that still use the key, and the servers of the last rotation. */
export async function rotationPage(ctx: OrgContext, uuid: string, at: Date = new Date()): Promise<RotationPage | null> {
  const tx = ctx.tx!;
  const key = await ctx.store.findByUuid(uuid);
  if (!key) return null;
  const state = (await findPrivateKeyRotation(tx, uuid, at)) as RotationState | null;
  const newRow = state?.new_private_key_uuid ? await ctx.store.findByUuid(state.new_private_key_uuid) : null;
  const servers = await serversUsingPrivateKey(tx, key.id);
  const rows: RotationPage["rows"] = {};
  for (const [serverUuid, result] of Object.entries(state?.servers ?? {})) rows[serverUuid] = { ...result, reachable: true };
  for (const s of servers) rows[s.uuid] ??= { name: s.name, status: null, reachable: s.is_reachable === true, transferred: isTransferredAway({ server_metadata: s.server_metadata }) };
  return { rows, hasServers: servers.length > 0, state, newKey: newRow ? { uuid: String(newRow.uuid), name: String(newRow.name) } : null, isRunning: state?.status === "running" };
}

export function rotateKeyDeps(env: Env): RotateKeyDeps {
  const hyperdrive = env.PLATFORM_DB!;
  const sessions = env.SSH_SESSION;
  if (!sessions) throw new Error("Rotating a key needs SSH_SESSION.");
  return { db: () => createSqlExecutor(hyperdrive), executorFetch: (serverUuid) => sessionFetch(sessions, serverUuid), secret: env.DEPLOY_ENCRYPTION_KEY, instance: env.DEPLOY_CONSOLE_URL ?? "freeploy" };
}

/** Freeploy's: a rotation runs where the SSH executor and the server's Workflow are bound. */
export const canRotate = (env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW">): boolean => Boolean(env.SSH_SESSION && env.SERVER_INSTALL_WORKFLOW);
