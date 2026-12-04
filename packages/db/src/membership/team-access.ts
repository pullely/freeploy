// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Team/Member/Access.php (scopeOptionsFor, validTargets)
// (Apache-2.0), modified.
//
// A member's access editor (freeploy-coolify-parity DP10, DP-264): every project, environment and resource of the
// team, for the scope picker and for the targets a save may name. They are deploy-core's records, read here, read
// only, through withOrg() as team-danger.ts reads them (membership-worker has no binding to deploy-core-worker).
// No request scope limits it: only owners and admins open the editor, and they see the whole team.
import type { TransactionalSqlExecutor } from "../hyperdrive/executor.js";
import { withOrg, ACCESS_RESOURCE_TABLES } from "../deploy/index.js";

/** One option of the scope picker: `team`, or `<scope>:<uuid>`; a header row only names a group. */
export interface TeamAccessTarget {
  value: string;
  label: string;
  header?: true;
}

/** SORT_NATURAL | SORT_FLAG_CASE. */
const natural = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });

/** Access::scopeOptionsFor(): the headers and the targets in Coolify's order. */
export async function teamAccessTargets(db: TransactionalSqlExecutor, orgId: string): Promise<TeamAccessTarget[]> {
  return withOrg(db, orgId, async (tx) => {
    const projects = (await tx.execute<{ id: string; uuid: string; name: string }>(`SELECT id::text AS id, uuid, name FROM deploy.projects ORDER BY name`)).rows;
    const environments = (
      await tx.execute<{ id: string; uuid: string; name: string; project_id: string }>(
        `SELECT e.id::text AS id, e.uuid, e.name, e.project_id::text AS project_id FROM deploy.environments e JOIN deploy.projects p ON p.id = e.project_id WHERE e.uuid IS NOT NULL`,
      )
    ).rows;
    const union = ACCESS_RESOURCE_TABLES.map((t) => `SELECT uuid::text AS uuid, name, environment_id FROM deploy.${t}`).join(" UNION ALL ");
    const resources = (await tx.execute<{ uuid: string; name: string; environment_id: string }>(`SELECT r.uuid, r.name, r.environment_id::text AS environment_id FROM (${union}) r`)).rows;

    const projectNames = new Map(projects.map((p) => [p.id, p.name]));
    const environmentPaths = new Map(environments.map((e) => [e.id, `${projectNames.get(e.project_id) ?? ""} / ${e.name}`]));
    const envOptions = environments.map((e) => ({ value: `environment:${e.uuid}`, label: environmentPaths.get(e.id)! })).sort((a, b) => natural(a.label, b.label));
    const resourceOptions = resources
      .filter((r) => environmentPaths.has(r.environment_id))
      .map((r) => ({ value: `resource:${r.uuid}`, label: `${environmentPaths.get(r.environment_id)} / ${r.name}` }))
      .sort((a, b) => natural(a.label, b.label));

    return [
      { value: "__team", label: "Team", header: true },
      { value: "team", label: "Whole team" },
      ...(projects.length ? [{ value: "__projects", label: "Projects", header: true as const }] : []),
      ...projects.map((p) => ({ value: `project:${p.uuid}`, label: p.name })),
      ...(envOptions.length ? [{ value: "__environments", label: "Environments", header: true as const }] : []),
      ...envOptions,
      ...(resourceOptions.length ? [{ value: "__resources", label: "Resources", header: true as const }] : []),
      ...resourceOptions,
    ];
  });
}
