// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Terminal/Index.php (mount: Server::isReachable() with the
// terminal enabled; loadContainers/getAllActiveContainers: Server::loadAllContainers() of the functional ones, running,
// sorted by name; connectToContainer: "Please select a server or a container.") and app/Models/Server.php
// (loadAllContainers) (Apache-2.0), modified.
//
// DP-236: the global Terminal page (`/terminal`, Terminal\Index): the team's reachable servers with the terminal
// enabled, and the running containers of the functional ones (`docker ps -a` over the SSH executor), any container,
// not one resource's. A choice is a server's uuid or "{server uuid}:{container name}"; the POST issues the token as
// Terminal::sendTerminalCommand() does for the resource pages (terminal/page.ts).
import { listServers } from "@saas/db/deploy";
import { rowValue } from "../api-v1/models.js";
import { findServer, functional } from "../api-v1/server-settings.js";
import { remoteCommandWithTimeout } from "../helpers/remote-process.js";
import { dockerJsonLines } from "../servers/container-logs.js";
import { isValidContainerName } from "./commands.js";
import { issueContainerOnServer, issueServerTerminal, terminalEnabled, TerminalRefusal, type GrantIssuer, type IssuedTerminal, type TerminalActor, type TerminalContext } from "./page.js";

export const GLOBAL_TERMINAL_MESSAGES = {
  /** Index::connectToContainer() */
  selectTarget: "Please select a server or a container.",
} as const;

/** Server::loadAllContainers(): every container, as JSON lines, within 30 seconds. */
export const LOAD_ALL_CONTAINERS_COMMAND = remoteCommandWithTimeout("docker ps -a --format '{{json .}}'", 30);

export interface GlobalTerminalPage {
  servers: Array<{ uuid: string; name: string }>;
  /** value: "{server uuid}:{container name}" (getAllActiveContainers()'s uuid). */
  containers: Array<{ value: string; name: string; server: string }>;
  /** A server whose containers could not be listed. */
  errors: Array<{ server: string; name: string; error: string }>;
}

/** mount() and loadContainers(). */
export async function showGlobalTerminal(ctx: TerminalContext): Promise<GlobalTerminalPage> {
  const servers: GlobalTerminalPage["servers"] = [];
  const containers: GlobalTerminalPage["containers"] = [];
  const errors: GlobalTerminalPage["errors"] = [];
  for (const row of await listServers(ctx.tx)) {
    if (row.is_reachable !== true) continue;
    const f = await findServer(ctx.tx, row.uuid);
    if (!f || !terminalEnabled(f)) continue;
    servers.push({ uuid: row.uuid, name: row.name });
    if (!functional(f)) continue;
    const remote = ctx.remote ? await ctx.remote(String(rowValue(f.server, "id"))) : null;
    if (!remote) continue;
    try {
      const out = await remote.run([LOAD_ALL_CONTAINERS_COMMAND], true, 45);
      for (const c of dockerJsonLines(out)) {
        const record = c !== null && typeof c === "object" ? (c as Record<string, unknown>) : null;
        const name = typeof record?.Names === "string" ? record.Names : "";
        if (!record || !String(record.State ?? "").toLowerCase().includes("running") || !isValidContainerName(name)) continue;
        containers.push({ value: `${row.uuid}:${name}`, name, server: row.uuid });
      }
    } catch (e) {
      errors.push({ server: row.uuid, name: row.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  // ->sortBy('name')
  containers.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { servers, containers, errors };
}

/**
 * connectToContainer(), then sendTerminalCommand(): a container ("{server}:{name}") or a server's uuid. Null when the
 * server is not the org's (the usual 404).
 */
export async function issueGlobalTerminal(ctx: TerminalContext, issuer: GrantIssuer, actor: TerminalActor, body: { target?: unknown; mode?: unknown }, now = Date.now()): Promise<IssuedTerminal | null> {
  const target = typeof body.target === "string" ? body.target : "default";
  if (target === "default" || target === "") throw new TerminalRefusal(GLOBAL_TERMINAL_MESSAGES.selectTarget);
  const at = target.indexOf(":");
  if (at === -1) return issueServerTerminal(ctx, issuer, actor, target, now);
  return issueContainerOnServer(ctx, issuer, actor, target.slice(0, at), target.slice(at + 1), body.mode, now);
}
