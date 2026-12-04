// Derived from coollabsio/coolify@91b7e3e:app/Http/Middleware/EnsureTeamWideAccess.php, routes/web.php (the
// `access.team-wide` routes) and app/Services/Access/AccessResolver.php (currentLayers()) (Apache-2.0), modified.
//
// A member's access grants in deploy-core-worker (DP-264).
//
// Every request of an actor in an org — the console's /v1/organizations/{org}/… and Coolify's /api/v1 — runs in an
// access scope (packages/db's runWithDeployAccess). The first authorization context read for that actor
// (membership-client.ts) records its grants there, and from then on every withOrg() of the request is confined to
// them by row-level security (packages/db/src/deploy/access-grants.ts, migration 980): a limited member sees, and so
// can act on, only the projects, environments and resources it is granted, on every route at once. A deploy query
// before the grants are known is refused.
//
// EnsureTeamWideAccess: the console's team-level pages — servers, keys and tokens, destinations, registries, S3
// storages, notifications, Git sources, tags, the team's and the servers' shared variables, the terminal, the canvases
// that list them, the team's image scanning settings — answer Coolify's 403 to a member whose grants do not cover the
// whole team. policy-worker decides it (deploy.team.read: TeamPolicy::view's allowsTeamWide(Read), the same test).
// /api/v1 has no such middleware in Coolify; its answers are only confined to the grants.
import type { Env } from "./env.js";
import type { ActorContext } from "./router.js";
import { runWithDeployAccess } from "@saas/db/deploy";
import { contextAccessGrants, grantsCoverWholeTeam } from "@saas/contracts/policy";
import { fetchAuthorizationContext } from "./membership-client.js";
import { authorizeViaPolicy } from "./policy-client.js";
import { errorResponse } from "./http.js";

/** EnsureTeamWideAccess's abort(403, …). */
export const TEAM_WIDE_ACCESS_MESSAGE = "Your access in this team is limited to some projects.";

/** The families below /deploy/ that are team-level pages in Coolify (the `access.team-wide` routes). */
const TEAM_WIDE_FAMILIES: ReadonlySet<string> = new Set([
  "servers",
  "private-keys",
  "cloud-tokens",
  "integration-tokens",
  "cloud-init-scripts",
  "destinations",
  "registries",
  "storages",
  "notifications",
  "sources",
  "tags",
  "terminal",
]);

/** Shared variables: the overview, the team's and the servers' (a project's and an environment's are not). */
const TEAM_WIDE_SHARED_VARIABLES: ReadonlySet<string> = new Set(["team", "servers", "server"]);
/** The canvas API's team-level lists (/canvas/api/… in Coolify: tags, the team's and servers' variables, servers, keys, GitHub Apps). */
const TEAM_WIDE_CANVAS: ReadonlySet<string> = new Set(["tags", "servers", "security", "github-apps", "dashboard"]);

/** Whether a console path below /v1/organizations/{org}/deploy/ is a team-level page (EnsureTeamWideAccess). */
export function isTeamWideDeployPath(below: string): boolean {
  const s = below.split("/").filter(Boolean);
  const [family, first, second] = s;
  if (!family) return false;
  if (TEAM_WIDE_FAMILIES.has(family)) return true;
  if (family === "team") return first === "image-scanning";
  if (family === "shared-variables") return first === undefined || TEAM_WIDE_SHARED_VARIABLES.has(first);
  if (family === "canvas") {
    // /canvas (DeployCanvas, team-wide) and its option lists of team-level things; a project's rows are not.
    if (first === undefined) return true;
    if (first === "options") return second !== "projects";
    if (first === "api") {
      if (second === "shared-variables") return s[3] === "team" || s[3] === "server";
      return second !== undefined && TEAM_WIDE_CANVAS.has(second);
    }
    return false;
  }
  return false;
}

const CONSOLE_ORG_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/(.*)$/;

/**
 * Run a request of an actor in an org inside its access scope; answer EnsureTeamWideAccess's 403 first for a
 * team-level console page when the actor's grants do not cover the team. Without an actor or an org: as it is.
 */
export async function withRequestAccess(
  request: Request,
  env: Env,
  requestId: string,
  actor: ActorContext | null,
  orgId: string | null,
  fn: () => Promise<Response>,
): Promise<Response> {
  if (!actor || !orgId) return fn();
  const scope = { orgId, subject: `${actor.subjectType}:${actor.subjectId}`, grants: undefined };
  return runWithDeployAccess(scope, async () => {
    // The actor's context first (kept for the request; the handler's own read reuses it), so that no handler reads
    // the database before the grants are known, whatever order it authorizes in. Unread (no binding, or
    // membership-worker failed): the scope's deploy queries are refused, and the handler denies on its own read.
    if (!env.MEMBERSHIP_WORKER) return fn();
    // DP-261: a GET may rest on the isolate's copy of the facts (30 s); any other method asks membership-worker. A
    // handler that needs a fresh answer for a GET asks again, and its answer replaces the scope's grants.
    const ctx = await fetchAuthorizationContext(env.MEMBERSHIP_WORKER, actor.subjectId, actor.subjectType, orgId, requestId, { cached: request.method === "GET" });
    const below = new URL(request.url).pathname.match(CONSOLE_ORG_RE)?.[2];
    if (below !== undefined && isTeamWideDeployPath(below) && env.POLICY_WORKER) {
      if (ctx.ok && !grantsCoverWholeTeam(contextAccessGrants(ctx.memberships, orgId))) {
        const decision = await authorizeViaPolicy(env.POLICY_WORKER, actor.subjectId, actor.subjectType, "deploy.team.read", { kind: "organization", orgId: orgId as never }, ctx.memberships, requestId);
        if (!decision.allow && decision.reason === "access_limited") return errorResponse("forbidden", TEAM_WIDE_ACCESS_MESSAGE, 403, requestId);
      }
    }
    return fn();
  });
}
