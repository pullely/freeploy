// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Project/Shared/ExecuteContainerCommand.php (mount,
// loadContainers, containerTarget, connectToServer, connectToContainer), app/Livewire/Project/Shared/Terminal.php
// (sendTerminalCommand), app/Services/TerminalSessionService.php (issue, redeem), app/Models/Server.php
// (isTerminalEnabled, isForceDisabled, isTransferredAway, isFunctional) and
// resources/views/livewire/project/shared/execute-container-command.blade.php (the empty states) (Apache-2.0), modified.
//
// DP-192: the Terminal pages of a server, an application, a standalone database and a service. Coolify's page lists the
// running containers on the resource's functional servers whose terminal is enabled, and a choice of one (or the
// server) asks Terminal::sendTerminalCommand() for a one-time token, which the browser hands the terminal server;
// redeem() checks it all again and gives the terminal server the SSH command. Here a POST of the page answers the
// token (kept by the server's SshSession, terminal/tokens.ts), and the WebSocket that brings it back is redeemed by
// redeemTerminal(): the grant, then the same checks, then the connection and the remote command for apps/ssh-executor.
//
// Modified: the containers come from `docker ps` by the resource's owner labels on each server (the runtime Logs page's
// listing, runtime-logs/page.ts) instead of Coolify's per-kind lookups, and a POST lists them again to check that the
// chosen one is the resource's (Coolify keeps the list in the component's #[Locked] state).
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { findServerByUuid } from "@saas/db/deploy";
import type { Env } from "../env.js";
import type { ExecutorConn } from "../executor.js";
import { rowValue } from "../api-v1/models.js";
import { findServer, functional, transferredAway, type Found } from "../api-v1/server-settings.js";
import { containerData, containersOwnedBy } from "../servers/container-logs.js";
import type { ServerRemote, ServerRemoteOf } from "../servers/remote.js";
import { loadServerConnection } from "../deployments/sql.js";
import { serverShow, type ServerShow } from "../servers/service.js";
import { loadLogResource, type LogResourceKind } from "../runtime-logs/page.js";
import {
  isValidContainerName,
  keepsStdinOpenCommand,
  randomTerminalToken,
  resolveTerminalMode,
  shellAvailabilityCommand,
  terminalCommand,
  terminalTokenKey,
  TERMINAL_MESSAGES,
  TERMINAL_TOKEN_TTL_SECONDS,
  type TerminalMode,
} from "./commands.js";
import type { TerminalGrant } from "./tokens.js";

export const TERMINAL_PAGE_MESSAGES = {
  ...TERMINAL_MESSAGES,
  selectContainer: "Please select a container.",
  containerNotFound: "Container not found.",
  /** execute-container-command.blade.php's empty states. */
  serverUnavailable: "This server is not functional or terminal access is disabled.",
  resourceUnavailable: "No containers are running, or terminal access is disabled on the destination server.",
} as const;

export interface TerminalContext {
  tx: SqlExecutor;
  orgId: string;
  env: Pick<Env, "DEPLOY_ENCRYPTION_KEY">;
  /** The org's servers over the SSH executor; null when the worker has none. */
  remote: ServerRemoteOf | null;
}

/** Who asks: the grant is bound to them (issue(): user_id and team_id). */
export interface TerminalActor {
  subjectId: string;
  subjectType: string;
  /** DP-235: the sign-in session the page was opened with; the session check ends the terminal when it is revoked. */
  sessionId?: string;
  /** DP-254: issue()'s client_ip() and userAgent(): the browser's, kept for the audit lines. */
  clientIp?: string;
  userAgent?: string;
}

/** Keeps a grant in the server's SshSession (POST /__terminal/issue); replaceable for tests. */
export type GrantIssuer = (serverUuid: string, key: string, grant: TerminalGrant) => Promise<void>;

const setting = (f: Found, k: string): unknown => rowValue(f.settings, k);
/** Server::isTerminalEnabled() */
export const terminalEnabled = (f: Found): boolean => setting(f, "is_terminal_enabled") === true;
/** Server::isForceDisabled() */
export const forceDisabled = (f: Found): boolean => setting(f, "force_disabled") === true;

/** sendTerminalCommand()'s and redeem()'s server checks: null when a terminal may be opened on it. */
export function terminalServerRefusal(f: Found): string | null {
  if (!terminalEnabled(f) || forceDisabled(f) || transferredAway(f)) return TERMINAL_PAGE_MESSAGES.disabled;
  return null;
}

/** getContainerStatus($server, $container): State.Status, a swarm service's replicas, else "exited". */
async function containerStatus(remote: ServerRemote, f: Found, container: string): Promise<string> {
  const swarm = setting(f, "is_swarm_manager") === true || setting(f, "is_swarm_worker") === true;
  const data = await containerData((commands, throwError, timeout) => remote.run(commands, throwError, timeout), swarm, container);
  if (!data) return "exited";
  if (swarm) {
    const [active, total] = String(data.Replicas ?? "").split("/").map((p) => Number(/^\s*[+-]?\d+/.exec(p)?.[0] ?? 0));
    return active === (total ?? 0) ? "running" : "starting";
  }
  const status = (data.State as { Status?: unknown } | undefined)?.Status;
  return typeof status === "string" ? status : "exited";
}

/** Server::isNonRoot()'s user, for the commands' sudo. */
const sshUser = (f: Found): string => String(rowValue(f.server, "user") ?? "root");

// ── the server's page ───────────────────────────────────────────────────────

export interface ServerTerminalPage {
  /** The server for the navbar and the sidebar (as every server page answers it). */
  server: ServerShow;
  canUpdate: true;
  isTerminalEnabled: boolean;
  isFunctional: boolean;
  /** null when the terminal can be opened; the empty state's text otherwise. */
  unavailable: string | null;
}

/** ExecuteContainerCommand::mount() for a server: the page shows the terminal when it is functional and enabled. */
export async function showServerTerminal(ctx: TerminalContext, uuid: string): Promise<ServerTerminalPage | null> {
  const row = await findServerByUuid(ctx.tx, uuid);
  const f = row ? await findServer(ctx.tx, uuid) : null;
  if (!row || !f) return null;
  const isFunctional = functional(f);
  let unavailable: string | null = null;
  if (!terminalEnabled(f) || !isFunctional) unavailable = TERMINAL_PAGE_MESSAGES.serverUnavailable;
  else if (!ctx.remote) unavailable = TERMINAL_PAGE_MESSAGES.unavailable;
  return { server: serverShow(row), canUpdate: true, isTerminalEnabled: terminalEnabled(f), isFunctional, unavailable };
}

// ── a resource's page ───────────────────────────────────────────────────────

export interface TerminalContainerOption {
  /** containerTarget(): "{server uuid}:{container name}". */
  value: string;
  label: string;
  server: string;
  container: string;
}

export interface ResourceTerminalPage {
  resource: { kind: LogResourceKind; uuid: string; name: string };
  containers: TerminalContainerOption[];
  /** The one container connected to at once (loadContainers(): a single container). */
  autoConnect: string | null;
  unavailable: string | null;
  /** A server whose containers could not be listed. */
  errors: Array<{ server: string; name: string; error: string }>;
}

interface Listed {
  options: TerminalContainerOption[];
  errors: ResourceTerminalPage["errors"];
  resource: { kind: LogResourceKind; uuid: string; name: string };
}

/** loadContainers(): the running containers on the resource's functional servers with the terminal enabled. */
async function listContainers(ctx: TerminalContext, kind: LogResourceKind, uuid: string): Promise<Listed | null> {
  const r = await loadLogResource(ctx.tx, kind, uuid);
  if (!r) return null;
  const options: TerminalContainerOption[] = [];
  const errors: ResourceTerminalPage["errors"] = [];
  for (const server of r.servers.filter((s) => s.functional)) {
    const f = await findServer(ctx.tx, server.uuid);
    if (!f || !terminalEnabled(f)) continue;
    let names: string[] = [];
    if (server.swarm && kind === "application") names = [`${r.uuid}_${r.uuid}`];
    else {
      const remote = ctx.remote ? await ctx.remote(server.id) : null;
      if (!remote) {
        errors.push({ server: server.uuid, name: server.name, error: TERMINAL_PAGE_MESSAGES.unavailable });
        continue;
      }
      try {
        const owned = await containersOwnedBy((commands, throwError, timeout) => remote.run(commands, throwError, timeout), kind, r.uuid);
        names = owned.filter((c) => String(c.State ?? "").toLowerCase() === "running").map((c) => String(c.Names ?? ""));
      } catch (e) {
        errors.push({ server: server.uuid, name: server.name, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
    }
    for (const name of names) if (isValidContainerName(name)) options.push({ value: `${server.uuid}:${name}`, label: `${name} · ${server.name}`, server: server.uuid, container: name });
  }
  // ->sortBy('container.Names')
  options.sort((a, b) => (a.container < b.container ? -1 : a.container > b.container ? 1 : 0));
  return { options, errors, resource: { kind, uuid: r.uuid, name: r.name } };
}

export async function showResourceTerminal(ctx: TerminalContext, kind: LogResourceKind, uuid: string): Promise<ResourceTerminalPage | null> {
  const listed = await listContainers(ctx, kind, uuid);
  if (!listed) return null;
  return {
    resource: listed.resource,
    containers: listed.options,
    autoConnect: listed.options.length === 1 ? listed.options[0]!.value : null,
    unavailable: listed.options.length === 0 ? (listed.errors[0]?.error ?? TERMINAL_PAGE_MESSAGES.resourceUnavailable) : null,
    errors: listed.errors,
  };
}

// ── sendTerminalCommand(): the token ────────────────────────────────────────

export class TerminalRefusal extends Error {}

export interface IssuedTerminal {
  token: string;
  server: string;
  container: string | null;
  mode: TerminalMode;
  hasShell: boolean;
  attachAvailable: boolean;
  expiresIn: number;
}

async function issue(issuer: GrantIssuer, ctx: TerminalContext, actor: TerminalActor, serverUuid: string, container: string | null, mode: TerminalMode, now: number): Promise<string> {
  const token = randomTerminalToken();
  await issuer(serverUuid, await terminalTokenKey(token), {
    orgId: ctx.orgId,
    subjectId: actor.subjectId,
    subjectType: actor.subjectType,
    sessionId: actor.sessionId ?? null,
    serverUuid,
    container,
    mode,
    expiresAt: now + TERMINAL_TOKEN_TTL_SECONDS * 1000,
    ...(actor.clientIp ? { clientIp: actor.clientIp } : {}),
    ...(actor.userAgent ? { userAgent: actor.userAgent } : {}),
  });
  return token;
}

/** connectToServer() then sendTerminalCommand(false, …): a token for the server's own shell. */
export async function issueServerTerminal(ctx: TerminalContext, issuer: GrantIssuer, actor: TerminalActor, uuid: string, now = Date.now()): Promise<IssuedTerminal | null> {
  const f = await findServer(ctx.tx, uuid);
  if (!f) return null;
  if (forceDisabled(f)) throw new TerminalRefusal(TERMINAL_PAGE_MESSAGES.serverDisabled);
  const refusal = terminalServerRefusal(f);
  if (refusal) throw new TerminalRefusal(refusal);
  const token = await issue(issuer, ctx, actor, uuid, null, "shell", now);
  return { token, server: uuid, container: null, mode: "shell", hasShell: true, attachAvailable: false, expiresIn: TERMINAL_TOKEN_TTL_SECONDS };
}

/** connectToContainer() then sendTerminalCommand(true, …): a token for one of the resource's running containers. */
export async function issueContainerTerminal(ctx: TerminalContext, issuer: GrantIssuer, actor: TerminalActor, kind: LogResourceKind, uuid: string, body: { target?: unknown; mode?: unknown }, now = Date.now()): Promise<IssuedTerminal | null> {
  const target = typeof body.target === "string" ? body.target : "default";
  if (target === "default" || target === "") throw new TerminalRefusal(TERMINAL_PAGE_MESSAGES.selectContainer);
  const containerName = target.includes(":") ? target.slice(target.indexOf(":") + 1) : "";
  if (!isValidContainerName(containerName)) throw new TerminalRefusal(TERMINAL_PAGE_MESSAGES.invalidContainer);
  const listed = await listContainers(ctx, kind, uuid);
  if (!listed) return null;
  const chosen = listed.options.find((o) => o.value === target);
  if (!chosen) throw new TerminalRefusal(TERMINAL_PAGE_MESSAGES.containerNotFound);
  return issueContainerOnServer(ctx, issuer, actor, chosen.server, chosen.container, body.mode, now);
}

/**
 * sendTerminalCommand(true, …) for a container on one of the org's servers: the server's checks, the name, running,
 * the shell and stdin, resolveMode(), then the token (the resource pages and, DP-236, the global page).
 */
export async function issueContainerOnServer(ctx: TerminalContext, issuer: GrantIssuer, actor: TerminalActor, serverUuid: string, container: string, requestedMode: unknown, now = Date.now()): Promise<IssuedTerminal> {
  const f = await findServer(ctx.tx, serverUuid);
  if (!f) throw new TerminalRefusal(TERMINAL_PAGE_MESSAGES.notAllowed);
  if (forceDisabled(f)) throw new TerminalRefusal(TERMINAL_PAGE_MESSAGES.serverDisabled);
  const refusal = terminalServerRefusal(f);
  if (refusal) throw new TerminalRefusal(refusal);
  if (!isValidContainerName(container)) throw new TerminalRefusal(TERMINAL_PAGE_MESSAGES.invalidContainer);
  const remote = ctx.remote ? await ctx.remote(String(rowValue(f.server, "id"))) : null;
  if (!remote) throw new TerminalRefusal(TERMINAL_PAGE_MESSAGES.unavailable);
  if ((await containerStatus(remote, f, container)) !== "running") throw new TerminalRefusal(TERMINAL_PAGE_MESSAGES.notRunning);
  const user = sshUser(f);
  let hasShell = true;
  try {
    await remote.run([shellAvailabilityCommand(user, container)], true, undefined, true);
  } catch {
    hasShell = false;
  }
  const stdin = await remote.run([keepsStdinOpenCommand(user, container)], false, undefined, true).catch(() => null);
  const attachAvailable = typeof stdin === "string" && stdin.trim().startsWith("true");
  const mode = resolveTerminalMode(requestedMode, attachAvailable);
  if (mode === "shell" && !hasShell) throw new TerminalRefusal(TERMINAL_PAGE_MESSAGES.noShell);
  const token = await issue(issuer, ctx, actor, serverUuid, container, mode, now);
  return { token, server: serverUuid, container, mode, hasShell, attachAvailable, expiresIn: TERMINAL_TOKEN_TTL_SECONDS };
}

// ── redeem() ────────────────────────────────────────────────────────────────

export interface RedeemedTerminal {
  conn: ExecutorConn;
  command: string;
  attach: boolean;
  /** The server's name, for the live session's record (DP-235). */
  serverName: string;
}

/**
 * redeem() after the grant was pulled: the server (the grant's org's), its terminal, its key, the container still
 * running; then the connection and the remote command. A refusal throws TerminalRefusal with redeem()'s denial.
 */
export async function redeemTerminal(ctx: TerminalContext, grant: TerminalGrant): Promise<RedeemedTerminal> {
  const f = await findServer(ctx.tx, grant.serverUuid);
  if (!f || terminalServerRefusal(f)) throw new TerminalRefusal("Terminal target is not authorized.");
  const serverId = String(rowValue(f.server, "id"));
  const loaded = await loadServerConnection(ctx.tx, ctx.orgId, ctx.env.DEPLOY_ENCRYPTION_KEY, serverId);
  if (!loaded) throw new TerminalRefusal("Terminal target is not authorized.");
  if (grant.container !== null) {
    const remote = ctx.remote ? await ctx.remote(serverId) : null;
    if (!remote || !isValidContainerName(grant.container) || (await containerStatus(remote, f, grant.container)) !== "running") {
      throw new TerminalRefusal("Terminal container is not authorized.");
    }
  }
  return {
    conn: loaded.conn,
    command: terminalCommand(sshUser(f), grant.container, grant.mode),
    attach: grant.container !== null && grant.mode === "attach",
    serverName: String(rowValue(f.server, "name") ?? ""),
  };
}
