// Derived from coollabsio/coolify@91b7e3e:routes/web.php (project.application.maintenance, project.application.swarm,
// project.service.domains, project.service.maintenance), app/Livewire/Project/Application/{Configuration,Swarm}.php,
// app/Livewire/Project/Service/{Configuration,Domains}.php, app/Livewire/Project/Shared/Maintenance.php and
// app/Policies/{ApplicationPolicy,ServicePolicy}.php (view, update) (Apache-2.0), modified.
//
// The configuration sub-pages of DP-102. Dispatched by handleApplications (applications.ts) and handleServices
// (services.ts):
//
//   GET   /applications/{uuid}/maintenance   Maintenance with the application as its resource
//   PATCH /applications/{uuid}/maintenance   by `action`: toggle (toggleMaintenance), save { maintenancePage } (submit),
//                                            reset (resetMaintenancePage); DP-209: syncMaintenancePage() writes the
//                                            proxy's maintenance files on each functional server (servers/proxy-files.ts);
//                                            without SSH_SESSION it answers 501 and stores nothing
//   GET   /applications/{uuid}/swarm         Swarm (the settings only when the application's server is a Swarm one)
//   PATCH /applications/{uuid}/swarm         Swarm::submit / instantSave { swarmReplicas, swarmPlacementConstraints,
//                                            isSwarmOnlyWorkerNodes }; 404 when the server is not a Swarm one (the
//                                            component is not rendered then)
//   GET   /services/{uuid}/maintenance       Maintenance with the service as its resource
//   PATCH /services/{uuid}/maintenance       as an application's
//   GET   /services/{uuid}/domains           Domains
//   PATCH /services/{uuid}/domains           one of Domains' actions, named by `action`:
//                                              add                 addDomain { serviceApplicationUuid, newDomainParts | newDomain,
//                                                                  forceSaveDomains, forceRemovePort }
//                                              update              updateDomain { serviceApplicationUuid, url, editingDomainParts |
//                                                                  editingDomain, editingIndexing, editingRedirect, generatedHost,
//                                                                  forceSaveDomains, forceRemovePort }
//                                              remove              removeDomainByKey { serviceApplicationUuid, url }
//                                              generate            generateDomain { serviceApplicationUuid }: { domain, parts }, nothing stored
//                                              regenerateHostname  regenerateEditingDomain: { host }, nothing stored
//                                              redirect            setServiceRedirect { serviceApplicationUuid, redirect, forceSaveDomains }
//                                              forceHttps          updateForceHttps { serviceApplicationUuid, enabled }
//                                              permanentRedirect   updatePermanentRedirect { serviceApplicationUuid, enabled }
//                                              checkDns            checkDomainDns { serviceApplicationUuid, url } / checkAllDns
//                                              createDnsRecord     createManagedDnsRecord { hostname, zoneId } (DP-213)
//                                              replaceDnsRecord    replaceManagedDnsRecord { hostname, zoneId, conflict } (DP-213)
//                                            DP-213: add, update and remove (with deleteManagedDns) are followed by their
//                                            managed DNS step once the save's transaction is done; `dns` answers it
//
// Coolify's policies: view to read, update to write. Here: deploy.resource.read and deploy.resource.write; a denial
// answers 404 and runs nothing.
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import {
  withOrg,
  findApplicationByUuid,
  findApplicationSubpage,
  findServiceSubpage,
  listApplicationMaintenanceServers,
  listServiceMaintenanceServers,
  listServiceApplicationDnsStatuses,
  updateApplicationSwarm,
  updateResourceMaintenance,
  updateServiceApplicationDnsStatuses,
} from "@saas/db/deploy";
import { errorResponse, methodNotAllowed, successResponse, validationError } from "../http.js";
import { authorizeDeploy, readJson } from "./cloud-tokens.js";
import { applicationShow } from "../applications/service.js";
import { isFunctionalServer, MAINTENANCE_MESSAGES, maintenanceState, maintenanceSyncRuns, SWARM_MESSAGES, swarmSettings, validateMaintenancePage, validateSwarm } from "../applications/config-subpages.js";
import { proxyFilesDepsOf, sqlProxyDeps } from "../servers/proxy-sql.js";
import { syncMaintenancePage } from "../servers/proxy-files.js";
import { loadServiceInfo } from "../services/configuration.js";
import {
  addServiceDomain,
  checkServiceDomainsDns,
  generateServiceDomain,
  regenerateServiceHostname,
  removeServiceDomain,
  ServiceDomainsError,
  setServiceDomainRedirect,
  setServiceDomainSwitch,
  showServiceDomains,
  updateServiceDomain,
  SERVICE_DOMAINS_MESSAGES,
  type ServiceDomainsContext,
  type ServiceDomainsSaved,
} from "../services/domains-page.js";
import { DNS_DIALOG_ACTIONS, dnsAfterSave, dnsAnswer, dnsBefore, dnsDialogAction, type DnsBefore } from "../managed-dns/domains-dns-route.js";
import { domainsDnsContextOf } from "../managed-dns/domains-dns-sql.js";
import type { DomainsDnsContext } from "../managed-dns/domains-dns.js";
import { serviceResourcesContext } from "./service-configuration.js";

const UUID_RE = /^[A-Za-z0-9-]{1,255}$/;

export type ConfigSubpageKind = "application" | "service";
const PAGES: Record<ConfigSubpageKind, readonly string[]> = { application: ["maintenance", "swarm"], service: ["maintenance", "domains"] };

/** Whether handleConfigSubpages serves the route. segments: what follows /applications or /services. */
export const isConfigSubpageRoute = (kind: ConfigSubpageKind, segments: readonly string[]): boolean => segments.length === 2 && PAGES[kind].includes(segments[1]!);

/** Runs fn in one transaction confined to the org (withOrg); replaceable for tests. */
export type ConfigSubpagesRunner = <T>(env: Env, orgId: string, fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>;

export const runConfigSubpagesInOrg: ConfigSubpagesRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
};

/**
 * DP-213: a service Domains PATCH's managed DNS, once its transaction is done — the dialog's action, or the save's DNS
 * step — and the page as it is then. When the provider manages the added URLs' DNS, addDomain() answers only "Domain
 * added." (its DNS checks do not apply).
 */
async function withServiceDns(env: Env, orgId: string, uuid: string, body: Body, dns: DomainsDnsContext, before: DnsBefore | null, data: ServiceDomainsSaved, runner: ConfigSubpagesRunner): Promise<object> {
  const serverIp = data.domains.serverIp;
  const fresh = async () => (await runner(env, orgId, (tx) => showServiceDomains(domainsContext(tx, env, orgId), uuid)))?.domains ?? data.domains;
  if ((DNS_DIALOG_ACTIONS as readonly unknown[]).includes(body.action)) {
    const outcome = await dnsDialogAction(dns, "service", uuid, body, serverIp);
    return { ...data, domains: await fresh(), toasts: [], dns: dnsAnswer(outcome) };
  }
  if (!before) return data;
  const step = await dnsAfterSave(dns, "service", uuid, body, before, serverIp);
  if (!step) return data;
  let toasts = data.toasts ?? [];
  if (step.handled && body.action === "add") {
    const dnsCheck: string[] = [SERVICE_DOMAINS_MESSAGES.someDnsNotStarted, SERVICE_DOMAINS_MESSAGES.addedDnsStarted, SERVICE_DOMAINS_MESSAGES.added];
    toasts = [...toasts.filter((t) => !dnsCheck.includes(t.message)), { type: "success", message: SERVICE_DOMAINS_MESSAGES.added }];
  }
  return { ...data, domains: await fresh(), toasts, dns: dnsAnswer(step.outcome) };
}

/** A refusal of one action: Coolify's toast (or field messages) with its status. */
class PageError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly fields: Record<string, string[]> | null = null,
  ) {
    super(message);
  }
}

type Body = Record<string, unknown>;

/** The resource for the frame (Configuration::mount()), or null when it is not the org's. */
async function frameOf(tx: SqlExecutor, env: Env, orgId: string, kind: ConfigSubpageKind, uuid: string, canWrite: boolean): Promise<Record<string, unknown> | null> {
  if (kind === "application") {
    const row = await findApplicationByUuid(tx, uuid);
    return row ? { application: applicationShow(row, canWrite), canUpdate: canWrite, canDeploy: canWrite } : null;
  }
  const l = await loadServiceInfo(serviceResourcesContext(tx, orgId, env.DEPLOY_ENCRYPTION_KEY).configuration, uuid);
  return l ? { service: l.info, canUpdate: canWrite, canManage: canWrite, canDelete: canWrite } : null;
}

// ---------------------------------------------------------------- Maintenance

async function maintenanceOf(tx: SqlExecutor, kind: ConfigSubpageKind, uuid: string) {
  const row = kind === "application" ? await findApplicationSubpage(tx, uuid) : await findServiceSubpage(tx, uuid);
  if (!row) return null;
  const servers = kind === "application" ? await listApplicationMaintenanceServers(tx, row.id) : await listServiceMaintenanceServers(tx, row.id);
  return { row, servers };
}

/**
 * toggleMaintenance(), submit() and resetMaintenancePage(). DP-209: syncMaintenancePage() writes the proxy's files on
 * every functional server of the resource over the SSH executor (501 before anything is stored without it); when that
 * fails the row stays saved and the answer carries handleError()'s toast as `syncError`.
 */
async function saveMaintenance(tx: SqlExecutor, env: Env, orgId: string, kind: ConfigSubpageKind, uuid: string, body: Body): Promise<{ message: string; syncError?: string } | null> {
  const m = await maintenanceOf(tx, kind, uuid);
  if (!m) return null;
  const { row, servers } = m;
  const unavailable = () => new PageError(MAINTENANCE_MESSAGES.unavailable, 501);
  const canSync = Boolean(env.SSH_SESSION);
  const sync = async (message: string): Promise<{ message: string; syncError?: string }> => {
    try {
      await syncMaintenancePage(
        servers.map((s) => ({
          functional: isFunctionalServer(s),
          deps: async () => {
            const deps = await sqlProxyDeps(tx, orgId, env, s.id);
            return deps ? proxyFilesDepsOf(deps, tx, s.id) : null;
          },
        })),
      );
      return { message };
    } catch (e) {
      return { message, syncError: e instanceof Error ? e.message : String(e) };
    }
  };
  switch (body.action) {
    case "toggle": {
      if (maintenanceSyncRuns(servers) && !canSync) throw unavailable();
      const enabled = !row.is_maintenance_enabled;
      await updateResourceMaintenance(tx, kind, row.id, { is_maintenance_enabled: enabled });
      return sync(enabled ? MAINTENANCE_MESSAGES.enabled : MAINTENANCE_MESSAGES.disabled);
    }
    case "save": {
      const page = validateMaintenancePage(body.maintenancePage);
      if (!page.ok) throw new PageError(Object.values(page.errors).flat()[0]!, 422, page.errors);
      if (row.is_maintenance_enabled && maintenanceSyncRuns(servers) && !canSync) throw unavailable();
      await updateResourceMaintenance(tx, kind, row.id, { maintenance_page: page.page });
      return row.is_maintenance_enabled ? sync(MAINTENANCE_MESSAGES.saved) : { message: MAINTENANCE_MESSAGES.saved };
    }
    case "reset": {
      if (row.is_maintenance_enabled && maintenanceSyncRuns(servers) && !canSync) throw unavailable();
      await updateResourceMaintenance(tx, kind, row.id, { maintenance_page: null });
      return row.is_maintenance_enabled ? sync(MAINTENANCE_MESSAGES.reset) : { message: MAINTENANCE_MESSAGES.reset };
    }
    default:
      throw new PageError("The selected action is invalid.", 422, { action: ["The selected action is invalid."] });
  }
}

// ---------------------------------------------------------------- Swarm

/** configuration.blade.php: $application->destination?->server?->isSwarm(). */
async function swarmOf(tx: SqlExecutor, uuid: string) {
  const frame = await findApplicationByUuid(tx, uuid);
  const row = frame ? await findApplicationSubpage(tx, uuid) : null;
  if (!frame || !row) return null;
  return { row, isSwarm: applicationShow(frame, false).server?.isSwarm === true };
}

// ---------------------------------------------------------------- Domains

function domainsContext(tx: SqlExecutor, env: Env, orgId: string): ServiceDomainsContext {
  return {
    configuration: serviceResourcesContext(tx, orgId, env.DEPLOY_ENCRYPTION_KEY).configuration,
    dnsStatuses: (serviceId) => listServiceApplicationDnsStatuses(tx, serviceId),
    updateDnsStatuses: (serviceId, id, statuses) => updateServiceApplicationDnsStatuses(tx, serviceId, id, statuses),
    server: async (serviceId) => (await listServiceMaintenanceServers(tx, serviceId))[0] ?? null,
  };
}

function domainsAction(ctx: ServiceDomainsContext, uuid: string, body: Body): Promise<object | null> | undefined {
  switch (body.action) {
    case "add":
      return addServiceDomain(ctx, uuid, body);
    case "update":
      return updateServiceDomain(ctx, uuid, body);
    case "remove":
      return removeServiceDomain(ctx, uuid, body);
    case "generate":
      return generateServiceDomain(ctx, uuid, body);
    case "regenerateHostname":
      return regenerateServiceHostname(ctx, uuid);
    case "redirect":
      return setServiceDomainRedirect(ctx, uuid, body);
    case "forceHttps":
      return setServiceDomainSwitch(ctx, uuid, body, "forceHttps");
    case "permanentRedirect":
      return setServiceDomainSwitch(ctx, uuid, body, "permanentRedirect");
    case "checkDns":
      return checkServiceDomainsDns(ctx, uuid, body);
    default:
      return undefined;
  }
}

/** segments: what follows /applications or /services — [uuid, page]. `runner` is replaceable for tests. */
export async function handleConfigSubpages(
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgId: string,
  kind: ConfigSubpageKind,
  segments: string[],
  request: Request,
  runner: ConfigSubpagesRunner = runConfigSubpagesInOrg,
  /** DP-213: managed DNS; by default the org's database when the runner is, none with another runner. */
  dns?: DomainsDnsContext | null,
): Promise<Response> {
  const notFound = () => errorResponse("not_found", "Not found", 404, requestId);
  const [uuid, page] = segments;
  if (!uuid || !UUID_RE.test(uuid) || !isConfigSubpageRoute(kind, segments)) return notFound();
  const read = request.method === "GET";
  if (!read && request.method !== "PATCH") return methodNotAllowed(requestId);

  // $this->authorize('view' | 'update', $resource)
  const auth = await authorizeDeploy(env, requestId, actor, orgId, !read);
  if (!auth.ok) return auth.response;
  const canWrite = auth.canWrite;
  const body = read ? {} : await readJson(request);
  const dnsCtx = page !== "domains" || kind !== "service" ? null : dns === undefined ? (runner === runConfigSubpagesInOrg ? domainsDnsContextOf(env, orgId) : null) : dns;
  const dialogAction = (DNS_DIALOG_ACTIONS as readonly unknown[]).includes(body.action);
  if (!read && page === "domains" && !["add", "update", "remove", "generate", "regenerateHostname", "redirect", "forceHttps", "permanentRedirect", "checkDns"].includes(String(body.action)) && !(dialogAction && dnsCtx)) {
    return validationError(requestId, { action: ["The selected action is invalid."] });
  }
  // DP-213: the service's URLs and hostnames before a save with a DNS step.
  const before = !read && dnsCtx && !dialogAction ? await dnsBefore(dnsCtx, "service", uuid, body.action) : null;

  // A maintenance page saved whose proxy files could not be written (handleError()'s toast; the row stays saved).
  let syncError: string | null = null;
  try {
    const data = await runner(env, orgId, async (tx): Promise<object | null> => {
      const frame = await frameOf(tx, env, orgId, kind, uuid, canWrite);
      if (!frame) return null;
      if (page === "maintenance") {
        if (read) {
          const m = await maintenanceOf(tx, kind, uuid);
          return m ? { ...frame, maintenance: maintenanceState(m.row, m.servers) } : null;
        }
        const saved = await saveMaintenance(tx, env, orgId, kind, uuid, body);
        if (!saved) return null;
        const m = (await maintenanceOf(tx, kind, uuid))!;
        if (saved.syncError !== undefined) {
          syncError = saved.syncError;
          return {};
        }
        return { ...saved, maintenance: maintenanceState(m.row, m.servers) };
      }
      if (page === "swarm") {
        const s = await swarmOf(tx, uuid);
        if (!s) return null;
        if (read) return { ...frame, isSwarm: s.isSwarm, swarm: s.isSwarm ? swarmSettings(s.row) : null };
        if (!s.isSwarm) return null;
        const valid = validateSwarm(body);
        if (!valid.ok) throw new PageError(Object.values(valid.errors).flat()[0]!, 422, valid.errors);
        await updateApplicationSwarm(tx, s.row.id, valid);
        return { message: SWARM_MESSAGES.updated, swarm: swarmSettings((await findApplicationSubpage(tx, uuid))!) };
      }
      // Domains
      const ctx = domainsContext(tx, env, orgId);
      if (read) {
        const shown = await showServiceDomains(ctx, uuid);
        return shown ? { ...frame, domains: shown.domains } : null;
      }
      if (dialogAction) return showServiceDomains(ctx, uuid);
      return (await domainsAction(ctx, uuid, body)) ?? null;
    });
    if (!data) return notFound();
    if (syncError !== null) return errorResponse("remote_failed", syncError, 422, requestId);
    if (dnsCtx && !read && page === "domains") return successResponse(await withServiceDns(env, orgId, uuid, body, dnsCtx, before, data as ServiceDomainsSaved, runner), requestId);
    return successResponse(data, requestId);
  } catch (e) {
    if (e instanceof PageError || e instanceof ServiceDomainsError) {
      const code = e.status === 501 ? "unsupported" : e.status === 409 ? "conflict" : e.status === 404 ? "not_found" : "validation_failed";
      const details = { ...(e.fields ? { fields: e.fields } : {}), ...(e instanceof ServiceDomainsError ? (e.details ?? {}) : {}) };
      return errorResponse(code, e.message, e.status, requestId, Object.keys(details).length ? details : undefined);
    }
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}
