// Derived from coollabsio/coolify@91b7e3e:app/Actions/Shared/CloneVolumeDataWithSourceStopped.php (handle: the chain
// it dispatches, $wasRunning) (Apache-2.0), modified.
//
// DP-173: what a clone queues for its volume data, and its dispatch as an instance of the deployment Workflow. Kept
// apart from the job (volume-clone-job.ts), which reaches the stop and start jobs, so that the clones' code imports
// nothing of them.
import type { Env } from "../env.js";

export type VolumeCloneSourceKind = "application" | "database" | "service";

/** One volume to copy: its name on the source's server and the clone's volume on the target server. */
export interface VolumeCloneItem {
  source: string;
  target: string;
  targetServerId: string;
  /** composeVolumeLabels()' project: the service's uuid for a service part, else the clone's uuid. */
  project: string | null;
}

/** What a clone queues: the source (to stop and start) and its volumes. */
export interface VolumeClonePlan {
  source: {
    kind: VolumeCloneSourceKind;
    /** The source's id (an application's stop job finds it by id). */
    id: string;
    uuid: string;
    name: string;
    serverId: string;
    /** filled($source->status) && ! $source->isExited(), when the clone was made. */
    wasRunning: boolean;
  };
  volumes: VolumeCloneItem[];
}

export interface VolumeCloneJobParams {
  /** The org's uuid. */
  orgId: string;
  volumeClone: VolumeClonePlan;
}

export const isVolumeCloneJob = (params: object): params is VolumeCloneJobParams => "volumeClone" in params;

/** filled($status) && ! isExited(): a status that is set and does not start with "exited". */
export const isRunningStatus = (status: string | null | undefined): boolean => typeof status === "string" && status.trim() !== "" && !status.startsWith("exited");

/** Freeploy's: the SSH executor and the deployment Workflow are bound (stage, prod). */
export const canCloneVolumes = (env: Pick<Env, "SSH_SESSION" | "DEPLOYMENT_WORKFLOW">): boolean => Boolean(env.SSH_SESSION && env.DEPLOYMENT_WORKFLOW);

/** CloneVolumeDataWithSourceStopped::run(): nothing without volumes; else an instance of the deployment Workflow. */
export async function dispatchVolumeCloneJob(env: Pick<Env, "DEPLOYMENT_WORKFLOW">, orgId: string, plan: VolumeClonePlan, now: Date = new Date()): Promise<void> {
  if (plan.volumes.length === 0) return;
  if (!env.DEPLOYMENT_WORKFLOW) throw new Error("the deployment Workflow is not bound to this Worker.");
  await env.DEPLOYMENT_WORKFLOW.create({ id: `volume-clone-${plan.source.uuid}-${now.getTime().toString(36)}`, params: { orgId, volumeClone: plan } });
}
