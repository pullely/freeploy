// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/AuthorizedKeys.php (canRunOn, remove, removePublicKey,
// runLocked, isUsedOnSameHost, hostKeys, hostAddresses, assertCanRunOn) and app/Models/Server.php (skipServer,
// normalizeIp) (Apache-2.0), modified.
//
// Removing a server's SSH key from ~/.ssh/authorized_keys of its SSH user (DP-150), as the API's delete_server with
// remove_ssh_key and the console's Delete do before the server's rows go. Every line with the public key goes, unless
// another server record for the same host and user still uses the key. Freeploy differs in two places:
//   - only the org's own servers are compared (row-level security): Coolify compares every team's servers with the
//     same key material, which another org can only have by importing the very same private key;
//   - a host name is never resolved (Freeploy has no custom DNS servers setting): as in Coolify without one, two
//     records that differ only by name are taken for the same machine, and the key stays.
import type { SqlExecutor, SqlRow } from "@saas/db/hyperdrive";
import { escapeshellarg } from "../deployments/php.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { fingerprintSha256, formatPrivateKey, publicKeyOpenSSH } from "../keys/ssh-keys.js";
import { isIpv4, isIpv6, normalizeIpAddress } from "./ip.js";
import type { ServerRemote } from "./remote.js";
import { isTransferredAway } from "./service.js";

export const AUTHORIZED_KEYS_MESSAGES = {
  /** assertCanRunOn() */
  cannotRunOn: "Coolify does not run commands on this server.",
  /** PrivateKey::publicKeyBody() */
  invalidKey: "The private key is invalid.",
} as const;

/** The server whose key is removed. */
export interface AuthorizedKeysServer {
  id: string | number;
  ip: string;
  user: string;
  privateKeyId: string | number | null;
  /** server_settings.ssh_host_key */
  sshHostKey: string | null;
  transferredAway: boolean;
  forceDisabled: boolean;
}

/** Another server record of the same SSH user (isUsedOnSameHost()'s query). */
export interface OtherServer {
  id: string | number;
  ip: string;
  privateKeyId: string | number | null;
  /** The stored fingerprint of its key; null for a key saved before fingerprints (or none). */
  fingerprint: string | null;
  /** Its private key, decrypted, for PrivateKey::generateFingerprint(); null when it has none. */
  privateKey(): Promise<string | null>;
  sshHostKey: string | null;
}

const PLACEHOLDER_IPS = ["1.2.3.4", "0.0.0.0", "::"];

/** canRunOn(): not transferred away and not skipServer() (a placeholder address, or force disabled). */
export function canRunOn(s: Pick<AuthorizedKeysServer, "ip" | "transferredAway" | "forceDisabled">): boolean {
  const placeholder = s.ip.trim() === "" || PLACEHOLDER_IPS.includes(s.ip);
  return !s.transferredAway && !placeholder && !s.forceDisabled;
}

/** PrivateKey::publicKeyBody(): the key type and the base64 data, without a comment. */
export async function publicKeyBody(privateKey: string): Promise<string> {
  try {
    return (await publicKeyOpenSSH(formatPrivateKey(privateKey))).split(/\s+/).slice(0, 2).join(" ");
  } catch {
    throw new Error(AUTHORIZED_KEYS_MESSAGES.invalidKey);
  }
}

/** runLocked(): the commands under the lock directory every authorized_keys edit shares. */
export function lockedCommands(commands: string[]): string[] {
  return [
    'if [ ! -d "$HOME/.ssh" ]; then mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"; fi',
    'lock="$HOME/.ssh/.coolify-authorized-keys.lock"',
    "attempt=0",
    'find "$lock" -maxdepth 0 -type d -mmin +10 -exec rmdir {} \\; 2>/dev/null || true',
    'until mkdir "$lock" 2>/dev/null; do',
    "attempt=$((attempt + 1))",
    'if [ "$attempt" -ge 30 ]; then echo "Another authorized_keys edit is running; try again later." >&2; exit 1; fi',
    "sleep 1",
    "done",
    'tmp=""',
    "trap '[ -z \"$tmp\" ] || rm -f \"$tmp\" \"$tmp.lines\"; rmdir \"$lock\"' EXIT",
    "trap 'exit 1' HUP INT TERM",
    ...commands,
  ];
}

/** removePublicKey()'s batch: every line with the key removed, the file replaced atomically with its owner and mode. */
export function removePublicKeyCommands(publicKey: string): string[] {
  const body = escapeshellarg(publicKey);
  return lockedCommands([
    'f="$HOME/.ssh/authorized_keys"',
    'if [ ! -f "$f" ]; then exit 0; fi',
    'tmp=$(mktemp "$f.cpk-XXXXXX")',
    'cp -p "$f" "$tmp"',
    "rc=0",
    `grep -vF -- ${body} "$f" > "$tmp" || rc=$?`,
    'if [ "$rc" -gt 1 ]; then exit 1; fi',
    'mv -f "$tmp" "$f"',
  ]);
}

/** hostKeys(): the pinned host keys as "type base64" lines. */
function hostKeys(sshHostKey: string | null): string[] {
  return String(sshHostKey ?? "")
    .split(/\r\n|\n|\r/)
    .map((line) => line.trim().split(/\s+/).slice(0, 2).join(" "))
    .filter((line) => line !== "");
}

/** Server::normalizeIp() */
const normalizeIp = (value: string | null): string => normalizeIpAddress(String(value ?? "").replace(/[^0-9a-zA-Z.:%-]/g, ""));

/** hostAddresses(): an address is itself; a name is not resolved (see the top of this file). */
const hostAddresses = (host: string): string[] => (isIpv4(host) || isIpv6(host) ? [host] : []);

const intersects = (a: string[], b: string[]): boolean => a.some((x) => b.includes(x));

/** isUsedOnSameHost(): whether another record may reach the same machine and user with this key. */
export async function isUsedOnSameHost(server: AuthorizedKeysServer, fingerprint: string | null, privateKeyId: string | number | null, others: OtherServer[]): Promise<boolean> {
  const users: OtherServer[] = [];
  for (const other of others) {
    if (privateKeyId !== null && String(other.privateKeyId) === String(privateKeyId)) users.push(other);
    else if (other.privateKeyId !== null && fingerprint !== null) {
      const theirs = other.fingerprint || (await fingerprintOf(await other.privateKey()));
      if (theirs === fingerprint) users.push(other);
    }
  }
  const host = normalizeIp(server.ip).replace(/\.+$/, "").toLowerCase();
  for (const other of users) {
    const otherHost = normalizeIp(other.ip).replace(/\.+$/, "").toLowerCase();
    if (host === otherHost) return true;
    const mine = hostKeys(server.sshHostKey);
    const theirs = hostKeys(other.sshHostKey);
    if (mine.length === 0 || theirs.length === 0 || intersects(mine, theirs)) return true;
    const a = hostAddresses(host);
    const b = hostAddresses(otherHost);
    if (a.length === 0 || b.length === 0 || intersects(a, b)) return true;
  }
  return false;
}

async function fingerprintOf(privateKey: string | null): Promise<string | null> {
  if (privateKey === null) return null;
  try {
    return await fingerprintSha256(formatPrivateKey(privateKey));
  } catch {
    return null;
  }
}

/**
 * remove(): every line with the server's public key removed from ~/.ssh/authorized_keys (no sudo). False when another
 * record for the same host and user still uses the key (nothing runs then); throws what the server answers.
 */
export async function removeAuthorizedKey(remote: ServerRemote, server: AuthorizedKeysServer, privateKey: string, others: OtherServer[]): Promise<boolean> {
  if (!canRunOn(server)) throw new Error(AUTHORIZED_KEYS_MESSAGES.cannotRunOn);
  const body = await publicKeyBody(privateKey);
  if (await isUsedOnSameHost(server, await fingerprintOf(privateKey), server.privateKeyId, others)) return false;
  // no_sudo: the SSH user's own ~/.ssh/authorized_keys.
  await remote.run(removePublicKeyCommands(body), true, undefined, true);
  return true;
}

interface ServerKeyRow extends SqlRow {
  id: string | number;
  ip: string;
  user: string;
  private_key_id: string | number | null;
  fingerprint: string | null;
  private_key: string | null;
  ssh_host_key: string | null;
  server_metadata: unknown;
  force_disabled: boolean | null;
}

const SERVER_KEY_SELECT = `SELECT s.id, s.ip, s."user", s.private_key_id, k.fingerprint, k.private_key, ss.ssh_host_key, s.server_metadata, ss.force_disabled
       FROM deploy.servers s
       LEFT JOIN deploy.private_keys k ON k.id = s.private_key_id
       LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id`;

/**
 * AuthorizedKeys::remove($server, $server->privateKey) on one of the org's servers, with its rows read in the
 * caller's transaction. Null when the server is gone or has no private key (nothing to remove).
 */
export async function removeServerAuthorizedKey(tx: SqlExecutor, orgId: string, secret: string | undefined, remote: ServerRemote, serverId: string | number): Promise<boolean | null> {
  const row = (await tx.execute<ServerKeyRow>(`${SERVER_KEY_SELECT} WHERE s.id = $1 AND s.deleted_at IS NULL`, [serverId])).rows[0];
  if (!row || row.private_key === null) return null;
  const cipher = columnCipher(tx, orgId, secret, "private_keys.private_key");
  const others = (await tx.execute<ServerKeyRow>(`${SERVER_KEY_SELECT} WHERE s."user" = $1 AND s.id <> $2 AND s.deleted_at IS NULL ORDER BY s.id`, [row.user, row.id])).rows;
  return removeAuthorizedKey(
    remote,
    { id: row.id, ip: row.ip, user: row.user, privateKeyId: row.private_key_id, sshHostKey: row.ssh_host_key, transferredAway: isTransferredAway(row), forceDisabled: row.force_disabled === true },
    await cipher.decrypt(row.private_key),
    others.map((o) => ({
      id: o.id,
      ip: o.ip,
      privateKeyId: o.private_key_id,
      fingerprint: o.fingerprint,
      privateKey: async () => (o.private_key === null ? null : cipher.decrypt(o.private_key).catch(() => null)),
      sshHostKey: o.ssh_host_key,
    })),
  );
}
