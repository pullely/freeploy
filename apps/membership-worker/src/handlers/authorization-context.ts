import type { Env } from "../env.js";
import type { AuthorizationContextRequest, AuthorizationContextResponse } from "@saas/contracts/policy";
import type { MembershipRepository } from "@saas/db/membership";
import { createMembershipRepository } from "@saas/db/membership";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { asUuid } from "@saas/db/ids";
import { authorizationFacts } from "../membership-facts.js";
import { findMemberAccess } from "@saas/db/membership";
import { errorResponse, successResponse, validationError } from "../http.js";

const SUBJECT_TYPES = new Set(["user", "service_principal", "workflow", "system"]);

export interface HandleAuthorizationContextDeps {
  repo?: MembershipRepository;
  /** DP-264: the subject's stored grants (organization_members.access); null for the default grants. */
  memberAccess?: (orgId: string, subjectId: string) => Promise<unknown>;
}

export async function handleAuthorizationContext(
  request: Request,
  env: Env,
  requestId: string,
  deps?: HandleAuthorizationContextDeps,
): Promise<Response> {
  if (!env.PLATFORM_DB) {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return validationError(requestId, { body: ["Invalid JSON"] });
  }

  if (!body || typeof body !== "object") {
    return validationError(requestId, { body: ["Request body must be an object"] });
  }

  const req = body as Record<string, unknown>;

  if (!req.subject || typeof req.subject !== "object") {
    return validationError(requestId, { subject: ["Required"] });
  }
  const subject = req.subject as Record<string, unknown>;
  if (typeof subject.type !== "string" || !SUBJECT_TYPES.has(subject.type)) {
    return validationError(requestId, { "subject.type": ["Must be one of: user, service_principal, workflow, system"] });
  }
  if (typeof subject.id !== "string" || subject.id.length === 0) {
    return validationError(requestId, { "subject.id": ["Required"] });
  }

  if (typeof req.orgId !== "string" || req.orgId.length === 0) {
    return validationError(requestId, { orgId: ["Required"] });
  }

  const typedReq: AuthorizationContextRequest = {
    subject: { type: subject.type as AuthorizationContextRequest["subject"]["type"], id: subject.id },
    orgId: req.orgId,
  };

  const executor = deps?.repo ? null : createSqlExecutor(env.PLATFORM_DB);

  try {
    // DP-260: the facts every authorization decision rests on are read in a transaction, so Hyperdrive's query cache
    // never answers them: a removed member or a lost role takes effect at once here (deploy-core-worker's own cache
    // of these facts is the one bound, and only for reads).
    // DP-264: after the role facts, the subject's access grants (AccessResolver::memberGrants()) — in the same
    // transaction, so a narrowed grant is never answered from Hyperdrive's cache either.
    const read = async (repo: MembershipRepository, db: SqlExecutor | null) => {
      const roles = await repo.listRoleAssignments(asUuid(typedReq.orgId), typedReq.subject.id);
      if (!roles.ok) return { roles, access: null as unknown };
      const access = deps?.memberAccess
        ? await deps.memberAccess(typedReq.orgId, typedReq.subject.id)
        : db && roles.value.some((ra) => ra.scopeKind === "organization")
          ? (await findMemberAccess(db, asUuid(typedReq.orgId), typedReq.subject.id)).access
          : null;
      return { roles, access };
    };
    const { roles: rolesResult, access: storedAccess } = deps?.repo
      ? await read(deps.repo, executor)
      : await executor!.transaction((tx) => read(createMembershipRepository(tx), tx));
    if (!rolesResult.ok) {
      return errorResponse("internal_error", "Failed to retrieve authorization context", 500, requestId);
    }
    const memberships = authorizationFacts(typedReq.orgId, rolesResult.value, storedAccess);
    const responseBody: AuthorizationContextResponse = { memberships: memberships as AuthorizationContextResponse["memberships"] };

    return successResponse(responseBody, requestId);
  } catch (err) {
    const e = err as { name?: unknown; message?: unknown; code?: unknown };
    console.error("[membership] authorization-context failed", {
      requestId,
      name: typeof e?.name === "string" ? e.name : undefined,
      message: typeof e?.message === "string" ? e.message : undefined,
      code: typeof e?.code === "string" ? e.code : undefined,
    });
    return errorResponse("internal_error", "An unexpected error occurred", 500, requestId);
  } finally {
    if (executor) await executor.dispose();
  }
}
