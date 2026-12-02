// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Security/PrivateKey/Rotate.php (servers()) and
// app/Jobs/RotatePrivateKeyJob.php (its cache entry, the servers it moves) (Apache-2.0), modified.
//
// DP-170: a private key's rotation — its state (deploy.private_key_rotations, 770: Coolify's cache entry) and the
// org's servers that log in with a key. Every function takes the transaction of withOrg().
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

/** Cache::get(RotatePrivateKeyJob::cacheKey($key)): the state, or null when there is none or its day has ended. */
export async function findPrivateKeyRotation(tx: SqlExecutor, privateKeyUuid: string, now: Date): Promise<Record<string, unknown> | null> {
  const r = await tx.execute<{ state: Record<string, unknown> }>("SELECT state FROM deploy.private_key_rotations WHERE private_key_uuid = $1 AND expires_at > $2::timestamptz", [privateKeyUuid, now.toISOString()]);
  return r.rows[0]?.state ?? null;
}

/** Cache::put(RotatePrivateKeyJob::cacheKey($key), $state, RESULT_TTL_SECONDS). */
export async function putPrivateKeyRotation(tx: SqlExecutor, orgId: string, privateKeyUuid: string, state: Record<string, unknown>, expiresAt: Date): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.private_key_rotations (org_id, private_key_uuid, state, expires_at) VALUES ($1, $2, $3::jsonb, $4::timestamptz)
     ON CONFLICT (org_id, private_key_uuid) DO UPDATE SET state = EXCLUDED.state, expires_at = EXCLUDED.expires_at`,
    [orgId, privateKeyUuid, JSON.stringify(state), expiresAt.toISOString()],
  );
}

/** A server that logs in with the key, as the rotation reads it. */
export interface RotationServerRow extends SqlRow {
  id: string;
  uuid: string;
  name: string;
  ip: string;
  user: string;
  port: number;
  server_metadata: unknown;
  is_reachable: boolean | null;
  force_disabled: boolean | null;
  dynamic_timeout: number | null;
  ssh_host_key: string | null;
}

/** Server::where('private_key_id', $key->id)->with('settings'): the org's servers that log in with the key, by id. */
export async function serversUsingPrivateKey(tx: SqlExecutor, privateKeyId: string | number): Promise<RotationServerRow[]> {
  const r = await tx.execute<RotationServerRow>(
    `SELECT s.id::text AS id, s.uuid, s.name, s.ip, s."user", s.port, s.server_metadata, ss.is_reachable, ss.force_disabled, ss.dynamic_timeout, ss.ssh_host_key
       FROM deploy.servers s LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE s.private_key_id = $1 AND s.deleted_at IS NULL ORDER BY s.id`,
    [privateKeyId],
  );
  return r.rows;
}

/** $server->privateKey()->associate($newKey); $server->save() — only while the server still uses the old key. */
export async function moveServerToPrivateKey(tx: SqlExecutor, serverId: string | number, oldKeyId: string | number, newKeyId: string | number): Promise<boolean> {
  const r = await tx.execute("UPDATE deploy.servers SET private_key_id = $3, updated_at = date_trunc('second', timezone('UTC', now())) WHERE id = $1 AND private_key_id = $2 RETURNING id", [serverId, oldKeyId, newKeyId]);
  return r.rows.length > 0;
}
