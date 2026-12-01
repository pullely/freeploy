// Derived from coollabsio/coolify@91b7e3e:app/Jobs/DeleteResourceJob.php (deleteLocalResource, cancelActiveDeployments,
// volumeBackupSchedules), app/Livewire/Project/Shared/Danger.php (delete: the soft delete),
// app/Models/LocalPersistentVolume.php (isSharedWithAnotherResource) and app/Models/Application.php (the
// forceDeleting hook, deleteVolumes) (Apache-2.0), modified.
//
// What deleting an application removes from the database, once nothing of it
// is left on a server: DeleteResourceJob::deleteLocalResource() and the
// model's forceDeleting hook, row for row. Every function takes the
// transaction of withOrg(): row-level security confines each query to that
// org.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";
import { APPLICATION_MORPH_CLASS, FILE_VOLUME_MORPH_CLASS, PERSISTENT_VOLUME_MORPH_CLASS } from "./storages.js";
import { deleteAdditionalDestinations } from "./additional-destinations.js";

/** $application->deployment_queue: whether a deployment was ever queued for it (application_id is a string column). */
export async function applicationHasDeployments(tx: SqlExecutor, id: string | number): Promise<boolean> {
  const r = await tx.execute("SELECT 1 FROM deploy.application_deployment_queues WHERE application_id = $1 LIMIT 1", [String(id)]);
  return r.rows.length > 0;
}

/**
 * deleteLocalResource() and forceDelete() for an application, in Coolify's
 * order:
 *
 *   the backup schedules of its volumes and directories (with their
 *   executions and S3 links, which Coolify's foreign keys cascade to),
 *   its volume, file and directory mounts, its environment variables
 *   (production and preview), its settings row, its secret manager link, its
 *   scheduled tasks (with their executions), its tags (the pivot rows: the
 *   tags stay), its additional destinations (the pivot rows, which Coolify's
 *   foreign key cascades to), its previews, its deployment records, and the
 *   application.
 *
 * Coolify soft-deletes the previews (`previews()->delete()`); here they go
 * with the application. False when the application is not there.
 */
export async function deleteApplication(tx: SqlExecutor, id: string | number): Promise<boolean> {
  const app = [APPLICATION_MORPH_CLASS, id];
  const schedules = `SELECT b.id FROM deploy.scheduled_volume_backups b
    WHERE (b.backupable_type = $3 AND b.backupable_id IN (SELECT v.id FROM deploy.local_persistent_volumes v WHERE v.resource_type = $1 AND v.resource_id = $2))
       OR (b.backupable_type = $4 AND b.backupable_id IN (SELECT f.id FROM deploy.local_file_volumes f WHERE f.resource_type = $1 AND f.resource_id = $2))`;
  const morphs = [...app, PERSISTENT_VOLUME_MORPH_CLASS, FILE_VOLUME_MORPH_CLASS];
  await tx.execute(`DELETE FROM deploy.scheduled_volume_backup_executions WHERE scheduled_volume_backup_id IN (${schedules})`, morphs);
  await tx.execute(`DELETE FROM deploy.scheduled_volume_backup_s3_storage WHERE scheduled_volume_backup_id IN (${schedules})`, morphs);
  await tx.execute(`DELETE FROM deploy.scheduled_volume_backups WHERE id IN (${schedules})`, morphs);
  await tx.execute("DELETE FROM deploy.local_persistent_volumes WHERE resource_type = $1 AND resource_id = $2", app);
  await tx.execute("DELETE FROM deploy.local_file_volumes WHERE resource_type = $1 AND resource_id = $2", app);
  await tx.execute("DELETE FROM deploy.environment_variables WHERE resourceable_type = $1 AND resourceable_id = $2", app);
  await tx.execute("DELETE FROM deploy.application_settings WHERE application_id = $1", [id]);
  await tx.execute("DELETE FROM deploy.secret_manager_links WHERE resourceable_type = $1 AND resourceable_id = $2", app);
  await tx.execute("DELETE FROM deploy.scheduled_task_executions WHERE scheduled_task_id IN (SELECT t.id FROM deploy.scheduled_tasks t WHERE t.application_id = $1)", [id]);
  await tx.execute("DELETE FROM deploy.scheduled_tasks WHERE application_id = $1", [id]);
  await tx.execute("DELETE FROM deploy.taggables WHERE taggable_type = $1 AND taggable_id = $2", app);
  await deleteAdditionalDestinations(tx, id);
  await tx.execute("DELETE FROM deploy.application_previews WHERE application_id = $1", [id]);
  await tx.execute("DELETE FROM deploy.application_deployment_queues WHERE application_id = $1", [String(id)]);
  const r = await tx.execute("DELETE FROM deploy.applications WHERE id = $1 RETURNING id", [id]);
  return r.rows.length > 0;
}

/** Laravel's timestamps are UTC wall-clock times in TIMESTAMP(0) WITHOUT TIME ZONE columns. */
const NOW = "date_trunc('second', timezone('UTC', now()))";

/**
 * Danger::delete(): `$this->resource->delete()`, the soft delete before DeleteResourceJob, so the environment's
 * page no longer lists the application while its server is cleaned up (DP-134). False when it is not there.
 */
export async function softDeleteApplication(tx: SqlExecutor, id: string | number): Promise<boolean> {
  const r = await tx.execute(`UPDATE deploy.applications SET deleted_at = ${NOW}, updated_at = ${NOW} WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [id]);
  return r.rows.length > 0;
}

/** An active deployment DeleteResourceJob::cancelActiveDeployments() cancelled. */
export interface CancelledDeploymentRow extends SqlRow {
  id: string | number;
  deployment_uuid: string;
  server_id: string | number | null;
}

/**
 * DeleteResourceJob::cancelActiveDeployments(), its update: the application's queued and in-progress deployments
 * are cancelled by the user, with finished_at now (DP-134).
 */
export async function cancelActiveApplicationDeployments(tx: SqlExecutor, applicationId: string | number): Promise<CancelledDeploymentRow[]> {
  const r = await tx.execute<CancelledDeploymentRow>(
    `UPDATE deploy.application_deployment_queues SET status = 'cancelled-by-user', finished_at = ${NOW}, updated_at = ${NOW}
      WHERE application_id = $1 AND status IN ('queued', 'in_progress') RETURNING id, deployment_uuid, server_id`,
    [String(applicationId)],
  );
  return r.rows;
}

/**
 * DP-143: CleanupPreviewDeployment and DeleteResourceJob for a preview — the active deployments of one pull request,
 * cancelled ($deployment->update(['status' => 'cancelled-by-user'])).
 */
export async function cancelActivePullRequestDeployments(tx: SqlExecutor, applicationId: string | number, pullRequestId: number): Promise<CancelledDeploymentRow[]> {
  const r = await tx.execute<CancelledDeploymentRow>(
    `UPDATE deploy.application_deployment_queues SET status = 'cancelled-by-user', updated_at = ${NOW}
      WHERE application_id = $1 AND pull_request_id = $2 AND status IN ('queued', 'in_progress') RETURNING id, deployment_uuid, server_id`,
    [String(applicationId), pullRequestId],
  );
  return r.rows;
}

/** A volume of the application, as Application::deleteVolumes() reads it. */
export interface ApplicationVolumeForDeletion extends SqlRow {
  name: string;
  /** LocalPersistentVolume::isSharedWithAnotherResource(): an application's volume is shared when it mounts a SQLite database's. */
  shared: boolean;
}

/** $this->persistentStorages()->get(), for Application::deleteVolumes() (DP-134). */
export async function listApplicationVolumesForDeletion(tx: SqlExecutor, applicationId: string | number): Promise<ApplicationVolumeForDeletion[]> {
  const r = await tx.execute<ApplicationVolumeForDeletion>(
    "SELECT name, (standalone_sqlite_id IS NOT NULL) AS shared FROM deploy.local_persistent_volumes WHERE resource_type = $1 AND resource_id = $2 ORDER BY id",
    [APPLICATION_MORPH_CLASS, applicationId],
  );
  return r.rows;
}
