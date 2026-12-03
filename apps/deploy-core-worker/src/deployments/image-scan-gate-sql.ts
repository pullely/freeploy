// Derived from coollabsio/coolify@91b7e3e:app/Services/ImageScan/DeploymentImageScan.php (its queries) and
// app/Jobs/ScanResourceImagesJob.php (dispatch) (Apache-2.0), modified.
//
// DP-219: what the image scan steps of a deployment (image-scan-gate.ts) read and write in Freeploy's database, each call
// its own transaction confined to the org: the application's scans with their data, the servers' scan settings, the scan
// rows and cache entries of a scan (image-scan/scan-jobs.ts' store), the deployment's gate columns, the start pins, and the
// "image-scan" instance of the server's Workflow that scans the started images.
import { DEPLOY_ANYWAY_MEMBER } from "./service.js";
import {
  findApplicationScanSettings,
  findDeploymentGate,
  findImageScanRunServer,
  finishedDeploymentOfCommit,
  hasEarlierFinishedDeployment,
  linkImageScansToDeployment,
  listBlockedGateDeployments,
  saveDeploymentGateResult,
  updateApplicationImageOverrides,
  deploymentStatus,
} from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { afterScan, queueCandidateCheck } from "../image-scan/candidate-jobs.js";
import { findResource, loadScanData, refreshScanSummaries } from "../image-scan/data.js";
import { MORPH } from "../image-scan/model.js";
import { shouldRefresh } from "../image-scan/refresh-candidates.js";
import { newRunId } from "../image-scan/scan-image.js";
import { decryptor, dispatchResourceScan, inOrg, scannerServerOf, sqlScanStore, type ImageScanDeps, type ImageScanWorkflow } from "../image-scan/scan-jobs.js";
import { takeStartPins } from "../image-scan/start-pin.js";
import type { DeploymentGateColumns, GateData, ImageScanGateDeps } from "./image-scan-gate.js";

const number = (value: unknown): number | null => (value === null || value === undefined || value === "" ? null : Number(value));

/** The gate's deps for one deployment of an application, over the image scan deps of its Workflow step. */
export function sqlImageScanGateDeps(
  deps: ImageScanDeps,
  orgId: string,
  deployment: { id: string | number; applicationId: string | number; applicationUuid: string },
  workflow: ImageScanWorkflow | null,
): ImageScanGateDeps {
  const run = <T>(fn: (tx: SqlExecutor) => Promise<T>) => inOrg(deps, orgId, fn);
  const now = () => (deps.now ?? (() => new Date()))();
  const load = (tx: SqlExecutor): Promise<GateData | null> =>
    (async () => {
      const resource = await findResource(tx, "application", deployment.applicationUuid, decryptor(tx, orgId, deps.secret));
      if (resource === null || resource.kind !== "application") return null;
      const data = await loadScanData(tx, [resource], now(), true);
      const settings = await findApplicationScanSettings(tx, resource.id);
      return { application: resource, data, imageBuildsByTeam: settings?.image_builds_by_team ?? null };
    })();
  const applicationId = Number(deployment.applicationId);
  return {
    load: () => run(load),
    scanServer: (serverId) =>
      run(async (tx) => {
        const row = await findImageScanRunServer(tx, serverId);
        return row === null ? null : { id: Number(row.id), uuid: row.uuid, name: row.name, isImageScanEnabled: row.is_image_scan_enabled, serverMetadata: row.server_metadata };
      }),
    scannerServer: (serverId) =>
      run(async (tx) => {
        const row = await findImageScanRunServer(tx, serverId);
        return row === null ? null : scannerServerOf(row);
      }),
    scanStore: (serverId) => sqlScanStore(deps, orgId, serverId),
    hasEarlierFinishedDeployment: () => run((tx) => hasEarlierFinishedDeployment(tx, applicationId, deployment.id)),
    commitRanBefore: (commit, pullRequestId) => run((tx) => finishedDeploymentOfCommit(tx, applicationId, commit, pullRequestId)),
    blockedDeployments: () => run(async (tx) => (await listBlockedGateDeployments(tx, applicationId, deployment.id)).map((r) => ({ id: Number(r.id), imageId: r.image_id }))),
    gateColumns: () =>
      run(async (tx): Promise<DeploymentGateColumns | null> => {
        const row = await findDeploymentGate(tx, deployment.id);
        if (row === null) return null;
        const hasParent = row.parent_deployment_uuid !== null && row.parent_deployment_uuid !== "";
        return { bypassedBy: number(row.scan_gate_bypassed_by), result: row.scan_gate_result, hasParent, parentBypassedBy: number(row.parent_scan_gate_bypassed_by), parentResult: row.parent_scan_gate_result };
      }),
    // DP-229: "Deploy anyway" from the console stores DEPLOY_ANYWAY_MEMBER (Freeploy's users are not deploy rows); any other
    // id is not a user Freeploy knows, so the log reads "a deleted user", as Coolify's does for a user that is gone.
    userName: async (userId) => (userId === DEPLOY_ANYWAY_MEMBER ? "a member of the team" : null),
    saveGateResult: (json) => run((tx) => saveDeploymentGateResult(tx, deployment.id, json)),
    deploymentStatus: () => run((tx) => deploymentStatus(tx, deployment.id)),
    linkScans: (scanIds) => run((tx) => linkImageScansToDeployment(tx, MORPH.application, applicationId, scanIds, deployment.id)),
    refreshSummaries: (scanIds) => run((tx) => refreshScanSummaries(tx, scanIds, now(), decryptor(tx, orgId, deps.secret))),
    saveComposeImageOverrides: (json) => run((tx) => updateApplicationImageOverrides(tx, applicationId, json)),
    takeStartPins: (serverId) => takeStartPins(sqlScanStore(deps, orgId, serverId), { morphClass: MORPH.application, id: applicationId }, serverId),
    afterScan: (scanId) => afterScan(deps, orgId, scanId),
    queueCandidates: async (scanId) => {
      const refresh = await run(async (tx) => {
        const loaded = await load(tx);
        const scan = loaded?.data.scans.find((s) => s.id === scanId);
        return loaded !== null && scan !== undefined && shouldRefresh(scan, loaded.data.owners.get(scan.id) ?? null, loaded.data);
      });
      if (refresh) await queueCandidateCheck(deps, orgId, scanId);
    },
    dispatchScan: async (imageRefs, baseImageRef) => {
      if (workflow === null) return;
      await dispatchResourceScan(workflow, {
        kind: "image-scan",
        orgId,
        resourceType: "application",
        resourceUuid: deployment.applicationUuid,
        imageRefs,
        afterStart: false,
        pullWhenMissing: false,
        deploymentQueueId: Number(deployment.id),
        baseImageRef,
      }, now());
    },
    pause: (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
    runId: deps.runId ?? newRunId,
  };
}
