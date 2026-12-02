// Derived from coollabsio/coolify@91b7e3e:app/Actions/ImageScan/UpdateResourceImage.php (its saves, the variables,
// the pins, queue_application_deployment(), RestartDatabase and RestartService) (Apache-2.0), modified.
//
// DP-238: Update image's effects in the request's transaction (image-scan/update-image.ts): each save one UPDATE; a
// variable's value encrypted as every environment variable is (an application's new variable gets its preview copy,
// as the model's created hook makes it); the start pins in the org's image scan cache; the deploy queued with
// queue_application_deployment() (its row now, its Workflow after the commit); RestartDatabase's own refusal of a
// server that is not functional answered here, then the database's and the service's restart queued as resource jobs
// of the deployment Workflow after the commit (StartService with stopBeforeStart and pullLatestImages).
import {
  deleteEnvironmentVariables,
  findEnvironmentVariablesByKey,
  forgetImageScanCache,
  getImageScanCache,
  insertEnvironmentVariable,
  putImageScanCache,
  updateApplicationImageOverrides,
  updateApplicationImageTag,
  updateDatabaseImage,
  updateEnvironmentVariable,
  updateServiceComposeRaw,
  updateServicePartImage,
  type DatabaseEngine,
  type DeployDeploymentRow,
} from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { newPublicId } from "../helpers/names.js";
import { ENVIRONMENT_VARIABLE_VERSION } from "../environment-variables/service.js";
import { queueDeployment } from "../deployments/service.js";
import { deploymentServiceContext } from "../handlers/deployments.js";
import type { ResourceJobParams } from "../deployments/resource-jobs.js";
import { forgetStartPins, putStartPin, type PinCache } from "./start-pin.js";
import type { ApplicationModel, DatabaseModel, ServiceModel } from "./model.js";
import type { UpdateImageEffects, VariableRow } from "./update-image.js";

export interface UpdateImageSqlContext {
  tx: SqlExecutor;
  env: Env;
  orgId: string;
  /** The deployments queued, started after the commit. */
  started: DeployDeploymentRow[];
  /** The restarts queued, dispatched after the commit. */
  jobs: ResourceJobParams[];
  /** Whether the server of a database is functional (RestartDatabase: 'Server is not functional'). */
  databaseServerFunctional: (database: DatabaseModel) => Promise<boolean>;
}

const variableType = (resource: ApplicationModel | ServiceModel): "application" | "service" => (resource.kind === "application" ? "application" : "service");

export function sqlUpdateImageEffects(c: UpdateImageSqlContext): UpdateImageEffects {
  const { tx, orgId } = c;
  const cipher = columnCipher(tx, orgId, c.env.DEPLOY_ENCRYPTION_KEY, "environment_variables.value");
  const pins: PinCache = {
    cacheGet: (key) => getImageScanCache(tx, key),
    cachePut: (key, value, seconds) => putImageScanCache(tx, orgId, key, value, seconds),
    cacheAdd: async () => true,
    cacheForget: (key) => forgetImageScanCache(tx, key),
  };
  const insert = (resource: ApplicationModel | ServiceModel, key: string, value: string, isPreview: boolean) =>
    insertEnvironmentVariable(tx, variableType(resource), resource.id, {
      orgId,
      uuid: newPublicId(),
      key,
      value,
      comment: null,
      order: null,
      isPreview,
      isMultiline: false,
      isLiteral: false,
      isRuntime: true,
      isBuildtime: true,
      isRequired: false,
      isShownOnce: false,
      isShared: false,
      version: ENVIRONMENT_VARIABLE_VERSION,
    });
  return {
    setApplicationTag: (application, tag) => updateApplicationImageTag(tx, application.id, tag),
    setComposeOverrides: (application, overrides) => updateApplicationImageOverrides(tx, application.id, overrides === null ? null : JSON.stringify(overrides)),
    setDatabaseImage: (database, image) => updateDatabaseImage(tx, database.engine as DatabaseEngine, database.id, image),
    setServiceCompose: (service, raw) => updateServiceComposeRaw(tx, service.id, raw),
    setPartImage: (part, image) => updateServicePartImage(tx, part.kind === "serviceApplication" ? "application" : "database", part.id, image),
    findVariable: async (resource, key) => {
      const row = (await findEnvironmentVariablesByKey(tx, variableType(resource), resource.id, false, key))[0];
      if (row === undefined) return null;
      return { id: row.id, value: row.value === null ? null : await cipher.decrypt(row.value), isShownOnce: row.is_shown_once === true };
    },
    updateVariable: async (_resource, variable, value) => {
      await updateEnvironmentVariable(tx, variable.id, { value: value === null ? null : await cipher.encrypt(value) });
    },
    createVariable: async (resource, key, value) => {
      const encrypted = await cipher.encrypt(value);
      const row = await insert(resource, key, encrypted, false);
      // The application's created hook: a preview copy of a key that has none.
      if (resource.kind === "application" && (await findEnvironmentVariablesByKey(tx, "application", resource.id, true, key)).length === 0) await insert(resource, key, encrypted, true);
      return { id: row!.id, value, isShownOnce: false } satisfies VariableRow;
    },
    deleteVariable: async (_resource, variable) => {
      await deleteEnvironmentVariables(tx, [variable.id]);
    },
    putPin: (owner, ref, digest) => putStartPin(pins, owner, ref, digest),
    forgetPins: (owner) => forgetStartPins(pins, owner),
    deploy: async (application) => {
      const outcome = await queueDeployment(deploymentServiceContext(tx, orgId, c.env), application.uuid, {});
      if (outcome === null) throw new Error("The application is gone.");
      if (outcome.status === "queued" && outcome.dispatch !== null) c.started.push(outcome.dispatch);
      return { status: outcome.status, message: outcome.message ?? null };
    },
    restartDatabase: async (database) => {
      if (!(await c.databaseServerFunctional(database))) return "Server is not functional";
      c.jobs.push({ orgId, resource: "database", job: "restart", uuid: database.uuid, dockerCleanup: true });
      return null;
    },
    restartService: async (service) => {
      c.jobs.push({ orgId, resource: "service", job: "restart", uuid: service.uuid, pullLatestImages: true, dockerCleanup: true });
    },
    serviceStartRunning: async () => false,
  };
}
