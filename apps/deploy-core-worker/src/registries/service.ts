// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Server/{DockerRegistries,Registries}.php,
// app/Livewire/Server/DockerRegistries/{Login,ServerRegistries}.php and
// app/Services/DockerRegistryLogins.php (usersOf, rows) (Apache-2.0), modified.
//
// What the Docker registries components do, as plain operations on one org's
// servers. Coolify stores nothing about a registry: a login lives only in the
// Docker config on the server ("Coolify does not save the token"), and the
// cards read that file over SSH each time. So nothing is stored here either.
// Every step runs on the server over the SSH executor (DP-150, registries/
// commands.ts); without it (no SSH_SESSION):
//
//   read    `cat ~/.docker/config.json`. Without it a card shows what the
//           database knows — the registries the server's resources use — and
//           says in the card's error line that the logins could not be read,
//           so no registry reads "Not logged in" (the view shows "Unknown").
//   login   `docker login` on each server: 501 after Coolify's validation;
//           the password is dropped.
//   check   `docker login` with the saved credentials: 501.
//   logout  `docker logout`: 501.
import type { DeployRegistryServerRow, DeployRegistryUserRow, DeployServerRow } from "@saas/db/deploy";
import type { ServerRemoteOf } from "../servers/remote.js";
import { effectiveServerRole, isFunctional, ServerError, serverShow, type ServerShow } from "../servers/service.js";
import { READ_CONFIG, registryCheckLogin, registryLogin, registryLogout } from "./commands.js";
import { normalizeRegistry, parseConfig, PROVIDERS, REGISTRY_PATTERN, registryFromImage, registryRows, type RegistryLogin, type RegistryRow, type RegistryUser } from "./logins.js";
import type { RegistryLoginInput } from "./validation.js";

export interface RegistryStore {
  servers(): Promise<DeployRegistryServerRow[]>;
  findServer(uuid: string): Promise<DeployServerRow | null>;
  imageUsers(serverId: string | number): Promise<DeployRegistryUserRow[]>;
  buildApplications(serverId: string | number): Promise<DeployRegistryUserRow[]>;
}

/** DockerRegistryLogins::READ_CONFIG on a server: the Docker config's text (it holds credentials). */
export type DockerConfigReader = (serverUuid: string) => Promise<string | null>;

export interface RegistryContext {
  store: RegistryStore;
  /** Null without the SSH executor; remoteDockerConfigReader() with it. */
  readDockerConfig: DockerConfigReader | null;
  /** The servers' commands over the SSH executor (DP-150); absent or null without it. */
  remote?: ServerRemoteOf | null;
}

/** forServer()'s read: instant_remote_process([READ_CONFIG], $server) on the org's server. */
export function remoteDockerConfigReader(store: RegistryStore, remote: ServerRemoteOf): DockerConfigReader {
  return async (serverUuid) => {
    const server = await store.findServer(serverUuid);
    const r = server ? await remote(server.id) : null;
    if (!r) throw new Error(REGISTRY_MESSAGES.configUnreadable);
    return r.run([READ_CONFIG]);
  };
}

export const REGISTRY_MESSAGES = {
  /** Coolify's, word for word. */
  notReachable: "The server is not reachable. Validate the server to read its registry logins.",
  configUnreadable: "Could not read the Docker configuration on this server.",
  invalidRegistry: "The registry name is not valid.",
  loginFailed: "Login failed.",
  loginFailedOnSome: "Login failed on some servers.",
  loggedIn: (registry: string) => `Logged in to ${registry}.`,
  loginUpdated: (registry: string) => `Updated the login for ${registry}.`,
  loginWorks: "The login works.",
  loginWorksFor: (registry: string) => `The login for ${registry} works.`,
  loginDoesNotWork: (registry: string) => `The login for ${registry} does not work.`,
  logoutFailed: "Logout failed.",
  loggedOut: (registry: string) => `Deleted the login for ${registry}.`,
  /** abort_if(…, 403): a chosen server is not one of the org's. */
  forbidden: "Forbidden",
  /** Freeploy's: the SSH executor is not deployed yet. */
  readUnavailable: "Reading the Docker configuration on the server needs the SSH executor, which is not available yet.",
  loginUnavailable: "Running docker login on the server needs the SSH executor, which is not available yet.",
  logoutUnavailable: "Running docker logout on the server needs the SSH executor, which is not available yet.",
} as const;

/** Laravel's filled(): not null and not a string that trims to nothing. */
const filled = (value: string | null): value is string => value !== null && value.replace(/^[ \n\r\t\v\0]+|[ \n\r\t\v\0]+$/g, "") !== "";

/** link(): the resource's configuration page, when its environment and project are known. */
function link(row: DeployRegistryUserRow): string | null {
  return row.project_uuid && row.environment_uuid ? `/project/${row.project_uuid}/environment/${row.environment_uuid}/${row.kind}/${row.uuid}` : null;
}

/**
 * DockerRegistryLogins::usersOf(): every resource that pulls or pushes a named
 * image on this server, with the registry of that image — applications with a
 * registry image, databases, services (once per registry), and for a build
 * server the applications it builds and pushes.
 */
export async function registryUsers(store: RegistryStore, server: Pick<DeployServerRow, "id" | "server_role" | "is_build_server">): Promise<Array<RegistryUser & { registry: string }>> {
  const user = (row: DeployRegistryUserRow & { image: string }) => ({ registry: registryFromImage(row.image), type: row.type, name: row.name, link: link(row) });
  const users: Array<RegistryUser & { registry: string }> = [];
  const services = new Set<string>();
  for (const row of await store.imageUsers(server.id)) {
    if (!filled(row.image)) continue;
    const entry = user({ ...row, image: row.image });
    if (row.type === "Service") {
      // ->unique(registry|link|name)
      const key = `${entry.registry}|${entry.link ?? ""}|${entry.name}`;
      if (services.has(key)) continue;
      services.add(key);
    }
    users.push(entry);
  }
  if (effectiveServerRole(server) === "build") {
    for (const row of await store.buildApplications(server.id)) if (filled(row.image)) users.push(user({ ...row, image: row.image }));
  }
  return users;
}

/** One server's registries card (ServerRegistries). */
export interface ServerRegistriesCard {
  uuid: string;
  name: string;
  /** Server::isFunctional(): New and the rows' Log in show only then. */
  isFunctional: boolean;
  registries: RegistryRow[];
  error: string | null;
}

type CardServer = Pick<DeployServerRow, "id" | "uuid" | "name" | "ip" | "is_reachable" | "is_usable" | "force_disabled" | "server_role" | "is_build_server">;

/**
 * ServerRegistries::loadRegistries(): the logins read from the server, with
 * the registries its resources use. A server that is not functional is not
 * asked; a functional one cannot be asked until the SSH executor is deployed.
 */
export async function registriesCard(ctx: RegistryContext, server: CardServer): Promise<ServerRegistriesCard> {
  const functional = isFunctional(server);
  let error: string | null = null;
  let loggedIn: Record<string, RegistryLogin> = {};
  if (!functional) error = REGISTRY_MESSAGES.notReachable;
  else if (!ctx.readDockerConfig) error = REGISTRY_MESSAGES.readUnavailable;
  else {
    try {
      loggedIn = parseConfig(await ctx.readDockerConfig(server.uuid));
    } catch {
      error = REGISTRY_MESSAGES.configUnreadable;
    }
  }
  return { uuid: server.uuid, name: server.name, isFunctional: functional, registries: registryRows(loggedIn, await registryUsers(ctx.store, server)), error };
}

/**
 * Login::render(): the provider listbox and each provider's preset. The host
 * pattern goes along as its source, for providerFor() on a row's Log in.
 */
export const REGISTRY_PROVIDERS = Object.entries(PROVIDERS).map(([value, p]) => ({
  value,
  label: p.label,
  registry: p.registry,
  username: p.username,
  placeholder: p.placeholder,
  hint: p.hint,
  hostPattern: p.hostPattern?.source ?? null,
}));

/** DockerRegistries::render(): a card per server of the org, by name. */
export async function registriesOverview(ctx: RegistryContext): Promise<{ servers: ServerRegistriesCard[]; providers: typeof REGISTRY_PROVIDERS }> {
  const servers: ServerRegistriesCard[] = [];
  for (const server of await ctx.store.servers()) servers.push(await registriesCard(ctx, server));
  return { servers, providers: REGISTRY_PROVIDERS };
}

/** Registries (server.registries): the server and its card. */
export async function serverRegistries(ctx: RegistryContext, uuid: string): Promise<{ server: ServerShow; card: ServerRegistriesCard; providers: typeof REGISTRY_PROVIDERS } | null> {
  const server = await ctx.store.findServer(uuid);
  if (!server) return null;
  return { server: serverShow(server), card: await registriesCard(ctx, server), providers: REGISTRY_PROVIDERS };
}

/** A failure toast: Coolify's title ("Login failed.") and its details (the message; the title when there are none). */
export class RegistryFailure extends ServerError {
  constructor(
    readonly title: string,
    details: string,
  ) {
    super(details === "" ? title : details);
  }
}

const failure = (title: string, details: string): RegistryFailure => new RegistryFailure(title, details);

/**
 * Login::login() on its servers: `docker login` on each (registries/commands.ts), whatever the others answer. Coolify
 * stores nothing before or after. Every server failing is "Login failed.", some "Login failed on some servers.", each
 * failure's message after it (with the server's name when there were several).
 */
async function loginOn(ctx: RegistryContext, servers: Array<{ id: string | number; name: string }>, input: RegistryLoginInput): Promise<{ message: string }> {
  const remote = ctx.remote;
  if (!remote) throw new ServerError(REGISTRY_MESSAGES.loginUnavailable, null, 501);
  const failures: Array<[string, string]> = [];
  for (const server of servers) {
    try {
      const r = await remote(server.id);
      if (!r) throw new Error(REGISTRY_MESSAGES.forbidden);
      await registryLogin(r, input.registry, input.username, input.password);
    } catch (e) {
      failures.push([server.name, e instanceof Error ? e.message : String(e)]);
    }
  }
  if (failures.length) {
    const details = failures.map(([name, error]) => (servers.length > 1 ? `${name}: ${error}` : error)).join("; ");
    throw failure(failures.length === servers.length ? REGISTRY_MESSAGES.loginFailed : REGISTRY_MESSAGES.loginFailedOnSome, details);
  }
  return { message: input.edit ? REGISTRY_MESSAGES.loginUpdated(input.registry) : REGISTRY_MESSAGES.loggedIn(input.registry) };
}

/** Login::login() for a card's server: `docker login` on it. */
export async function loginOnServer(ctx: RegistryContext, uuid: string, input: RegistryLoginInput): Promise<{ message: string } | false> {
  const server = await ctx.store.findServer(uuid);
  if (!server) return false;
  return loginOn(ctx, [server], input);
}

/**
 * Login::targetServers() on the overview: every chosen server must be one of
 * the org's (abort_if(…, 403)). Called before the form is validated, as
 * Coolify does.
 */
export async function chosenServers(ctx: RegistryContext, uuids: string[]): Promise<string[]> {
  const own = new Set((await ctx.store.servers()).map((s) => s.uuid));
  if (uuids.some((uuid) => !own.has(uuid))) throw new ServerError(REGISTRY_MESSAGES.forbidden, null, 403);
  return uuids;
}

/** Login::login() on the overview: `docker login` on each chosen server (Server::ownedByCurrentTeam()->whereIn('uuid')). */
export async function loginOnServers(ctx: RegistryContext, uuids: string[], input: RegistryLoginInput): Promise<{ message: string }> {
  if (!ctx.remote) throw new ServerError(REGISTRY_MESSAGES.loginUnavailable, null, 501);
  const chosen = new Set(uuids);
  const servers = (await ctx.store.servers()).filter((s) => chosen.has(s.uuid));
  return loginOn(ctx, servers, input);
}

/** normalizeRegistry() and REGISTRY_PATTERN on a registry named in a path: "The registry name is not valid." */
export function registryName(value: string): string {
  const registry = normalizeRegistry(value);
  if (registry.length > 255 || !REGISTRY_PATTERN.test(registry)) throw new ServerError(REGISTRY_MESSAGES.invalidRegistry);
  return registry;
}

/**
 * ServerRegistries::testLogin(): `docker login` with the saved credentials, for a registry the card shows as logged
 * in (loadRegistries() reads the config again here); anything else does nothing, as in Coolify. The answer is the
 * login check of the row ({ ok, message }) and the toast.
 */
export async function checkRegistryLogin(ctx: RegistryContext, uuid: string, registry: string): Promise<{ check: { ok: boolean; message: string } | null; message: string | null } | false> {
  const name = registryName(registry);
  const server = await ctx.store.findServer(uuid);
  if (!server) return false;
  const remote = ctx.remote ? await ctx.remote(server.id) : null;
  if (!remote) throw new ServerError(REGISTRY_MESSAGES.loginUnavailable, null, 501);
  const card = await registriesCard({ ...ctx, readDockerConfig: ctx.readDockerConfig ?? remoteDockerConfigReader(ctx.store, ctx.remote!) }, server);
  if (!card.registries.some((row) => row.registry === name && row.logged_in)) return { check: null, message: null };
  try {
    await registryCheckLogin(remote, name);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw failure(REGISTRY_MESSAGES.loginDoesNotWork(name), message);
  }
  return { check: { ok: true, message: REGISTRY_MESSAGES.loginWorks }, message: REGISTRY_MESSAGES.loginWorksFor(name) };
}

/** ServerRegistries::logout(): `docker logout` on the server; a failure is "Logout failed." and docker's error. */
export async function logoutFromRegistry(ctx: RegistryContext, uuid: string, registry: string): Promise<{ message: string } | false> {
  const name = registryName(registry);
  const server = await ctx.store.findServer(uuid);
  if (!server) return false;
  const remote = ctx.remote ? await ctx.remote(server.id) : null;
  if (!remote) throw new ServerError(REGISTRY_MESSAGES.logoutUnavailable, null, 501);
  try {
    await registryLogout(remote, name);
  } catch (e) {
    throw failure(REGISTRY_MESSAGES.logoutFailed, e instanceof Error ? e.message : String(e));
  }
  return { message: REGISTRY_MESSAGES.loggedOut(name) };
}
