// /v1/organizations/{org}/deploy/projects/{uuid}/environments/{env_uuid}/duplicates — DP-309: the never-started
// duplicates that the New Resource page created before DP-296, and their removal (projects/duplicates.ts).
//
//   GET    …/duplicates   the candidates, each with the resource it duplicates; canDelete
//   POST   …/duplicates   { uuids }: removes exactly these, each still a candidate, through the delete path of a
//                         resource that never ran (no server is asked); all or nothing
//
// deploy.resource.read to read, deploy.resource.write to remove (a denial answers 404, never leaks); the removal is a
// delete, so it asks for the session's password confirmation as the Danger Zone's delete does (DP-266). Everything
// runs in one transaction confined to the org (withOrg).
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { withOrg, findProjectByUuid, findEnvironmentByUuid, listEnvironmentServices, listEnvironmentDatabases, serviceHasRun, serviceWasEverStarted } from "@saas/db/deploy";
import { errorResponse, methodNotAllowed, successResponse, validationError } from "../http.js";
import { authorizeDeploy, columnCipher, readJson } from "./cloud-tokens.js";
import { serviceResourcesContext } from "./service-configuration.js";
import { sqlStore as databaseSqlStore } from "./databases.js";
import type { KeyCipher } from "../private-keys/service.js";
import { DatabaseError } from "../databases/service.js";
import { ServiceConfigurationError } from "../services/configuration.js";
import { DUPLICATE_MESSAGES, DuplicateError, findDuplicates, removeDuplicates, validateDuplicateUuids, type DuplicateContext, type DuplicateStore } from "../projects/duplicates.js";

const UUID_RE = /^[A-Za-z0-9-]{1,255}$/;

export type EnvironmentDuplicatesRunner = <T>(env: Env, orgId: string, fn: (ctx: DuplicateContext) => Promise<T>) => Promise<T>;

function duplicateSqlStore(tx: SqlExecutor): DuplicateStore {
  return {
    findProject: (uuid) => findProjectByUuid(tx, uuid),
    findEnvironment: (projectId, uuid) => findEnvironmentByUuid(tx, projectId, uuid),
    services: (environmentId) => listEnvironmentServices(tx, environmentId),
    databases: (environmentId) => listEnvironmentDatabases(tx, environmentId),
    serviceStarted: async (serviceId) => (await serviceHasRun(tx, serviceId)) || (await serviceWasEverStarted(tx, serviceId)),
  };
}

/** One org's duplicates context over a transaction confined to that org (exported for the tests). */
export function duplicateContext(tx: SqlExecutor, orgId: string, secret: string | undefined): DuplicateContext {
  const ciphers = new Map<string, KeyCipher>();
  const cipher = (column: string): KeyCipher => {
    let found = ciphers.get(column);
    if (!found) ciphers.set(column, (found = columnCipher(tx, orgId, secret, column)));
    return found;
  };
  // No job queue and no server access: only a resource that never ran can be deleted this way.
  return { store: duplicateSqlStore(tx), service: serviceResourcesContext(tx, orgId, secret), database: { store: databaseSqlStore(tx, orgId), cipher } };
}

export const runEnvironmentDuplicatesInOrg: EnvironmentDuplicatesRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, (tx) => fn(duplicateContext(tx, orgId, env.DEPLOY_ENCRYPTION_KEY)));
  } finally {
    await db.dispose();
  }
};

export async function handleEnvironmentDuplicates(
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgId: string,
  path: { projectUuid: string; environmentUuid: string },
  request: Request,
  runner: EnvironmentDuplicatesRunner = runEnvironmentDuplicatesInOrg,
): Promise<Response> {
  const notFound = () => errorResponse("not_found", "Not found", 404, requestId);
  const { projectUuid, environmentUuid } = path;
  if (!UUID_RE.test(projectUuid) || !UUID_RE.test(environmentUuid)) return notFound();
  const method = request.method;
  if (method !== "GET" && method !== "POST") return methodNotAllowed(requestId);
  const write = method === "POST";
  const body = write ? await readJson(request) : {};
  const auth = await authorizeDeploy(env, requestId, actor, orgId, write);
  if (!auth.ok) return auth.response;
  try {
    if (!write) {
      const found = await runner(env, orgId, (ctx) => findDuplicates(ctx, projectUuid, environmentUuid));
      return found ? successResponse({ ...found, canDelete: auth.canWrite }, requestId) : notFound();
    }
    const uuids = validateDuplicateUuids(body);
    if (!uuids) return validationError(requestId, { uuids: [DUPLICATE_MESSAGES.uuidsRequired] });
    const removed = await runner(env, orgId, (ctx) => removeDuplicates(ctx, projectUuid, environmentUuid, uuids));
    return removed ? successResponse(removed, requestId) : notFound();
  } catch (e) {
    if (e instanceof DuplicateError) return errorResponse("conflict", e.message, e.status, requestId);
    // A delete path's refusal (a resource that ran: 501), which rolls back every delete of the request.
    if (e instanceof ServiceConfigurationError || e instanceof DatabaseError) {
      return errorResponse("conflict", e.message, 409, requestId);
    }
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}
