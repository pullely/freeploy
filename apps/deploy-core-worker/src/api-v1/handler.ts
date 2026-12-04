// Derived from coollabsio/coolify@91b7e3e:app/Http/Controllers/Api/{ProjectController,SecurityController,
// ServersController}.php and bootstrap/helpers/api.php (getTeamIdFromToken, serializeApiResponse)
// (Apache-2.0), modified.
//
// Coolify's /api/v1 for projects, environments, private keys and servers, answered for api-edge once it has
// resolved the token (x-api-v1-* headers) — on the services the console's routes use, so the rules are the
// same. Bodies, messages, key order and status codes are Coolify's controllers'.
//
//   /v1/internal/api-v1/{org}/projects[/{uuid}[/environments[/{environment_name_or_uuid}]]]
//   /v1/internal/api-v1/{org}/security/keys[/{uuid}]
//   /v1/internal/api-v1/{org}/servers[/{uuid}[/validate]] (DP-107: PATCH /servers/{uuid}, servers-update.ts)
//   /v1/internal/api-v1/{org}/applications[/{uuid}[/envs[/bulk|/{env_uuid}]|/logs|/start|/restart|/stop]]   applications.ts (DP-71)
//   /v1/internal/api-v1/{org}/databases[/{engine}|/{uuid}[/backups[/{backup}[/executions[/{execution}]]]|/start|/restart|/stop]]
//                                                                                    databases.ts (DP-73)
//   /v1/internal/api-v1/{org}/services[/{uuid}[/envs[/bulk|/{env_uuid}]|/start|/restart|/stop]]   services.ts (DP-74)
//   /v1/internal/api-v1/{org}/deployments/{applications/{uuid}|{uuid}/cancel}, /deploy                       deployments.ts (DP-74)
//   /v1/internal/api-v1/{org}/deployments[/{uuid}]                                                           deployments.ts (DP-78)
//   /v1/internal/api-v1/{org}/resources, /projects/{uuid}/{environment_name_or_uuid}                          resources.ts (DP-78)
//   /v1/internal/api-v1/{org}/projects/{uuid}[/environments/{environment_name_or_uuid}]/envs[/{env_id}]       shared-variables.ts (DP-81)
//   /v1/internal/api-v1/{org}/tags[/{uuid}], /{applications,databases,services}/{uuid}/tags[/{tag_uuid}]    tags.ts (DP-81)
//   /v1/internal/api-v1/{org}/s3-storages[/{uuid}[/validate]]                                                 s3-storages.ts (DP-81)
//   /v1/internal/api-v1/{org}/{applications,databases,services}/{uuid}/storages[/{storage_uuid}]             storages.ts (DP-84)
//   /v1/internal/api-v1/{org}/{applications,services}/{uuid}/scheduled-tasks[/{task_uuid}[/executions]]     scheduled-tasks.ts (DP-84)
//   /v1/internal/api-v1/{org}/databases/{uuid}/envs[/bulk|/{env_uuid}]                                       database-envs.ts (DP-84)
//   /v1/internal/api-v1/{org}/team/envs[/{env_id}]                                                           shared-variables.ts (DP-84)
//   /v1/internal/api-v1/{org}/notifications/{email,discord,slack,telegram,pushover,webhook}                  notifications.ts (DP-85)
//   /v1/internal/api-v1/{org}/destinations[/{uuid}], /servers/{uuid}/destinations                            destinations.ts (DP-85)
//   /v1/internal/api-v1/{org}/servers/{uuid}/envs[/{env_id}]                                                 shared-variables.ts (DP-85)
//   /v1/internal/api-v1/{org}/servers/{uuid}/docker-cleanup[/run|/executions]                                docker-cleanup.ts (DP-85)
//   /v1/internal/api-v1/{org}/services/{uuid}/{applications,databases}[/{part_uuid}[/logs|/start|/restart|/stop]]  service-parts.ts (DP-85)
//   /v1/internal/api-v1/{org}/applications/{uuid}/previews[/{pull_request_id}[/logs]]                           previews.ts (DP-86)
//   /v1/internal/api-v1/{org}/applications/{dockerimage,dockerfile,public,private-deploy-key}                   application-create.ts (DP-87)
//   PATCH /v1/internal/api-v1/{org}/applications/{uuid}                                                         application-update.ts (DP-87)
//   /v1/internal/api-v1/{org}/applications/{uuid}/destinations[/{destination_uuid}]                            app-destinations.ts (DP-86)
//   /v1/internal/api-v1/{org}/{applications,databases,services}/{uuid}/{move,migrate,clone}                    operations.ts (DP-86)
//   /v1/internal/api-v1/{org}/{databases,services}/{uuid}/logs                                                 resource-logs.ts (DP-88)
//   /v1/internal/api-v1/{org}/applications/{uuid}/{rollback-images,rollback}                                   rollback.ts (DP-88)
//   /v1/internal/api-v1/{org}/{applications,databases,services}/{uuid}/storages/{storage_uuid}/backups[/run]   volume-backups.ts (DP-88)
//   /v1/internal/api-v1/{org}/servers/{uuid}/{proxy[/restart],sentinel,log-drains,image-scanning,
//                              cloudflare-tunnel[/enable|/disable],host-key/reset}                             server-settings.ts (DP-88)
//   /v1/internal/api-v1/{org}/servers/{uuid}/{registries[/{registry}[/check]],transfer,migrate}, /servers/import/check
//                                                                                                               server-registries-transfer.ts (DP-88)
//   /v1/internal/api-v1/{org}/databases/{uuid}/imports…, /services/{uuid}/databases/{database_uuid}/imports…  database-imports.ts (DP-88)
//   /v1/internal/api-v1/{org}/github-apps[/{github_app_id}]                                                    github-apps.ts (DP-88)
//   /v1/internal/api-v1/{org}/cloud-tokens[/{uuid}[/validate]]                                                 cloud-provider-tokens.ts (DP-90)
//   /v1/internal/api-v1/{org}/security/integration-tokens[/{uuid}[/sync-zones]]                                integration-tokens.ts (DP-104)
//   GET /v1/internal/api-v1/{org}/dns/zones, /{applications,services}/{uuid}/dns[/replace|/{hostname}]         dns.ts (DP-105)
//   /v1/internal/api-v1/{org}/{hetzner,digitalocean,vultr,hostinger}/{catalog}                                 cloud-catalogs.ts (DP-90)
//   PUT /v1/internal/api-v1/{org}/servers/{uuid}/proxy/configuration                                           proxy-configuration.ts (DP-90)
//   GET /v1/internal/api-v1/{org}/github-apps/{id}/repositories[/{owner}/{repo}/branches]                        github-repositories.ts (DP-93)
//   /v1/internal/api-v1/{org}/gitlab-apps[/{gitlab_app_id}], GET /v1/internal/api-v1/{org}/gitea-apps              oauth-source-apps.ts (DP-103)
//   POST /v1/internal/api-v1/{org}/servers/hostinger                                                            hostinger-servers.ts (DP-93)
//   /v1/internal/api-v1/{org}/{applications,services,databases}/{uuid}/secret-manager[/keys|/references|/import] secret-manager.ts (DP-106)
//   GET|PATCH /v1/internal/api-v1/{org}/settings/email: the platform operator's (DP-101's row 0)                 instance-email.ts (DP-106)
//   GET|POST /v1/internal/api-v1/{org}/disable, POST …/mcp/{enable,disable}: the platform operator's             instance-switches.ts (DP-107)
//   /v1/internal/api-v1/{org}/cloud-init-scripts[/{uuid}]                                                      cloud-init-scripts.ts (DP-110)
//   POST /v1/internal/api-v1/{org}/servers/{hetzner,vultr,digitalocean}                                         cloud-servers.ts (DP-110)
//   POST /v1/internal/api-v1/{org}/servers/import, POST …/servers/{uuid}/transfer/complete                      server-transfer.ts (DP-111)
//   GET /v1/internal/api-v1/{org}/vulnerabilities, GET …/{applications,services,databases}/{uuid}/vulnerabilities  vulnerabilities.ts (DP-113)
//
// $this->authorize(…) is policy-worker's deploy.resource.read (view) or deploy.resource.write (create,
// update, delete) for the token's user; a denial is the exception handler's 403 (COOLIFY_API.unauthorized(), DP-93).
import type { Env } from "../env.js";
import type { ValidationOutcome } from "../servers/connection.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { apiRows, withOrg, type ApiRow, type ApiTable } from "@saas/db/deploy";
import {
  API_V1_HEADERS,
  COOLIFY_API,
  coolifyJson,
  obj,
  put,
  serializeApiCollection,
  serializeApiResponse,
  type CoolifyAnswer,
  type CoolifyTeamFacts,
  type PhpObject,
  type PhpValue,
} from "@saas/contracts/coolify-api";
import { fetchAuthorizationContext, fetchOrganizationFacts } from "../membership-client.js";
import { authorizeViaPolicy } from "../policy-client.js";
import { runInOrg as runProjects, type ProjectsRunner } from "../handlers/projects.js";
import { runInOrg as runKeys, type OrgRunner } from "../handlers/private-keys.js";
import { customizeEnvironmentName, ProjectError } from "../projects/service.js";
import { createAndStore, deletePrivateKey, PrivateKeyError, updatePrivateKey } from "../private-keys/service.js";
import { fingerprintSha256, formatPrivateKey, publicKeyOpenSSH, validationError as keyValidationError } from "../keys/ssh-keys.js";
import { generateRandomName, newPublicId } from "../helpers/names.js";
import { isTransferredAway, effectiveServerRole } from "../servers/service.js";
import { SERVER_SERVICE_MESSAGES } from "../servers/service.js";
import { throttleValidationInOrg, validateServerPerStatement } from "../servers/connection-sql.js";
import { throttledAnswer } from "./context.js";
import {
  booleanRule,
  descriptionRules,
  extraFields,
  nameRules,
  readApiBody,
  requestBoolean,
  stringRule,
  validationFailed,
  type Errors,
} from "./request.js";
import { applicationsApi } from "./applications.js";
import { databasesApi } from "./databases.js";
import { servicesApi } from "./services.js";
import { deployApi, deploymentsApi } from "./deployments.js";
import { environmentDetails, listResources } from "./resources.js";
import { serverResourcesPayload, serversApi } from "./servers.js";
import { resourceTagsApi, tagsApi, type TaggableKind } from "./tags.js";
import { serverSharedVariablesApi, sharedVariablesApi, teamSharedVariablesApi } from "./shared-variables.js";
import { s3StoragesApi } from "./s3-storages.js";
import { storagesApi, type StorageKind } from "./storages.js";
import { scheduledTasksApi } from "./scheduled-tasks.js";
import { databaseEnvsApi } from "./database-envs.js";
import { notificationsApi } from "./notifications.js";
import { servicePartsApi } from "./service-parts.js";
import { destinationsApi, serverDestinationsApi } from "./destinations.js";
import { dockerCleanupApi } from "./docker-cleanup.js";
import { previewsApi } from "./previews.js";
import { appDestinationsApi } from "./app-destinations.js";
import { operationsApi } from "./operations.js";
import { databaseLogs, serviceLogs } from "./resource-logs.js";
import { rollback, rollbackImages } from "./rollback.js";
import { volumeBackupsApi } from "./volume-backups.js";
import { serverSettingsApi } from "./server-settings.js";
import { importCheck, serverRegistriesApi, serverTransferApi } from "./server-registries-transfer.js";
import { completeServerTransfer, importServer } from "./server-transfer.js";
import { listVulnerabilities, resourceVulnerabilities } from "./vulnerabilities.js";
import { databaseImportsApi } from "./database-imports.js";
import { githubAppsApi } from "./github-apps.js";
import { giteaAppsApi, gitlabAppsApi } from "./oauth-source-apps.js";
import { createHostingerServer } from "./hostinger-servers.js";
import { createDigitalOceanServer, createHetznerServer, createVultrServer } from "./cloud-servers.js";
import { cloudInitScriptsApi } from "./cloud-init-scripts.js";
import { cloudProviderTokensApi } from "./cloud-provider-tokens.js";
import { integrationTokensApi } from "./integration-tokens.js";
import { SECRET_MANAGER_RESOURCE_TYPES, secretManagerApi, type SecretManagerResourceType } from "./secret-manager.js";
import { instanceEmailApi } from "./instance-email.js";
import { instanceSwitchesApi } from "./instance-switches.js";
import { updateServerApi } from "./servers-update.js";
import { runPlatformMoreAsAdmin, type PlatformMoreRunner } from "../handlers/platform-settings-more.js";
import { dnsZones, resourceDnsApi } from "./dns.js";
import { cloudCatalogsApi } from "./cloud-catalogs.js";
import type { ProviderNetwork } from "./cloud-providers.js";
import { saveProxyConfiguration } from "./proxy-configuration.js";
import { s3Fetch } from "../s3-storages/connection.js";
import { dohResolver } from "../s3-storages/safe-url.js";
import type { S3StorageNetwork } from "../s3-storages/service.js";
import type { ApiV1Context, SqlRunner } from "./context.js";
import { ENVIRONMENT, PRIVATE_KEY, PROJECT, SERVER, SERVER_SETTING, onlyColumns, rowValue, toModel, withoutColumns } from "./models.js";

/** The groups whose resources HandlesTagsApi tags (DP-81). */
const TAGGABLES: Record<string, TaggableKind> = { applications: "application", databases: "database", services: "service" };
/** The groups whose resources have storages (DP-84); an application's and a service's have scheduled tasks. */
const STORAGE_OWNERS: Record<string, StorageKind> = { applications: "application", databases: "database", services: "service" };

export const API_V1_INTERNAL_RE =/^\/v1\/internal\/api-v1\/(org_[0-9a-f]{32})(\/.*)$/;

/** Reads whole rows of one org (apiRows inside withOrg). */
export type RowsRunner = <T>(env: Env, orgId: string, fn: (rows: (table: ApiTable, where?: string, params?: unknown[]) => Promise<ApiRow[]>) => Promise<T>) => Promise<T>;

export const runRows: RowsRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? [])));
  } finally {
    await db.dispose();
  }
};

export interface ApiV1Runners {
  projects: ProjectsRunner;
  keys: OrgRunner;
  rows: RowsRunner;
  /** One org's transaction, for the groups that call the services with their SQL stores (DP-71). */
  sql?: SqlRunner;
  /** DP-266: the validation over its own per-statement executor (validateServerPerStatement); replaceable for tests. */
  validate?: (env: Env, orgId: string, serverId: string | number, flow: "action" | "job", install: boolean) => Promise<ValidationOutcome | null>;
  /** policy-worker's answer for the token's user; replaceable for tests. */
  allows?: (action: "deploy.resource.read" | "deploy.resource.write") => Promise<boolean>;
  /** The org as membership-worker shows it to the token's user (DP-78); replaceable for tests. */
  org?: () => Promise<CoolifyTeamFacts | null>;
  /** An S3 storage's connection test: the resolver and the HTTP exchange (DP-81); replaceable for tests. */
  s3?: S3StorageNetwork;
  /** A cloud provider's API: the fetch and the retries' sleep (DP-90); replaceable for tests. */
  providers?: ProviderNetwork;
  /** policy-worker's platform action for the token's user: the platform operator's gate (DP-79, DP-106); replaceable for tests. */
  operator?: (action: "platform.settings.read" | "platform.settings.update") => Promise<boolean>;
  /** The platform's settings stores in asPlatformAdmin() (DP-101, DP-106); replaceable for tests. */
  platform?: PlatformMoreRunner;
  /** The request's clock (Carbon's now() of the security status engine, DP-113); replaceable for tests. */
  now?: () => Date;
}

const PROVIDER_NETWORK: ProviderNetwork = { fetch: (input, init) => fetch(input, init), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };

export const runSql: SqlRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
};

const DEFAULT_RUNNERS: ApiV1Runners = { projects: runProjects, keys: runKeys, rows: runRows, sql: runSql };

const send = (a: CoolifyAnswer): Response => new Response(a.body, { status: a.status, headers: a.headers });
const message = (text: string, status: number, extra: Record<string, PhpValue> = {}) => coolifyJson(obj({ message: text, ...extra }), status);

/** "Created by Coolify via API", the brand swapped. */
export const API_KEY_DESCRIPTION = "Created by Freeploy via API";

export async function handleApiV1(request: Request, env: Env, requestId: string, actor: ActorContext, orgId: string, orgPublicId: string, path: string, runners: Partial<ApiV1Runners> = {}): Promise<Response> {
  const r = { ...DEFAULT_RUNNERS, ...runners };
  const canReadSensitive = request.headers.get(API_V1_HEADERS.canReadSensitive) === "1";
  const abilities = (request.headers.get(API_V1_HEADERS.abilities) ?? "").split(",").filter(Boolean);
  const method = request.method.toUpperCase();
  const segments = path.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  const url = new URL(request.url);

  // getTeamIdFromToken(): the token's user must still be in the team (api-edge checked; a race ends here).
  let membershipFacts: Awaited<ReturnType<typeof fetchAuthorizationContext>> | null = null;
  const allows =
    r.allows ??
    (async (action: "deploy.resource.read" | "deploy.resource.write") => {
      membershipFacts ??= await fetchAuthorizationContext(env.MEMBERSHIP_WORKER!, actor.subjectId, actor.subjectType, orgId, requestId);
      if (!membershipFacts.ok) return false;
      const res = await authorizeViaPolicy(env.POLICY_WORKER!, actor.subjectId, actor.subjectType, action, { kind: "organization", orgId: orgId as never }, membershipFacts.memberships, requestId);
      return res.allow;
    });
  const authorize = async (write: boolean): Promise<CoolifyAnswer | null> => ((await allows(write ? "deploy.resource.write" : "deploy.resource.read")) ? null : COOLIFY_API.unauthorized());

  try {
    const [first, second, third, fourth, fifth] = segments;
    const org = r.org ?? (() => fetchOrganizationFacts(env.MEMBERSHIP_WORKER!, orgPublicId, actor.subjectId, actor.subjectType, requestId));
    const context: ApiV1Context = { env, orgId, orgPublicId, request, method, url, canReadSensitive, abilities, allows: (write) => allows(write ? "deploy.resource.write" : "deploy.resource.read"), sql: r.sql ?? runSql, org, s3: r.s3 ?? { http: s3Fetch, resolve: dohResolver }, providers: r.providers ?? PROVIDER_NETWORK };
    // DP-90: the org's cloud provider tokens, and what each provider offers through one.
    if (first === "cloud-tokens") return send((await cloudProviderTokensApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    // DP-110: the org's cloud-init scripts.
    if (first === "cloud-init-scripts") return send((await cloudInitScriptsApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    // DP-113: the stored image scan results of the org and of a resource (VulnerabilitiesController).
    if (first === "vulnerabilities" && second === undefined) return send(method === "GET" ? await listVulnerabilities(context, (r.now ?? (() => new Date()))()) : COOLIFY_API.notFound());
    if ((first === "applications" || first === "services" || first === "databases") && second !== undefined && third === "vulnerabilities" && fourth === undefined) {
      const kind = ({ applications: "application", services: "service", databases: "database" } as const)[first];
      return send(method === "GET" ? await resourceVulnerabilities(context, kind, second, (r.now ?? (() => new Date()))()) : COOLIFY_API.notFound());
    }
    if (first === "hetzner" || first === "digitalocean" || first === "vultr" || first === "hostinger") return send((await cloudCatalogsApi(context, first, segments.slice(1))) ?? COOLIFY_API.notFound());
    // DP-81: the shared variables of a project (/projects/{uuid}/envs) and of an environment (…/environments/{env}/envs).
    if (first === "projects" && second !== undefined && third === "envs") return send((await sharedVariablesApi(context, second, undefined, segments.slice(3))) ?? COOLIFY_API.notFound());
    if (first === "projects" && second !== undefined && third === "environments" && fourth !== undefined && fifth === "envs") return send((await sharedVariablesApi(context, second, fourth, segments.slice(5))) ?? COOLIFY_API.notFound());
    // GET /projects/{uuid}/{environment_name_or_uuid} (DP-78): after /projects/{uuid}/environments and /projects/{uuid}/envs.
    if (first === "projects" && second !== undefined && third !== undefined && third !== "environments" && third !== "envs" && fourth === undefined && method === "GET") {
      return send(await environmentDetails(context, second, third, () => authorize(false)));
    }
    if (first === "projects") return send(await projects(second, third, fourth, fifth));
    // DP-106: the instance's email settings, the platform operator's (DP-107: and the instance's API and MCP switches).
    const operator =
      r.operator ??
      (async (action: "platform.settings.read" | "platform.settings.update") =>
        (await authorizeViaPolicy(env.POLICY_WORKER!, actor.subjectId, actor.subjectType, action, { kind: "platform", orgId: "platform" as never }, [], requestId)).allow);
    if (first === "settings" && second === "email" && third === undefined) {
      return send((await instanceEmailApi(context, { operator, platform: r.platform ?? runPlatformMoreAsAdmin })) ?? COOLIFY_API.notFound());
    }
    if (first === "disable" || first === "mcp") return send((await instanceSwitchesApi(context, segments, { operator, platform: r.platform ?? runPlatformMoreAsAdmin })) ?? COOLIFY_API.notFound());
    // DP-106: a resource's secret manager source (routes/api.php's whereIn('resource_type', …) group).
    if (SECRET_MANAGER_RESOURCE_TYPES.includes(first ?? "") && second !== undefined && third === "secret-manager") {
      return send((await secretManagerApi(context, first as SecretManagerResourceType, second, segments.slice(3))) ?? COOLIFY_API.notFound());
    }
    // DP-104: the org's integration tokens (Cloudflare, Doppler, Infisical, Vault).
    if (first === "security" && second === "integration-tokens") return send((await integrationTokensApi(context, segments.slice(2))) ?? COOLIFY_API.notFound());
    if (first === "security" && second === "keys") return send(await keys(third, fourth));
    // DP-105: the org's Cloudflare zones, and the managed DNS records of an application's or a service's domains.
    if (first === "dns" && second === "zones" && third === undefined) return send(method === "GET" ? await dnsZones(context) : COOLIFY_API.notFound());
    if ((first === "applications" || first === "services") && second !== undefined && third === "dns") {
      return send((await resourceDnsApi(context, first === "applications" ? "application" : "service", second, segments.slice(3))) ?? COOLIFY_API.notFound());
    }
    // DP-85: destinations, a server's destinations, shared variables and Docker cleanup.
    if (first === "servers" && second !== undefined && third === "docker-cleanup") return send((await dockerCleanupApi(context, second, segments.slice(3))) ?? COOLIFY_API.notFound());
    if (first === "destinations") return send((await destinationsApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    if (first === "servers" && second !== undefined && third === "destinations") return send((await serverDestinationsApi(context, second, segments.slice(3))) ?? COOLIFY_API.notFound());
    if (first === "servers" && second !== undefined && third === "envs") return send((await serverSharedVariablesApi(context, second, segments.slice(3))) ?? COOLIFY_API.notFound());
    // DP-88: a server's proxy, Sentinel, log drains, image scanning, Cloudflare Tunnel, host key, registries and transfer.
    if (first === "servers" && second === "import" && third === "check" && fourth === undefined) return send(method === "GET" ? await importCheck(context) : COOLIFY_API.notFound());
    // DP-111: a server transfer bundle imported (its checks and the dry run), and a transfer marked complete.
    if (first === "servers" && second === "import" && third === undefined && method === "POST") return send(await importServer(context));
    if (first === "servers" && second !== undefined && third === "transfer" && fourth === "complete" && fifth === undefined) return send(method === "POST" ? await completeServerTransfer(context, second) : COOLIFY_API.notFound());
    // DP-90: a server's proxy configuration.
    if (first === "servers" && second !== undefined && third === "proxy" && fourth === "configuration" && fifth === undefined) return send(method === "PUT" ? await saveProxyConfiguration(context, second) : COOLIFY_API.notFound());
    if (first === "servers" && second !== undefined && (third === "proxy" || third === "sentinel" || third === "log-drains" || third === "image-scanning" || third === "cloudflare-tunnel" || third === "host-key")) {
      return send((await serverSettingsApi(context, second, third, segments.slice(3))) ?? COOLIFY_API.notFound());
    }
    if (first === "servers" && second !== undefined && third === "registries") return send((await serverRegistriesApi(context, second, segments.slice(3))) ?? COOLIFY_API.notFound());
    if (first === "servers" && second !== undefined && (third === "transfer" || third === "migrate")) return send((await serverTransferApi(context, second, third, segments.slice(3))) ?? COOLIFY_API.notFound());
    // DP-93: a Hostinger VPS bought and stored as a server (routes/api.php puts it before /servers/{uuid}).
    if (first === "servers" && second === "hostinger" && third === undefined && method === "POST") return send(await createHostingerServer(context));
    // DP-110: a Hetzner server, a Vultr instance or a DigitalOcean droplet made and stored as a server.
    if (first === "servers" && second === "hetzner" && third === undefined && method === "POST") return send(await createHetznerServer(context));
    if (first === "servers" && second === "vultr" && third === undefined && method === "POST") return send(await createVultrServer(context));
    if (first === "servers" && second === "digitalocean" && third === undefined && method === "POST") return send(await createDigitalOceanServer(context));
    // DP-107: a server's update.
    if (first === "servers" && second !== undefined && third === undefined && method === "PATCH") return send(await updateServerApi(context, second));
    if (first === "servers" && fourth === undefined) {
      const answer = await serversApi(context, second, third);
      if (answer) return send(answer);
    }
    if (first === "servers") return send(await servers(second, third, fourth));
    if (first === "resources" && second === undefined) return send(method === "GET" ? await listResources(context) : COOLIFY_API.notFound());
    // DP-81: the team's tags, and the tags of an application, a database and a service (HandlesTagsApi).
    if (first === "tags") return send((await tagsApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    const taggable = TAGGABLES[first ?? ""];
    if (taggable && second !== undefined && third === "tags") return send((await resourceTagsApi(context, taggable, second, segments.slice(3))) ?? COOLIFY_API.notFound());
    // DP-81: S3 storages
    if (first === "s3-storages") return send((await s3StoragesApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    // DP-84: a resource's storages, an application's and a service's scheduled tasks, a database's variables, the team's shared variables.
    const storageOwner = STORAGE_OWNERS[first ?? ""];
    // DP-88: a storage's backup schedule.
    if (storageOwner && second !== undefined && third === "storages" && fourth !== undefined && fifth === "backups") return send((await volumeBackupsApi(context, storageOwner, second, fourth, segments.slice(5))) ?? COOLIFY_API.notFound());
    if (storageOwner && second !== undefined && third === "storages") return send((await storagesApi(context, storageOwner, second, segments.slice(3))) ?? COOLIFY_API.notFound());
    if ((first === "applications" || first === "services") && second !== undefined && third === "scheduled-tasks") {
      return send((await scheduledTasksApi(context, first === "applications" ? "application" : "service", second, segments.slice(3))) ?? COOLIFY_API.notFound());
    }
    if (first === "databases" && second !== undefined && third === "envs") return send((await databaseEnvsApi(context, second, segments.slice(3))) ?? COOLIFY_API.notFound());
    if (first === "team" && second === "envs") return send((await teamSharedVariablesApi(context, segments.slice(2))) ?? COOLIFY_API.notFound());
    // DP-88: database imports, a database's and a service's logs, an application's rollback, GitHub Apps.
    if (first === "databases" && second !== undefined && third === "imports") return send((await databaseImportsApi(context, "standalone", second, undefined, segments.slice(3))) ?? COOLIFY_API.notFound());
    if (first === "services" && second !== undefined && third === "databases" && fourth !== undefined && fifth === "imports") return send((await databaseImportsApi(context, "service", second, fourth, segments.slice(5))) ?? COOLIFY_API.notFound());
    if ((first === "databases" || first === "services") && second !== undefined && third === "logs" && fourth === undefined) {
      return send(method !== "GET" ? COOLIFY_API.notFound() : first === "databases" ? await databaseLogs(context, second) : await serviceLogs(context, second));
    }
    if (first === "applications" && second !== undefined && fourth === undefined && third === "rollback-images") return send(method === "GET" ? await rollbackImages(context, second) : COOLIFY_API.notFound());
    if (first === "applications" && second !== undefined && fourth === undefined && third === "rollback") return send(method === "POST" ? await rollback(context, second) : COOLIFY_API.notFound());
    if (first === "github-apps") return send((await githubAppsApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    // DP-103: GitLab Apps and Gitea Apps.
    if (first === "gitlab-apps") return send((await gitlabAppsApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    if (first === "gitea-apps") return send((await giteaAppsApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    // DP-85: a service's applications and databases, the team's notification channels.
    if (first === "services" && second !== undefined && (third === "applications" || third === "databases")) {
      return send((await servicePartsApi(context, third === "applications" ? "application" : "database", second, segments.slice(3))) ?? COOLIFY_API.notFound());
    }
    if (first === "notifications") return send((await notificationsApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    // DP-86: moving, migrating and cloning a resource; an application's previews and additional destinations.
    const operationOwner = ({ applications: "application", databases: "database", services: "service" } as const)[first as "applications"];
    if (operationOwner && second !== undefined && (third === "move" || third === "migrate" || third === "clone") && fourth === undefined) {
      return send((await operationsApi(context, operationOwner, second, third)) ?? COOLIFY_API.notFound());
    }
    if (first === "applications" && second !== undefined && third === "destinations") return send((await appDestinationsApi(context, second, segments.slice(3))) ?? COOLIFY_API.notFound());
    if (first === "applications" && second !== undefined && third === "previews") return send((await previewsApi(context, second, segments.slice(3))) ?? COOLIFY_API.notFound());
    if (first === "applications") return send((await applicationsApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    if (first === "databases") return send((await databasesApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    if (first === "services") return send((await servicesApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    if (first === "deployments") return send((await deploymentsApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    if (first === "deploy") return send((await deployApi(context, segments.slice(1))) ?? COOLIFY_API.notFound());
    return send(COOLIFY_API.notFound());
  } catch (e) {
    if (e instanceof PrivateKeyError && e.field) return send(message(e.message, 422, { errors: obj({ [e.field]: [e.message] }) }));
    return send({ status: 500, body: '{"message":"Server Error"}', headers: { "content-type": "application/json" } });
  }

  // ── projects and environments ─────────────────────────────────────────────

  async function projects(uuid?: string, sub?: string, env2?: string, extra?: string): Promise<CoolifyAnswer> {
    if (extra !== undefined) return COOLIFY_API.notFound();
    if (uuid === undefined) return method === "GET" ? listProjects() : method === "POST" ? createProject() : COOLIFY_API.notFound();
    if (sub === undefined) return method === "GET" ? showProject(uuid) : method === "PATCH" ? updateProject(uuid) : method === "DELETE" ? deleteProject(uuid) : COOLIFY_API.notFound();
    if (sub !== "environments") return COOLIFY_API.notFound();
    if (env2 === undefined) return method === "GET" ? listEnvironments(uuid) : method === "POST" ? createEnvironment(uuid) : COOLIFY_API.notFound();
    return method === "PATCH" ? updateEnvironment(uuid, env2) : method === "DELETE" ? deleteEnvironment(uuid, env2) : COOLIFY_API.notFound();
  }

  /** Project::whereTeamId()->select('id', 'name', 'description', 'uuid')->get() */
  async function listProjects(): Promise<CoolifyAnswer> {
    const rows = await r.rows(env, orgId, (rows) => rows("projects"));
    return coolifyJson(serializeApiCollection(rows.map((row) => toModel(onlyColumns(row, ["id", "name", "description", "uuid"]), PROJECT))));
  }

  async function projectRow(uuid: string): Promise<ApiRow | null> {
    return (await r.rows(env, orgId, (rows) => rows("projects", "t.uuid = $1", [uuid])))[0] ?? null;
  }

  async function showProject(uuid: string): Promise<CoolifyAnswer> {
    const row = await projectRow(uuid);
    if (!row) return message("Project not found.", 404);
    const denied = await authorize(false);
    if (denied) return denied;
    const envs = await r.rows(env, orgId, (rows) => rows("environments", "t.project_id = $1", [rowValue(row, "id")]));
    const model = toModel(row, PROJECT, { teamId: orgPublicId, extra: [["environments", envs.map((e) => toModel(e, ENVIRONMENT))]] });
    return coolifyJson(serializeApiResponse(model));
  }

  async function createProject(): Promise<CoolifyAnswer> {
    const denied = await authorize(true);
    if (denied) return denied;
    const body = await readApiBody(request);
    if (body.incomingError) return body.incomingError;
    const errors: Errors = [];
    nameRules(errors, body.all, "name");
    descriptionRules(errors, body.all);
    extraFields(errors, body.all, ["name", "description"]);
    if (errors.length) return validationFailed(errors);
    const description = (body.all.description as string | null | undefined) ?? null;
    const created = await r.projects(env, orgId, (store) => store.insert({ uuid: newPublicId(), name: body.all.name as string, description, productionEnvironmentUuid: newPublicId() }));
    return coolifyJson(obj({ uuid: created.project.uuid }), 201);
  }

  async function updateProject(uuid: string): Promise<CoolifyAnswer> {
    const body = await readApiBody(request);
    if (body.incomingError) return body.incomingError;
    const errors: Errors = [];
    nameRules(errors, body.all, "name", { required: false });
    descriptionRules(errors, body.all);
    extraFields(errors, body.all, ["name", "description"]);
    if (errors.length) return validationFailed(errors);
    const result = await r.projects(env, orgId, async (store) => {
      const project = await store.findByUuid(uuid);
      if (!project) return null;
      if (!(await allows("deploy.resource.write"))) return "denied" as const;
      // $project->update($request->only(['name', 'description']))
      const name = "name" in body.all ? (body.all.name as string | null) ?? project.name : project.name;
      const description = "description" in body.all ? ((body.all.description as string | null) ?? null) : project.description ?? null;
      return store.update(project.id, { name, description });
    });
    if (result === "denied") return COOLIFY_API.unauthorized();
    if (!result) return message("Project not found.", 404);
    return coolifyJson(obj({ uuid: result.uuid, name: result.name, description: result.description ?? null }), 201);
  }

  async function deleteProject(uuid: string): Promise<CoolifyAnswer> {
    const result = await r.projects(env, orgId, async (store) => {
      const project = await store.findByUuid(uuid);
      if (!project) return "missing" as const;
      if (!(await allows("deploy.resource.write"))) return "denied" as const;
      if (await store.projectHasResources(project.id)) return "busy" as const;
      await store.delete(project.id);
      return "deleted" as const;
    });
    if (result === "missing") return message("Project not found.", 404);
    if (result === "denied") return COOLIFY_API.unauthorized();
    if (result === "busy") return message("Project has resources, so it cannot be deleted.", 400);
    return message("Project deleted.", 200);
  }

  /** $project->environments()->select('id', 'name', 'uuid')->get() */
  async function listEnvironments(uuid: string): Promise<CoolifyAnswer> {
    const row = await projectRow(uuid);
    if (!row) return message("Project not found.", 404);
    const envs = await r.rows(env, orgId, (rows) => rows("environments", "t.project_id = $1", [rowValue(row, "id")]));
    return coolifyJson(serializeApiCollection(envs.map((e) => toModel(onlyColumns(e, ["id", "name", "uuid"]), ENVIRONMENT))));
  }

  async function createEnvironment(uuid: string): Promise<CoolifyAnswer> {
    const body = await readApiBody(request);
    if (body.incomingError) return body.incomingError;
    const errors: Errors = [];
    nameRules(errors, body.all, "name");
    extraFields(errors, body.all, ["name"]);
    if (errors.length) return validationFailed(errors);
    const requested = body.all.name as string;
    // Environment's name mutator (HasSafeStringAttribute with customizeName): lower case, trimmed, "/" as "-".
    const name = customizeEnvironmentName(requested);
    const result = await r.projects(env, orgId, async (store) => {
      const project = await store.findByUuid(uuid);
      if (!project) return "missing" as const;
      if (!(await allows("deploy.resource.write"))) return "denied" as const;
      if ((await store.environmentNameExists(project.id, requested)) || (await store.environmentNameExists(project.id, name))) return "exists" as const;
      return store.insertEnvironment({ projectId: project.id, uuid: newPublicId(), name });
    }).catch((e: unknown) => {
      // The unique (name, project_id) index refusing a concurrent twin.
      if (e instanceof ProjectError) return "exists" as const;
      throw e;
    });
    if (result === "missing") return message("Project not found.", 404);
    if (result === "denied") return COOLIFY_API.unauthorized();
    if (result === "exists") return message("Environment with this name already exists.", 409);
    return coolifyJson(obj({ uuid: result.uuid }), 201);
  }

  /** whereName(…)->first() ?? whereUuid(…)->first() */
  async function findEnvironment(store: Parameters<Parameters<ProjectsRunner>[2]>[0], projectId: string | number, nameOrUuid: string) {
    const all = await store.environments(projectId);
    return all.find((e) => e.name === nameOrUuid) ?? all.find((e) => e.uuid === nameOrUuid) ?? null;
  }

  async function updateEnvironment(uuid: string, nameOrUuid: string): Promise<CoolifyAnswer> {
    const body = await readApiBody(request);
    if (body.incomingError) return body.incomingError;
    const errors: Errors = [];
    nameRules(errors, body.all, "name", { required: false });
    descriptionRules(errors, body.all);
    extraFields(errors, body.all, ["name", "description"]);
    if (errors.length) return validationFailed(errors);
    const result = await r.projects(env, orgId, async (store) => {
      const project = await store.findByUuid(uuid);
      if (!project) return "missing-project" as const;
      const environment = await findEnvironment(store, project.id, nameOrUuid);
      if (!environment) return "missing" as const;
      if (!(await allows("deploy.resource.write"))) return "denied" as const;
      const name = "name" in body.all && body.all.name !== null ? customizeEnvironmentName(body.all.name as string) : environment.name;
      // $request->filled('name') && $request->name !== $environment->name: another environment of that name.
      if (name !== environment.name && (await store.environmentNameExists(project.id, name, environment.id))) return "exists" as const;
      const description = "description" in body.all ? ((body.all.description as string | null) ?? null) : environment.description ?? null;
      return store.updateEnvironment(environment.id, { name, description });
    });
    if (result === "missing-project") return message("Project not found.", 404);
    if (result === "missing" || result === null) return message("Environment not found.", 404);
    if (result === "denied") return COOLIFY_API.unauthorized();
    if (result === "exists") return message("Environment with this name already exists.", 409);
    return coolifyJson(obj({ uuid: result.uuid, name: result.name, description: result.description ?? null }));
  }

  async function deleteEnvironment(uuid: string, nameOrUuid: string): Promise<CoolifyAnswer> {
    const result = await r.projects(env, orgId, async (store) => {
      const project = await store.findByUuid(uuid);
      if (!project) return "missing-project" as const;
      const environment = await findEnvironment(store, project.id, nameOrUuid);
      if (!environment) return "missing" as const;
      if (!(await allows("deploy.resource.write"))) return "denied" as const;
      if (await store.environmentHasResources(environment.id)) return "busy" as const;
      await store.deleteEnvironment(environment.id);
      return "deleted" as const;
    });
    if (result === "missing-project") return message("Project not found.", 404);
    if (result === "missing") return message("Environment not found.", 404);
    if (result === "denied") return COOLIFY_API.unauthorized();
    if (result === "busy") return message("Environment has resources, so it cannot be deleted.", 400);
    return message("Environment deleted.", 200);
  }

  // ── private keys ──────────────────────────────────────────────────────────

  async function keys(uuid?: string, extra?: string): Promise<CoolifyAnswer> {
    if (extra !== undefined) return COOLIFY_API.notFound();
    if (uuid === undefined) return method === "GET" ? listKeys() : method === "POST" ? createKey() : COOLIFY_API.notFound();
    return method === "GET" ? showKey(uuid) : method === "PATCH" ? updateKey(uuid) : method === "DELETE" ? deleteKey(uuid) : COOLIFY_API.notFound();
  }

  /** removeSensitiveData(): private_key visible (decrypted) only when the token can read sensitive data; public_key appended. */
  async function keyModel(row: ApiRow, decrypt: (stored: string) => Promise<string>): Promise<PhpObject> {
    let plain: string | null = null;
    try {
      plain = await decrypt(String(rowValue(row, "private_key") ?? ""));
    } catch {
      plain = null;
    }
    let publicKey = "Error loading private key";
    try {
      // PrivateKey::getPublicKey(): phpseclib's OpenSSH line with an empty comment, so it ends with a space.
      if (plain !== null) publicKey = `${await publicKeyOpenSSH(plain)} `;
    } catch {
      publicKey = "Error loading private key";
    }
    const extra: Array<[string, PhpValue]> = [["public_key", publicKey]];
    if (canReadSensitive) extra.unshift(["private_key", plain]);
    return toModel(withoutColumns(row, ["private_key"]), PRIVATE_KEY, { teamId: orgPublicId, extra });
  }

  async function listKeys(): Promise<CoolifyAnswer> {
    const models = await r.keys(env, orgId, async (ctx) => {
      const rows = await r.rows(env, orgId, (rows) => rows("private_keys"));
      return Promise.all(rows.map((row) => keyModel(row, (s) => ctx.cipher.decrypt(s))));
    });
    return coolifyJson(serializeApiCollection(models));
  }

  async function keyRow(uuid: string): Promise<ApiRow | null> {
    return (await r.rows(env, orgId, (rows) => rows("private_keys", "t.uuid = $1", [uuid])))[0] ?? null;
  }

  async function showKey(uuid: string): Promise<CoolifyAnswer> {
    const row = await keyRow(uuid);
    if (!row) return message("Private Key not found.", 404);
    const denied = await authorize(false);
    if (denied) return denied;
    const model = await r.keys(env, orgId, (ctx) => keyModel(row, (s) => ctx.cipher.decrypt(s)));
    return coolifyJson(serializeApiResponse(model));
  }

  /** A key's base64 text, when it is not PEM: base64_decode($key, true). */
  function base64Key(value: string): string | null {
    if (value.startsWith("-----BEGIN")) return null;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 === 1) return null;
    try {
      const bin = atob(value);
      return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    } catch {
      return null;
    }
  }

  async function createKey(): Promise<CoolifyAnswer> {
    const denied = await authorize(true);
    if (denied) return denied;
    const body = await readApiBody(request);
    if (body.incomingError) return body.incomingError;
    const errors: Errors = [];
    nameRules(errors, body.all, "name", { required: false, nullable: false });
    descriptionRules(errors, body.all);
    stringRule(errors, body.all, "private_key", true);
    if (errors.length) return validationFailed(errors);
    const name = (body.all.name as string | null | undefined) || generateRandomName();
    const description = (body.all.description as string | null | undefined) || API_KEY_DESCRIPTION;
    let key = body.all.private_key as string;
    key = base64Key(key) ?? key;
    const invalid = keyValidationError(key, true);
    if (invalid) return message(invalid, 422);
    return r.keys(env, orgId, async (ctx) => {
      const fingerprint = await fingerprintSha256(formatPrivateKey(key));
      if (fingerprint !== null && (await ctx.store.fingerprintExists(fingerprint, null))) return message("Private key already exists.", 422);
      const created = await createAndStore(ctx, { name, description, privateKey: key });
      return coolifyJson(serializeApiResponse(obj({ uuid: created.uuid })), 201);
    });
  }

  async function updateKey(uuid: string): Promise<CoolifyAnswer> {
    const body = await readApiBody(request);
    if (body.incomingError) return body.incomingError;
    const errors: Errors = [];
    nameRules(errors, body.all, "name", { required: false, nullable: false });
    descriptionRules(errors, body.all);
    stringRule(errors, body.all, "private_key", false);
    extraFields(errors, body.all, ["name", "description", "private_key"]);
    if (errors.length) return validationFailed(errors);
    return r.keys(env, orgId, async (ctx) => {
      const found = await ctx.store.findByUuid(uuid);
      if (!found) return message("Private Key not found.", 404);
      if (!(await allows("deploy.resource.write"))) return COOLIFY_API.unauthorized();
      const name = "name" in body.all ? (body.all.name as string) : found.name;
      const description = "description" in body.all ? ((body.all.description as string | null) ?? null) : found.description ?? null;
      const newKey = typeof body.all.private_key === "string" ? body.all.private_key : null;
      // The saving hook's ValidationException: {"message": …, "errors": {"private_key": […]}}.
      if (newKey !== null) {
        const invalid = keyValidationError(formatPrivateKey(newKey), true);
        if (invalid) return message(invalid, 422, { errors: obj({ private_key: [invalid] }) });
      }
      await updatePrivateKey(ctx, uuid, { name, description, newPrivateKey: newKey });
      return coolifyJson(serializeApiResponse(obj({ uuid: found.uuid })), 201);
    });
  }

  async function deleteKey(uuid: string): Promise<CoolifyAnswer> {
    return r.keys(env, orgId, async (ctx) => {
      const found = await ctx.store.findByUuid(uuid);
      if (!found) return message("Private Key not found.", 404);
      if (!(await allows("deploy.resource.write"))) return COOLIFY_API.unauthorized();
      if (await ctx.store.isInUse(found.id)) {
        return message("Private Key is in use and cannot be deleted.", 422, { details: "This private key is currently being used by servers, applications, or Git integrations." });
      }
      await deletePrivateKey(ctx, uuid);
      return message("Private Key deleted.", 200);
    });
  }

  // ── servers ───────────────────────────────────────────────────────────────

  async function servers(uuid?: string, sub?: string, extra?: string): Promise<CoolifyAnswer> {
    if (extra !== undefined) return COOLIFY_API.notFound();
    if (uuid === undefined) return method === "GET" ? listServers() : COOLIFY_API.notFound();
    if (sub === undefined) return method === "GET" ? showServer(uuid) : COOLIFY_API.notFound();
    if (sub === "validate" && method === "POST") return validateServer(uuid);
    return COOLIFY_API.notFound();
  }

  /** removeSensitiveDataFromSettings(): the settings, the secrets only for a token that may read them, and three computed values. */
  async function settingsModel(row: ApiRow): Promise<PhpObject> {
    const visible = canReadSensitive ? ["sentinel_token", "sentinel_custom_url", "logdrain_newrelic_license_key", "logdrain_axiom_api_key", "logdrain_custom_config", "logdrain_custom_config_parser"] : [];
    const out = serializeApiResponse(toModel(row, SERVER_SETTING, { visible }), canReadSensitive);
    const role = effectiveServerRole({ server_role: rowValue(row, "server_role") as never, is_build_server: rowValue(row, "is_build_server") as never });
    put(out, "is_build_server", role === "build");
    put(out, "ssh_host_key_fingerprints", await sshFingerprints(rowValue(row, "ssh_host_key")));
    put(out, "ssh_host_key_pending_fingerprints", await sshFingerprints(rowValue(row, "ssh_host_key_pending")));
    return out;
  }

  /** removeSensitiveData($server): without id; the log drain keys only for a token that may read them. */
  async function serverModel(row: ApiRow, settings: ApiRow | undefined, list: boolean): Promise<PhpObject> {
    const visible = canReadSensitive ? ["logdrain_axiom_api_key", "logdrain_newrelic_license_key"] : [];
    const base = list ? onlyColumns(row, ["id", "name", "uuid", "ip", "user", "port", "description", "proxy"]) : row;
    // The loaded settings relation: a key of the model, replaced in place by data_set() afterwards.
    const extra: Array<[string, PhpValue]> = [["is_coolify_host", rowValue(row, "id") === 0], ["settings", null]];
    if (list) extra.unshift(["is_reachable", (settings && (rowValue(settings, "is_reachable") as boolean)) ?? false], ["is_usable", (settings && (rowValue(settings, "is_usable") as boolean)) ?? false]);
    else extra.push(["unreachable_notification_sent", Boolean(rowValue(row, "unreachable_notification_sent"))]);
    const model = toModel(withoutColumns(base, ["id"]), SERVER, { visible, teamId: list ? undefined : orgPublicId, extra });
    const serialized = serializeApiResponse(model, canReadSensitive);
    put(serialized, "settings", settings ? await settingsModel(settings) : null);
    return serialized;
  }

  async function serverRows(where?: string, params?: unknown[]): Promise<Array<{ row: ApiRow; settings: ApiRow | undefined }>> {
    return r.rows(env, orgId, async (rows) => {
      const list = (await rows("servers", `t.deleted_at IS NULL${where ? ` AND ${where}` : ""}`, params)) as ApiRow[];
      const settings = list.length ? await rows("server_settings", "t.server_id = ANY($1)", [list.map((s) => rowValue(s, "id"))]) : [];
      return list.map((row) => ({ row, settings: settings.find((s) => rowValue(s, "server_id") === rowValue(row, "id")) }));
    });
  }

  async function listServers(): Promise<CoolifyAnswer> {
    const list = await serverRows();
    return coolifyJson(await Promise.all(list.map(({ row, settings }) => serverModel(row, settings, true))));
  }

  async function showServer(uuid: string): Promise<CoolifyAnswer> {
    const [found] = await serverRows("t.uuid = $1", [uuid]);
    if (!found) return message("Server not found.", 404);
    const denied = await authorize(false);
    if (denied) return denied;
    const model = await serverModel(found.row, found.settings, false);
    // ?resources (DP-78): $server['resources'], the server's resources as resources_by_server() gives them.
    if (url.searchParams.get("resources")) put(model, "resources", await (r.sql ?? runSql)(env, orgId, (tx) => serverResourcesPayload(tx, found.row)));
    return coolifyJson(serializeApiResponse(model, canReadSensitive));
  }

  async function validateServer(uuid: string): Promise<CoolifyAnswer> {
    const [found] = await serverRows("t.uuid = $1", [uuid]);
    if (!found) return message("Server not found.", 404);
    const denied = await authorize(true);
    if (denied) return denied;
    if (isTransferredAway({ server_metadata: rowValue(found.row, "server_metadata") })) {
      return message("This server was transferred to another Freeploy instance and cannot be revalidated here.", 422);
    }
    const body = await readApiBody(request);
    const errors: Errors = [];
    booleanRule(errors, body.all, "install");
    if (errors.length) return validationFailed(errors);
    if (requestBoolean(body.all, "install") && !abilities.includes("root") && !abilities.includes("deploy")) {
      return message("Missing required permissions: deploy. Installing the server runs commands on it and starts the proxy, so it needs a token with the deploy permission.", 403);
    }
    // ValidateServer / ValidateAndInstallServerJob run over SSH: Freeploy's convention, 501 without the executor.
    if (!env.SSH_SESSION) return message(SERVER_SERVICE_MESSAGES.validateUnavailable, 501);
    // DP-126: they run now (Coolify queues them); the outcome is the server's validation_logs. Where the job would
    // install the prerequisites or Docker, which is not ported, the answer says so.
    const install = requestBoolean(body.all, "install");
    const serverId = rowValue(found.row, "id") as string | number;
    // Server::throttleValidation() first (DP-127): a limit reached answers 429, and nothing runs.
    const retryAfter = await (r.sql ?? runSql)(env, orgId, (tx) => throttleValidationInOrg(tx, env, rowValue(found.row, "ip") as string | null));
    if (retryAfter !== null) return throttledAnswer(retryAfter);
    // DP-266: the validation itself statement by statement — no transaction is held while it runs commands.
    const outcome = await (r.validate ?? validateServerPerStatement)(env, orgId, serverId, install ? "job" : "action", install);
    if (outcome && !outcome.ok && outcome.status === 501) return message(outcome.error, 501);
    return message(install ? "Validation and installation started." : "Validation started.", 201);
  }
}

/** ServerSetting::sshHostKeyFingerprints(): "SHA256:<base64 of the blob's SHA-256, unpadded> (<type>)" per key line. */
export async function sshFingerprints(keys: unknown): Promise<PhpValue> {
  const out: string[] = [];
  for (const line of String(keys ?? "").split("\n").filter(Boolean)) {
    const sp = line.indexOf(" ");
    const type = sp === -1 ? line : line.slice(0, sp);
    const blob = sp === -1 ? "" : line.slice(sp + 1);
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(blob), (c) => c.charCodeAt(0));
    } catch {
      bytes = new Uint8Array();
    }
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
    out.push(`SHA256:${btoa(String.fromCharCode(...digest)).replace(/=+$/, "")} (${type})`);
  }
  return out;
}
