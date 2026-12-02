// Derived from coollabsio/coolify@91b7e3e:app/Actions/ImageScan/UpdateResourceImage.php (its saves) (Apache-2.0),
// modified.
//
// DP-238: what Update image writes — an application's docker_registry_image_tag, a standalone database's image, a
// service's docker_compose_raw and the image of its applications and databases — each Coolify's save() of one model.
// Take the transaction of withOrg(). No migration.
import type { SqlExecutor } from "../hyperdrive/executor.js";
import { DATABASE_TABLES, type DatabaseEngine } from "./databases.js";

const NOW = "date_trunc('second', timezone('UTC', now()))";

export async function updateApplicationImageTag(tx: SqlExecutor, applicationId: string | number, tag: string | null): Promise<void> {
  await tx.execute(`UPDATE deploy.applications SET docker_registry_image_tag = $2, updated_at = ${NOW} WHERE id = $1`, [applicationId, tag]);
}

export async function updateDatabaseImage(tx: SqlExecutor, engine: DatabaseEngine, databaseId: string | number, image: string): Promise<void> {
  await tx.execute(`UPDATE deploy.${DATABASE_TABLES[engine].table} SET image = $2, updated_at = ${NOW} WHERE id = $1`, [databaseId, image]);
}

/** The service's docker_compose_raw; undefined when the service is not the org's. */
export async function findServiceComposeRaw(tx: SqlExecutor, serviceId: string | number): Promise<string | null | undefined> {
  const r = await tx.execute<{ raw: string | null }>("SELECT docker_compose_raw AS raw FROM deploy.services WHERE id = $1 AND deleted_at IS NULL", [serviceId]);
  return r.rows.length === 0 ? undefined : (r.rows[0]!.raw ?? null);
}

export async function updateServiceComposeRaw(tx: SqlExecutor, serviceId: string | number, raw: string | null): Promise<void> {
  await tx.execute(`UPDATE deploy.services SET docker_compose_raw = $2, updated_at = ${NOW} WHERE id = $1`, [serviceId, raw]);
}

export async function updateServicePartImage(tx: SqlExecutor, kind: "application" | "database", partId: string | number, image: string): Promise<void> {
  await tx.execute(`UPDATE deploy.${kind === "application" ? "service_applications" : "service_databases"} SET image = $2, updated_at = ${NOW} WHERE id = $1`, [partId, image]);
}
