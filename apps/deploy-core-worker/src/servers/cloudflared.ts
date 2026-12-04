// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/ConfigureCloudflared.php,
// app/Listeners/CloudflareTunnelChangedNotification.php and app/Livewire/Server/CloudflareTunnel.php
// (automatedCloudflareConfig, normalizeSshDomain) (Apache-2.0), modified.
//
// DP-318: the automated Cloudflare Tunnel setup with a tunnel token ("Use an existing tunnel with its tunnel token").
// Coolify's ConfigureCloudflared writes a Compose file for cloudflared with the token, pulls the image, replaces the
// container and starts it (one remote_process); when the process ends, CloudflareTunnelChanged checks three times,
// five seconds apart, that the container is healthy, and only then marks the server as using the tunnel and sets its
// address to the SSH domain.
//
// Here the request writes the Compose file over the SSH executor (the token goes to the server and nowhere else), and
// a "cloudflared" instance of the server's Workflow runs the rest of ConfigureCloudflared's commands and the
// listener: its parameters carry the SSH domain, never the token. Its answer is the activity's log, read by the
// page's activity monitor as the Sysbox installation's is (sysboxInstallActivity()).
//
// DP-327: UpdateCloudflared (Update Cloudflare Tunnel) is the same instance with `mode: "update"`: the request finds
// the Compose file's directory over SSH (findConfigurationDirectory()), the Workflow runs the pull and the detached
// recreate, and no health check follows (Coolify's update dispatches no event).
import { withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { execBatch, instantRemoteProcess, remoteErrorMessage, sudoCommands, type ExecutorFetch } from "../executor.js";
import { loadServerConnection } from "../deployments/sql.js";
import { yamlDump, ymap } from "../deployments/yaml.js";
import { remoteCommandWithTimeout } from "../helpers/remote-process.js";
import { RESTART_MODE } from "../services/compose-helpers.js";
import { findServer, saveServer, setTunnel, transferredAway } from "../api-v1/server-settings.js";
import { rowValue } from "../api-v1/models.js";
import { sysboxInstallLog } from "./sysbox-install-job.js";

/** ConfigureCloudflared::DIRECTORY */
export const CLOUDFLARED_DIRECTORY = "/data/coolify/cloudflared";

/** CloudflareTunnel::normalizeSshDomain() */
export function normalizeSshDomain(domain: string): string {
  return domain.replaceAll("https://", "").replaceAll("http://", "").replaceAll("/", "").trim().toLowerCase();
}

/** ConfigureCloudflared's $config, as Yaml::dump($config, 12, 2) writes it. */
export function cloudflaredCompose(token: string): string {
  return yamlDump(
    ymap([
      [
        "services",
        ymap([
          [
            "coolify-cloudflared",
            ymap([
              ["container_name", "coolify-cloudflared"],
              ["image", "cloudflare/cloudflared:latest"],
              ["restart", RESTART_MODE],
              ["network_mode", "host"],
              ["command", "tunnel run"],
              ["environment", [`TUNNEL_TOKEN=${token}`, "TUNNEL_METRICS=127.0.0.1:60123"]],
              [
                "healthcheck",
                ymap([
                  ["test", ["CMD", "cloudflared", "tunnel", "--metrics", "127.0.0.1:60123", "ready"]],
                  ["interval", "5s"],
                  ["timeout", "30s"],
                  ["retries", 5],
                  ["start_period", "120s"],
                ]),
              ],
            ]),
          ],
        ]),
      ],
    ]),
    12,
    2,
  );
}

const utf8Base64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
};

/** ConfigureCloudflared's first commands: the Compose file, with the token, written on the server (the request). */
export function cloudflaredWriteCommands(token: string): string[] {
  return [`mkdir -p ${CLOUDFLARED_DIRECTORY}`, `cd ${CLOUDFLARED_DIRECTORY}`, `echo '${utf8Base64(cloudflaredCompose(token))}' | base64 -d | tee docker-compose.yml > /dev/null`];
}

/** The rest of ConfigureCloudflared's commands (the Workflow), from the Compose file's directory. */
export function cloudflaredStartCommands(): string[] {
  return [
    `cd ${CLOUDFLARED_DIRECTORY}`,
    "echo Pulling latest Cloudflare Tunnel image.",
    "docker compose pull",
    "echo Stopping existing Cloudflare Tunnel container.",
    "docker rm -f coolify-cloudflared || true",
    "echo Starting new Cloudflare Tunnel container.",
    `docker compose up --wait --wait-timeout 180 --remove-orphans || ${remoteCommandWithTimeout("docker logs coolify-cloudflared", 30)}`,
  ];
}

/** UpdateCloudflared::findConfigurationDirectory()'s command: the new directory, else older Coolify versions' /tmp one. */
export const CLOUDFLARED_FIND_DIRECTORY = `for dir in ${CLOUDFLARED_DIRECTORY} /tmp/cloudflared; do if [ -f "$dir/docker-compose.yml" ]; then echo "$dir"; break; fi; done`;

/** findConfigurationDirectory()'s RuntimeException. */
export const CLOUDFLARED_NO_CONFIGURATION = "The cloudflared configuration was not found on the server. Configure the tunnel again with the automated setup.";

/** The found directory (only the two known paths can be), or null: none. */
export function cloudflaredDirectoryOf(output: string | null): string | null {
  const directory = (output ?? "").trim();
  return directory === CLOUDFLARED_DIRECTORY || directory === "/tmp/cloudflared" ? directory : null;
}

/** UpdateCloudflared::handle()'s commands from the found directory: the recreate runs detached, after the session ends. */
export function cloudflaredUpdateCommands(directory: string): string[] {
  return [
    `cd ${directory}`,
    "echo Pulling latest Cloudflare Tunnel image.",
    "docker compose pull",
    "echo Recreating the Cloudflare Tunnel container in the background. SSH through the tunnel reconnects in a few seconds.",
    "nohup setsid sh -c 'sleep 2; docker compose up -d --force-recreate --remove-orphans' > /dev/null 2>&1 < /dev/null &",
  ];
}

/** CloudflareTunnelChangedNotification's health check of the container. */
export const CLOUDFLARED_HEALTH_COMMAND = 'docker inspect coolify-cloudflared | jq -e ".[0].State.Health.Status == \\"healthy\\""';

/** The listener's attempts and the seconds between them. */
export const CLOUDFLARED_HEALTH_ATTEMPTS = 3;
export const CLOUDFLARED_HEALTH_INTERVAL_SECONDS = 5;

/** What a step of the job may run for: the pull, the 180-second wait, the logs, and some more. */
export const CLOUDFLARED_STEP_MINUTES = 15;

export interface CloudflaredParams {
  kind: "cloudflared";
  /** The org's uuid. */
  orgId: string;
  serverId: string;
  serverUuid: string;
  /** The normalized SSH domain: the server's address once the tunnel is healthy. */
  sshDomain: string;
  /** DP-327: UpdateCloudflared from this directory instead of ConfigureCloudflared. */
  mode?: "update";
  directory?: string;
}

export interface CloudflaredDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
}

export interface CloudflaredSteps {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, seconds: number): Promise<void>;
}

/** The activity's answer, as the Sysbox installation's (`ran`, `message`, `output`), and whether the tunnel is on. */
export interface CloudflaredResult {
  ran: boolean;
  message: string | null;
  output: string;
  enabled: boolean;
}

/** Freeploy's line in the activity's log when the listener found the container unhealthy (Coolify logs it only). */
export const CLOUDFLARED_UNHEALTHY = "Cloudflare Tunnels container failed all health checks.";

async function connection(deps: CloudflaredDeps, params: CloudflaredParams) {
  const db = deps.db();
  try {
    return await withOrg(db, params.orgId, (tx) => loadServerConnection(tx, params.orgId, deps.secret, params.serverId));
  } finally {
    await db.dispose();
  }
}

export async function runCloudflaredJob(steps: CloudflaredSteps, deps: CloudflaredDeps, params: CloudflaredParams): Promise<CloudflaredResult> {
  const update = params.mode === "update";
  const commands = update ? cloudflaredUpdateCommands(cloudflaredDirectoryOf(params.directory ?? null) ?? CLOUDFLARED_DIRECTORY) : cloudflaredStartCommands();
  // remote_process(): the commands, each output line kept for the activity log; the finish event runs whatever they answer.
  const ran = JSON.parse(
    await steps.do(update ? "update cloudflared" : "configure cloudflared", async () => {
      const loaded = await connection(deps, params);
      if (!loaded) return JSON.stringify({ ran: false, message: "The server has no private key.", output: "" });
      const lines: string[] = [];
      try {
        const r = await execBatch(deps.executorFetch(loaded.serverUuid), loaded.conn, sudoCommands(loaded.conn, commands), CLOUDFLARED_STEP_MINUTES * 60 - 60, (_stream, line) => void lines.push(line));
        const message = r.error ?? (r.exitCode !== 0 ? remoteErrorMessage(r.stderr.join("\n"), r.exitCode) : null);
        return JSON.stringify({ ran: message === null, message: message === null ? null : message.slice(0, 500), output: sysboxInstallLog(lines) });
      } catch (e) {
        return JSON.stringify({ ran: false, message: (e instanceof Error ? e.message : String(e)).slice(0, 500), output: sysboxInstallLog(lines) });
      }
    }),
  ) as Omit<CloudflaredResult, "enabled">;
  // UpdateCloudflared: no finish event; the tunnel stays as it is.
  if (update) return { ...ran, enabled: true };

  // CloudflareTunnelChangedNotification: three health checks, five seconds apart.
  let healthy = false;
  for (let i = 1; i <= CLOUDFLARED_HEALTH_ATTEMPTS && !healthy; i++) {
    healthy = await steps.do(`health check ${i}`, async () => {
      const loaded = await connection(deps, params);
      if (!loaded) return false;
      try {
        const r = await instantRemoteProcess(deps.executorFetch(loaded.serverUuid), loaded.conn, [CLOUDFLARED_HEALTH_COMMAND], { throwError: false });
        return r.output === "true";
      } catch {
        return false;
      }
    });
    if (!healthy && i < CLOUDFLARED_HEALTH_ATTEMPTS) await steps.sleep(`wait ${i}`, CLOUDFLARED_HEALTH_INTERVAL_SECONDS);
  }
  if (!healthy) {
    const output = ran.output ? `${ran.output}\n${CLOUDFLARED_UNHEALTHY}` : CLOUDFLARED_UNHEALTHY;
    return { ...ran, output, enabled: false };
  }

  const enabled = await steps.do("enable tunnel", async () => {
    const db = deps.db();
    try {
      return await withOrg(db, params.orgId, async (tx) => {
        const f = await findServer(tx, params.serverUuid);
        if (!f || transferredAway(f)) return false;
        // settings->update(['is_cloudflare_tunnel' => true]); its updated hook forgets the host key.
        const after = await setTunnel(tx, f, true);
        // Only when the address is not already the SSH domain, and the domain is not empty.
        if (params.sshDomain !== "" && String(rowValue(after.server, "ip") ?? "") !== params.sshDomain) await saveServer(tx, after, { ip: params.sshDomain });
        return true;
      });
    } finally {
      await db.dispose();
    }
  });
  return { ...ran, enabled };
}

type ServerWorkflow = { create(options: { id: string; params: CloudflaredParams }): Promise<unknown> };

/** One configuration (and one update, `u`) per server and minute. */
export const cloudflaredInstanceId = (serverUuid: string, at: Date, update = false): string => `cloudflared-${serverUuid}-${update ? "u" : ""}${Math.floor(at.getTime() / 60_000).toString(36)}`;

/** An activity id of this server's configurations only. */
export const isCloudflaredOf = (serverUuid: string, id: string): boolean =>
  id.startsWith(`cloudflared-${serverUuid}-`) && /^[0-9a-z]{1,12}$/.test(id.slice(`cloudflared-${serverUuid}-`.length));

/** The configuration's Activity: the instance id. */
export async function dispatchCloudflared(workflow: ServerWorkflow, params: CloudflaredParams, at: Date = new Date()): Promise<string> {
  const id = cloudflaredInstanceId(params.serverUuid, at, params.mode === "update");
  await workflow.create({ id, params });
  return id;
}
