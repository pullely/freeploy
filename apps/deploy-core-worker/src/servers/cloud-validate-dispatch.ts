// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ValidateNewCloudServerJob.php (dispatch) (Apache-2.0), modified.
//
// ValidateNewCloudServerJob::dispatch($server) (DP-160): a "cloud" instance of the server's Workflow, whose steps are
// servers/cloud-validate.ts. Kept apart from that module so that the controllers that dispatch it do not import the
// provider clients it reads back through.
import type { Env } from "../env.js";

/** A "cloud" instance of the server's Workflow. */
export interface CloudValidateParams {
  kind: "cloud";
  /** The org's uuid. */
  orgId: string;
  serverId: string;
}

/** A "cloud" Workflow instance's id: the server's uuid and the time (at most 64 characters of [A-Za-z0-9_-]). */
export const cloudValidateInstanceId = (serverUuid: string, now: Date): string => `cloud-${serverUuid}-${now.getTime()}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);

/** ValidateNewCloudServerJob::dispatch($server) — where SSH_SESSION and SERVER_INSTALL_WORKFLOW are bound; else undefined. */
export function cloudValidationDispatcherOf(orgId: string, env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW">): ((server: { id: string | number; uuid: string }) => Promise<void>) | undefined {
  const workflow = env.SERVER_INSTALL_WORKFLOW;
  if (!workflow || !env.SSH_SESSION) return undefined;
  return async (server) => {
    const params: CloudValidateParams = { kind: "cloud", orgId, serverId: String(server.id) };
    await workflow.create({ id: cloudValidateInstanceId(server.uuid, new Date()), params });
  };
}
