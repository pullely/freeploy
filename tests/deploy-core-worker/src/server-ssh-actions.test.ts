// Server-page actions over the SSH executor (DP-150): the destination networks (create, remove, scan), the Docker
// registry logins (read, docker login with the password on stdin, check, logout), the CA certificate written to the
// server, the SSH key removed from authorized_keys, and the proxy started when the API changes the proxy type. Each
// runs against a fake apps/ssh-executor (POST /exec, NDJSON); the commands are held to Coolify's (goldens from its
// PHP in fixtures/server-ssh-actions, made with Coolify's own helpers), and without the executor each still answers
// what it answered before.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { serverRemote, type ServerRemoteOf } from "@deploy-core-worker/servers/remote";
import { addDestination, deleteDestination, DESTINATION_MESSAGES, NETWORK_LS_COMMAND, scanDestinations, type DestinationStore } from "@deploy-core-worker/destinations/service";
import { checkRegistryLogin, loginOnServer, loginOnServers, logoutFromRegistry, registriesCard, remoteDockerConfigReader, REGISTRY_MESSAGES, type RegistryStore } from "@deploy-core-worker/registries/service";
import { checkLoginCommand, loginCommand, logoutCommand, READ_CONFIG } from "@deploy-core-worker/registries/commands";
import { regenerateCaCertificate, CA_CERTIFICATE_MESSAGES, type CaCertificateStore } from "@deploy-core-worker/ssl/ca-certificate";
import { caCertificateFileCommands } from "@deploy-core-worker/ssl/ssl-helper";
import { canRunOn, isUsedOnSameHost, publicKeyBody, removeAuthorizedKey, removePublicKeyCommands, type AuthorizedKeysServer, type OtherServer } from "@deploy-core-worker/servers/authorized-keys";
import { dockerNetworkRemoveCommand } from "@deploy-core-worker/helpers/docker";
import { dockerProxyNetworkEnsureCommand } from "@deploy-core-worker/helpers/proxy";
import { fingerprintSha256, generateSSHKey } from "@deploy-core-worker/keys/ssh-keys";
import type { FieldCipher } from "@deploy-core-worker/servers/settings";
import type { DeployDestinationRow, DeployServerRow, DeploySslCertificateWithSecretRow } from "@saas/db/deploy";
import { productName } from "./product-name.js";

const golden = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "server-ssh-actions", "php-goldens.json"), "utf8")) as { authorizedKeysRemove: string[]; networkRemove: string; networkEnsure: string };

const CONN = { host: "203.0.113.10", port: 22, user: "root", privateKey: "KEY", hostKey: "ssh-ed25519 AAAA" };

type Answer = { out?: string; err?: string; exit?: number; error?: string };

/** apps/ssh-executor's POST /exec: every batch is recorded; `answer` picks the reply of a batch. */
function fakeExecutor(answer: (commands: string[]) => Answer = () => ({})) {
  const batches: string[][] = [];
  const bodies: string[] = [];
  const fetch: ExecutorFetch = async (path, init) => {
    expect(path).toBe("/exec");
    bodies.push(init.body);
    const commands = (JSON.parse(init.body) as { commands: string[] }).commands;
    batches.push(commands);
    const a = answer(commands);
    const events: unknown[] = [{ t: "hostkey", key: CONN.hostKey }];
    for (const line of (a.out ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "out", line });
    for (const line of (a.err ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "err", line });
    events.push(a.error ? { t: "error", code: 255, message: a.error } : { t: "exit", code: a.exit ?? 0 });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  const remote: ServerRemoteOf = async () => serverRemote(fetch, async () => CONN);
  return { batches, bodies, remote };
}

function serverRow(over: Partial<DeployServerRow> = {}): DeployServerRow {
  return {
    id: 1, uuid: "srvaaaaaaaaaaaaaaaaaaaaa", name: "prod-1", description: null, ip: "203.0.113.10", port: 22, user: "root", private_key_id: 100, private_key_uuid: null,
    proxy: {}, validation_logs: null, server_metadata: null, is_validating: false, hetzner_server_id: null, vultr_instance_id: null,
    hostinger_virtual_machine_id: null, created_at: null, updated_at: null, settings_id: 1, is_reachable: true, is_usable: true, force_disabled: false,
    is_swarm_manager: false, is_swarm_worker: false, is_build_server: false, server_role: "both", connection_timeout: 10, wildcard_domain: null,
    public_ipv4: null, public_ipv6: null, server_timezone: "UTC", is_metrics_enabled: false, is_sentinel_enabled: true, is_image_scan_enabled: false,
    ssh_host_key_pending: null, is_cloudflare_tunnel: false, org_uses_swarm: false,
    ...over,
  };
}

describe("the commands are Coolify's", () => {
  it("removing and creating a destination's network (dockerNetworkRemoveCommand, dockerProxyNetworkEnsureCommand)", () => {
    expect(dockerNetworkRemoveCommand("net'work")).toBe(golden.networkRemove);
    expect(dockerProxyNetworkEnsureCommand("net'work")).toBe(golden.networkEnsure);
  });

  it("removing a key from authorized_keys (AuthorizedKeys::removePublicKey under runLocked)", () => {
    expect(removePublicKeyCommands("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIO'x")).toEqual(golden.authorizedKeysRemove);
  });

  it("docker login, the login check and docker logout (DockerRegistryLogins)", () => {
    expect(loginCommand("docker.io", "me", "pa'ss")).toBe(`echo 'cGEnc3M=' | base64 -d | docker --config "$HOME/.docker" login --username 'me' --password-stdin`);
    expect(loginCommand("ghcr.io", "o'neil", "x")).toBe(`echo 'eA==' | base64 -d | docker --config "$HOME/.docker" login --username 'o'\\''neil' --password-stdin 'ghcr.io'`);
    expect(checkLoginCommand("registry.example.com:5000")).toBe(`docker --config "$HOME/.docker" login 'registry.example.com:5000' </dev/null`);
    expect(logoutCommand("docker.io")).toBe('docker --config "$HOME/.docker" logout');
    expect(READ_CONFIG).toBe('cat "$HOME/.docker/config.json" 2>/dev/null || true');
  });
});

// ── destinations ────────────────────────────────────────────────────────────

function destinationRow(over: Partial<DeployDestinationRow> = {}): DeployDestinationRow {
  return { id: 7, uuid: "dstaaaaaaaaaaaaaaaaaaaaa", name: "prod-1-web", network: "web", type: "standalone", server_id: 1, server_uuid: "srvaaaaaaaaaaaaaaaaaaaaa", server_name: "prod-1", server_ip: "203.0.113.10", created_at: null, updated_at: null, ...over };
}

function destinationStore(rows: DeployDestinationRow[], server = serverRow()) {
  const deleted: Array<string | number> = [];
  const inserted: unknown[] = [];
  const store: DestinationStore = {
    usableServers: async () => [],
    listUsable: async () => rows,
    listForServer: async () => rows,
    findByUuid: async (uuid) => rows.find((r) => r.uuid === uuid) ?? null,
    findServer: async (uuid) => (uuid === server.uuid ? server : null),
    networkExists: async (type, _id, network) => rows.some((r) => r.type === type && r.network === network),
    insert: async (d) => {
      inserted.push(d);
      return destinationRow({ uuid: d.uuid, name: d.name, network: d.network, type: d.type });
    },
    rename: async () => true,
    delete: async (_type, id) => {
      deleted.push(id);
      return true;
    },
    isAttached: async () => false,
    resources: async () => [],
  };
  return { store, deleted, inserted };
}

describe("destinations over SSH", () => {
  it("add: the row, then the network created and the proxy connected, whatever the server answers", async () => {
    const x = fakeExecutor(() => ({ err: "Cannot connect to the Docker daemon", exit: 1 }));
    const s = destinationStore([]);
    const created = await addDestination({ store: s.store, remote: x.remote }, "srvaaaaaaaaaaaaaaaaaaaaa", { name: "prod-1-api", network: "api" });
    expect(created).toMatchObject({ unavailable: null });
    expect(s.inserted).toHaveLength(1);
    expect(x.batches).toEqual([[dockerProxyNetworkEnsureCommand("api"), "docker network connect 'api' coolify-proxy >/dev/null 2>&1 || true"]]);
    // Without the executor: stored, and the step reported as not available yet.
    const none = await addDestination({ store: destinationStore([]).store, remote: null }, "srvaaaaaaaaaaaaaaaaaaaaa", { name: "prod-1-api", network: "api" });
    expect(none).toMatchObject({ unavailable: DESTINATION_MESSAGES.createNetworkUnavailable });
  });

  it("add on a Swarm server: no command", async () => {
    const x = fakeExecutor();
    const s = destinationStore([], serverRow({ is_swarm_manager: true }));
    expect(await addDestination({ store: s.store, remote: x.remote }, "srvaaaaaaaaaaaaaaaaaaaaa", { name: "n", network: "ov" })).toMatchObject({ unavailable: null });
    expect(x.batches).toEqual([]);
  });

  it("delete: the proxy disconnected (any answer), the network removed, then the row; a failure keeps the row", async () => {
    const ok = fakeExecutor((c) => (c[0]!.startsWith("docker network disconnect") ? { err: "not connected", exit: 1 } : {}));
    const s = destinationStore([destinationRow()]);
    expect(await deleteDestination({ store: s.store, remote: ok.remote }, "dstaaaaaaaaaaaaaaaaaaaaa")).toBe(true);
    expect(ok.batches).toEqual([["docker network disconnect 'web' coolify-proxy"], [dockerNetworkRemoveCommand("web")]]);
    expect(s.deleted).toEqual([7]);

    const failing = fakeExecutor((c) => (c[0]!.startsWith("bash -c") ? { err: "Error response from daemon: error while removing network: network web has active endpoints", exit: 1 } : {}));
    const kept = destinationStore([destinationRow()]);
    await expect(deleteDestination({ store: kept.store, remote: failing.remote }, "dstaaaaaaaaaaaaaaaaaaaaa")).rejects.toMatchObject({ message: "Error response from daemon: error while removing network: network web has active endpoints", status: 422 });
    expect(kept.deleted).toEqual([]);

    await expect(deleteDestination({ store: destinationStore([destinationRow()]).store, remote: null }, "dstaaaaaaaaaaaaaaaaaaaaa")).rejects.toMatchObject({ message: DESTINATION_MESSAGES.removeNetworkUnavailable, status: 501 });
  });

  it("scan: docker network ls, without bridge, host, none and the networks already added", async () => {
    const lines = ["bridge", "host", "none", "web", "coolify", "extra"].map((Name) => JSON.stringify({ Name, Driver: "bridge", ID: Name.slice(0, 3), Scope: "local" })).join("\n");
    const x = fakeExecutor(() => ({ out: lines }));
    const s = destinationStore([destinationRow(), destinationRow({ id: 8, uuid: "dstbbbbbbbbbbbbbbbbbbbbb", network: "coolify" })]);
    const scanned = await scanDestinations({ store: s.store, remote: x.remote }, "srvaaaaaaaaaaaaaaaaaaaaa");
    expect(x.batches).toEqual([[NETWORK_LS_COMMAND]]);
    expect(scanned).toEqual({ networks: [{ Name: "extra", Driver: "bridge", ID: "ext", Scope: "local" }], message: "Scan done." });
    // Nothing new, or output that is not JSON: Coolify's other toast.
    const empty = fakeExecutor(() => ({ out: "not json" }));
    expect(await scanDestinations({ store: s.store, remote: empty.remote }, "srvaaaaaaaaaaaaaaaaaaaaa")).toEqual({ networks: [], message: "No new destinations found on this server." });
    await expect(scanDestinations({ store: s.store, remote: null }, "srvaaaaaaaaaaaaaaaaaaaaa")).rejects.toMatchObject({ status: 501 });
    expect(await scanDestinations({ store: s.store, remote: x.remote }, "srvzzzzzzzzzzzzzzzzzzzzz")).toBe(false);
  });
});

// ── registries ──────────────────────────────────────────────────────────────

function registryStore(servers = [serverRow(), serverRow({ id: 2, uuid: "srvbbbbbbbbbbbbbbbbbbbbb", name: "prod-2" })]): RegistryStore {
  return {
    servers: async () => servers.map((s) => ({ ...s })) as never,
    findServer: async (uuid) => servers.find((s) => s.uuid === uuid) ?? null,
    imageUsers: async () => [],
    buildApplications: async () => [],
  };
}

const LOGIN = { registry: "ghcr.io", username: "octo", password: "ghp_secret'1", edit: false };

describe("registries over SSH", () => {
  it("reads each server's Docker config for its card", async () => {
    const config = JSON.stringify({ auths: { "ghcr.io": { auth: btoa("octo:x") } } });
    const x = fakeExecutor(() => ({ out: config }));
    const store = registryStore();
    const card = await registriesCard({ store, readDockerConfig: remoteDockerConfigReader(store, x.remote), remote: x.remote }, serverRow());
    expect(x.batches).toEqual([[READ_CONFIG]]);
    expect(card.error).toBeNull();
    expect(card.registries).toEqual([{ registry: "ghcr.io", logged_in: true, source: "auths", username: "octo", used_by: [] }]);
  });

  it("docker login on a server: the password only base64 inside the batch, never in an answer", async () => {
    const x = fakeExecutor(() => ({ out: "Login Succeeded" }));
    const store = registryStore();
    expect(await loginOnServer({ store, readDockerConfig: null, remote: x.remote }, "srvaaaaaaaaaaaaaaaaaaaaa", LOGIN)).toEqual({ message: "Logged in to ghcr.io." });
    expect(x.batches).toEqual([[loginCommand("ghcr.io", "octo", "ghp_secret'1")]]);
    expect(x.bodies[0]).not.toContain("ghp_secret");
    expect(await loginOnServer({ store, readDockerConfig: null, remote: x.remote }, "srvaaaaaaaaaaaaaaaaaaaaa", { ...LOGIN, edit: true })).toEqual({ message: "Updated the login for ghcr.io." });
    expect(await loginOnServer({ store, readDockerConfig: null, remote: x.remote }, "srvzzzzzzzzzzzzzzzzzzzzz", LOGIN)).toBe(false);
    await expect(loginOnServer({ store, readDockerConfig: null, remote: null }, "srvaaaaaaaaaaaaaaaaaaaaa", LOGIN)).rejects.toMatchObject({ message: REGISTRY_MESSAGES.loginUnavailable, status: 501 });
  });

  it("a failed login: docker's error lines without the noise, the secrets masked", async () => {
    const encoded = btoa("ghp_secret'1");
    const x = fakeExecutor(() => ({
      err: `WARNING! Your password will be stored unencrypted\nError response from daemon: Get "https://ghcr.io/v2/": denied: ghp_secret'1 ${encoded}`,
      out: "Login did not succeed, error: something",
      exit: 1,
    }));
    const store = registryStore();
    await expect(loginOnServer({ store, readDockerConfig: null, remote: x.remote }, "srvaaaaaaaaaaaaaaaaaaaaa", LOGIN)).rejects.toMatchObject({
      title: "Login failed.",
      message: 'Error response from daemon: Get "https://ghcr.io/v2/": denied: *** ***',
      status: 422,
    });
  });

  it("the overview: each chosen server, the failures by server name", async () => {
    const x = fakeExecutor(() => ({}));
    let n = 0;
    const flaky: ServerRemoteOf = async (id) =>
      serverRemote(async () => {
        n++;
        const events = String(id) === "2" ? [{ t: "err", line: "Error: unauthorized" }, { t: "exit", code: 1 }] : [{ t: "exit", code: 0 }];
        return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
      }, async () => CONN);
    const store = registryStore();
    expect(await loginOnServers({ store, readDockerConfig: null, remote: x.remote }, ["srvaaaaaaaaaaaaaaaaaaaaa", "srvbbbbbbbbbbbbbbbbbbbbb"], LOGIN)).toEqual({ message: "Logged in to ghcr.io." });
    expect(x.batches).toHaveLength(2);
    await expect(loginOnServers({ store, readDockerConfig: null, remote: flaky }, ["srvaaaaaaaaaaaaaaaaaaaaa", "srvbbbbbbbbbbbbbbbbbbbbb"], LOGIN)).rejects.toMatchObject({ title: "Login failed on some servers.", message: "prod-2: Error: unauthorized" });
    expect(n).toBe(2);
  });

  it("check: only a registry the card shows as logged in; the answer is the row's check", async () => {
    const config = JSON.stringify({ auths: { "ghcr.io": { auth: btoa("octo:x") } } });
    const x = fakeExecutor((c) => (c[0] === READ_CONFIG ? { out: config } : {}));
    const store = registryStore();
    const ctx = { store, readDockerConfig: null, remote: x.remote };
    expect(await checkRegistryLogin(ctx, "srvaaaaaaaaaaaaaaaaaaaaa", "ghcr.io")).toEqual({ check: { ok: true, message: "The login works." }, message: "The login for ghcr.io works." });
    expect(x.batches).toEqual([[READ_CONFIG], [checkLoginCommand("ghcr.io")]]);
    expect(await checkRegistryLogin(ctx, "srvaaaaaaaaaaaaaaaaaaaaa", "quay.io")).toEqual({ check: null, message: null });
    expect(x.batches).toHaveLength(3);
    const failing = fakeExecutor((c) => (c[0] === READ_CONFIG ? { out: config } : { exit: 1 }));
    await expect(checkRegistryLogin({ ...ctx, remote: failing.remote }, "srvaaaaaaaaaaaaaaaaaaaaa", "ghcr.io")).rejects.toMatchObject({ title: "The login for ghcr.io does not work.", message: "There is no saved login for ghcr.io on this server." });
  });

  it("logout: docker logout, Coolify's toasts", async () => {
    const x = fakeExecutor();
    const store = registryStore();
    expect(await logoutFromRegistry({ store, readDockerConfig: null, remote: x.remote }, "srvaaaaaaaaaaaaaaaaaaaaa", "https://index.docker.io/v1/")).toEqual({ message: "Deleted the login for docker.io." });
    expect(x.batches).toEqual([[logoutCommand("docker.io")]]);
    const failing = fakeExecutor(() => ({ error: "dial tcp: connection refused" }));
    await expect(logoutFromRegistry({ store, readDockerConfig: null, remote: failing.remote }, "srvaaaaaaaaaaaaaaaaaaaaa", "ghcr.io")).rejects.toMatchObject({ title: "Logout failed.", message: "dial tcp: connection refused" });
    await expect(logoutFromRegistry({ store, readDockerConfig: null, remote: null }, "srvaaaaaaaaaaaaaaaaaaaaa", "ghcr.io")).rejects.toMatchObject({ status: 501 });
  });
});

// ── the CA certificate ──────────────────────────────────────────────────────

const cipher: FieldCipher = { encrypt: async (c, p) => `enc[${c}]:${p}`, decrypt: async (c, s) => s.slice(`enc[${c}]:`.length) };

function caStore(): CaCertificateStore {
  let row: DeploySslCertificateWithSecretRow | null = null;
  return {
    findServer: async (uuid) => (uuid === "srvaaaaaaaaaaaaaaaaaaaaa" ? serverRow() : null),
    findCa: async () => row,
    replaceCa: async (serverId, c) => {
      row = {
        id: 1, ssl_certificate: c.sslCertificate, ssl_private_key: c.sslPrivateKey, configuration_dir: null, mount_path: null, resource_type: null, resource_id: null, server_id: serverId,
        common_name: c.commonName, subject_alternative_names: c.subjectAlternativeNames, valid_until: c.validUntil.toISOString(), is_ca_certificate: true, created_at: null, updated_at: null,
      } as DeploySslCertificateWithSecretRow;
      return row;
    },
    updateCertificate: async () => true,
  };
}

describe("the CA certificate written to the server", () => {
  it("writes the new certificate with SslHelper::caCertificateFileCommands", async () => {
    const x = fakeExecutor();
    const saved = (await regenerateCaCertificate({ store: caStore(), cipher, remote: x.remote }, "srvaaaaaaaaaaaaaaaaaaaaa"))!;
    expect(saved.unavailable).toBeNull();
    expect(saved.deferred).toEqual([CA_CERTIFICATE_MESSAGES.regenerateDeferred]);
    expect(x.batches).toEqual([caCertificateFileCommands(saved.certificateContent)]);
  });

  it("keeps the change when the write fails, and says so", async () => {
    const x = fakeExecutor(() => ({ err: "tee: /data/coolify/ssl/coolify-ca.crt: Permission denied", exit: 1 }));
    const saved = (await regenerateCaCertificate({ store: caStore(), cipher, remote: x.remote }, "srvaaaaaaaaaaaaaaaaaaaaa"))!;
    expect(saved).toMatchObject({ stored: true, unavailable: "The CA certificate is saved, but writing it to the server failed: tee: /data/coolify/ssl/coolify-ca.crt: Permission denied" });
  });
});

// ── the SSH key in authorized_keys ──────────────────────────────────────────

function keyServer(over: Partial<AuthorizedKeysServer> = {}): AuthorizedKeysServer {
  return { id: 1, ip: "203.0.113.10", user: "root", privateKeyId: 100, sshHostKey: "ssh-ed25519 HOSTA", transferredAway: false, forceDisabled: false, ...over };
}
function other(over: Partial<OtherServer> = {}): OtherServer {
  return { id: 2, ip: "198.51.100.7", privateKeyId: 100, fingerprint: null, privateKey: async () => null, sshHostKey: "ssh-ed25519 HOSTB", ...over };
}

describe("AuthorizedKeys::remove", () => {
  it("removes every line with the public key, under the lock", async () => {
    const key = await generateSSHKey("ed25519");
    const body = await publicKeyBody(key.private);
    expect(body).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+$/);
    const x = fakeExecutor();
    const remote = (await x.remote(1))!;
    expect(await removeAuthorizedKey(remote, keyServer(), key.private, [])).toBe(true);
    expect(x.batches).toEqual([removePublicKeyCommands(body)]);
    // A failure is the server's message.
    const failing = fakeExecutor(() => ({ err: "Another authorized_keys edit is running; try again later.", exit: 1 }));
    await expect(removeAuthorizedKey((await failing.remote(1))!, keyServer(), key.private, [])).rejects.toThrow("Another authorized_keys edit is running; try again later.");
  });

  it("keeps the key while another record of the same machine and user uses it, and runs nothing then", async () => {
    const key = await generateSSHKey("ed25519");
    const fp = await fingerprintSha256(key.private);
    const s = keyServer();
    // Same address.
    expect(await isUsedOnSameHost(s, fp, 100, [other({ ip: "203.0.113.10" })])).toBe(true);
    // Same pinned host key, or one of the two has none: possibly the same machine.
    expect(await isUsedOnSameHost(s, fp, 100, [other({ sshHostKey: "ssh-ed25519 HOSTA comment" })])).toBe(true);
    expect(await isUsedOnSameHost(s, fp, 100, [other({ sshHostKey: null })])).toBe(true);
    // A host name is never resolved: kept.
    expect(await isUsedOnSameHost(s, fp, 100, [other({ ip: "db.example.com" })])).toBe(true);
    // Different addresses and host keys: another machine.
    expect(await isUsedOnSameHost(s, fp, 100, [other()])).toBe(false);
    // Another key record with the same key material counts; another key does not.
    expect(await isUsedOnSameHost(s, fp, 100, [other({ ip: "203.0.113.10", privateKeyId: 101, fingerprint: fp })])).toBe(true);
    expect(await isUsedOnSameHost(s, fp, 100, [other({ ip: "203.0.113.10", privateKeyId: 101, privateKey: async () => key.private })])).toBe(true);
    expect(await isUsedOnSameHost(s, fp, 100, [other({ ip: "203.0.113.10", privateKeyId: 101, fingerprint: "other" })])).toBe(false);
    const x = fakeExecutor();
    expect(await removeAuthorizedKey((await x.remote(1))!, s, key.private, [other({ ip: "203.0.113.10" })])).toBe(false);
    expect(x.batches).toEqual([]);
  });

  it("never runs on a server another instance manages, a placeholder address or a disabled server", async () => {
    expect(canRunOn(keyServer())).toBe(true);
    for (const over of [{ transferredAway: true }, { ip: "1.2.3.4" }, { forceDisabled: true }]) {
      expect(canRunOn(keyServer(over))).toBe(false);
      const x = fakeExecutor();
      await expect(removeAuthorizedKey((await x.remote(1))!, keyServer(over), "KEY", [])).rejects.toThrow(productName("Coolify does not run commands on this server."));
      expect(x.batches).toEqual([]);
    }
  });
});
