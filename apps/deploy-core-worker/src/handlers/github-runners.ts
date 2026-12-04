// Derived from coollabsio/coolify@91b7e3e:routes/web.php (server.github-runners), app/Livewire/Server/{GithubRunners,
// GithubRunnerExecutions,SysboxStatus}.php and app/Policies/ServerPolicy.php (view, update) (Apache-2.0), modified.
//
// DP-222: /v1/organizations/{org}/deploy/servers/{uuid}/github-runners — the server's GitHub runners page, routed by
// handleServers (servers.ts):
//
//   GET   /github-runners                              mount(): the form, the Apps, the recent runners
//   PATCH /github-runners                              submit() { the form's fields }
//   POST  /github-runners/toggle                       toggleEnabled() { the form's fields, for a first enable }
//   POST  /github-runners/executions/{uuid}/cancel     GithubRunnerExecutions::cancel()
//   POST  /github-runners/sysbox                       SysboxStatus::checkSysbox() — over SSH (501 without SSH_SESSION)
//   POST  /github-runners/sysbox/install               SysboxStatus::installSysbox() — the checks over SSH, then a
//                                                      "sysbox-install" instance of the server's Workflow (501 without);
//                                                      answers its activityId
//   GET   /github-runners/sysbox/install/{activityId}   DP-269: the activity monitor — the installation's status and log
//
// view = deploy.resource.read, update = deploy.resource.write; a denial answers 404. The Coolify host (localhost) answers
// { redirect } to the server's page, as mount() redirects. Every action answers the page again with its toasts.
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { findServerByUuid, withOrg } from "@saas/db/deploy";
import { errorResponse, methodNotAllowed, successResponse, validationError } from "../http.js";
import { authorizeDeploy, readJson } from "./cloud-tokens.js";
import { sourceFetch } from "./sources.js";
import { effectiveServerRole, serverShow } from "../servers/service.js";
import { serverRemoteOf } from "../servers/remote.js";
import { RunnerFormError, GITHUB_RUNNER_MESSAGES } from "../servers/github-runners.js";
import { cancelRunner, checkSysbox, formOf, installSysbox, runnerPage, submitRunnerForm, toggleRunners, type RunnerExecutionRow, type RunnerPageDeps, type RunnerServer, type RunnerAudit, type Toast } from "../servers/github-runners-page.js";
import { sqlRunnerApi, sqlRunnerPageStore } from "../servers/github-runners-sql.js";
import { dispatchSysboxInstall, isSysboxInstallOf, sysboxInstallActivity } from "../servers/sysbox-install-job.js";
import { hyperdriveAuditSink, type AuditSink } from "../audit/audit-log.js";
import { dispatchQueuedRunners, dispatchRunnerJob } from "../servers/github-runner-jobs.js";

/** What the page's actions reach in one org's transaction; replaceable for tests. */
export interface RunnerHandlerContext {
  server(uuid: string): Promise<RunnerServer | null>;
  deps(server: RunnerServer): RunnerPageDeps;
}

export type RunnerHandlerRunner = <T>(env: Env, orgId: string, fn: (ctx: RunnerHandlerContext) => Promise<T>) => Promise<T>;

/** The page's deps over one org's transaction, with the runner jobs' dispatch where they can run (DP-223). */
export function sqlRunnerContext(tx: SqlExecutor, orgId: string, env: Env): RunnerHandlerContext {
  const remoteOf = serverRemoteOf(tx, orgId, env);
  return {
    async server(uuid) {
      const row = await findServerByUuid(tx, uuid);
      if (!row) return null;
      const role = effectiveServerRole(row);
      return { id: row.id, show: serverShow(row), canBuild: role !== "deployment", isBuildServer: role === "build" };
    },
    deps(server) {
      const workflow = env.SERVER_INSTALL_WORKFLOW;
      return {
        store: sqlRunnerPageStore(tx, orgId),
        api: async (app) => {
          const api = await sqlRunnerApi(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, sourceFetch, app.id).api();
          if (!api) throw new RunnerFormError("No query results for model [App\\Models\\GithubApp].");
          return api;
        },
        remote: remoteOf
          ? async (command, throwError) => {
              const remote = await remoteOf(server.id);
              return remote ? remote.run([command], throwError) : null;
            }
          : null,
        ...(workflow
          ? {
              startSysboxInstall: (architecture: string, daemonConfig: string | null) =>
                dispatchSysboxInstall(workflow, server.show.uuid, { kind: "sysbox-install", orgId, serverId: String(server.id), architecture, daemonConfig }),
            }
          : {}),
        // DP-223: CleanupGithubRunnerJob::dispatch() and ProvisionGithubRunnerJob::dispatchQueued(), where the jobs can run.
        ...(workflow && env.SSH_SESSION
          ? {
              cleanup: async (execution: RunnerExecutionRow) => void (await dispatchRunnerJob(workflow, { kind: "github-runner", orgId, job: "cleanup", executionId: String(execution.id) }, execution.uuid)),
              dispatchQueued: async (githubAppId: string | number) => void (await dispatchQueuedRunners(workflow, tx, orgId, githubAppId)),
            }
          : {}),
      };
    },
  };
}

export const runRunnersInOrg: RunnerHandlerRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, (tx) => fn(sqlRunnerContext(tx, orgId, env)));
  } finally {
    await db.dispose();
  }
};

type Answer = { status: "ok"; body: Record<string, unknown>; audit?: RunnerAudit[] } | { status: "notFound" } | { status: "invalid"; fields: Record<string, string[]> };

/** segments: what follows /github-runners. */
export async function handleServerGithubRunners(env: Env, requestId: string, actor: ActorContext, orgId: string, uuid: string, segments: string[], request: Request, runner: RunnerHandlerRunner = runRunnersInOrg, audit: AuditSink = hyperdriveAuditSink(env)): Promise<Response> {
  const method = request.method;
  const [first, second, third] = segments;
  type Action = "page" | "submit" | "toggle" | "cancel" | "sysbox" | "sysbox-install" | "sysbox-activity";
  let action: Action | null = null;
  if (segments.length === 0) action = method === "GET" ? "page" : method === "PATCH" ? "submit" : null;
  else if (segments.length === 1 && first === "toggle") action = method === "POST" ? "toggle" : null;
  else if (segments.length === 1 && first === "sysbox") action = method === "POST" ? "sysbox" : null;
  else if (segments.length === 2 && first === "sysbox" && second === "install") action = method === "POST" ? "sysbox-install" : null;
  else if (segments.length === 3 && first === "sysbox" && second === "install" && /^sysbox-install-[A-Za-z0-9-]{1,120}$/.test(third ?? "")) action = method === "GET" ? "sysbox-activity" : null;
  else if (segments.length === 3 && first === "executions" && third === "cancel" && /^[A-Za-z0-9]{1,64}$/.test(second ?? "")) action = method === "POST" ? "cancel" : null;
  else return errorResponse("not_found", "Not found", 404, requestId);
  if (!action) return methodNotAllowed(requestId);

  const auth = await authorizeDeploy(env, requestId, actor, orgId, action !== "page" && action !== "sysbox-activity");
  if (!auth.ok) return auth.response;
  const body = action === "page" || action === "cancel" || action === "sysbox-activity" ? {} : await readJson(request);

  let answer: Answer;
  try {
    answer = await runner(env, orgId, async (ctx): Promise<Answer> => {
      const server = await ctx.server(uuid);
      if (!server) return { status: "notFound" };
      if (server.show.isLocalhost) return { status: "ok", body: { redirect: `/server/${server.show.uuid}` } };
      const deps = ctx.deps(server);
      const page = async (toasts: Toast[] = [], extra: Record<string, unknown> = {}) => ({ status: "ok" as const, body: { server: server.show, ...(await runnerPage(deps, server, auth.canWrite)), toasts, ...extra } });
      const current = formOf(await deps.store.config(server.id), await deps.store.apps());
      switch (action) {
        case "page":
          return page();
        case "submit":
        case "toggle": {
          const result = action === "submit" ? await submitRunnerForm(deps, server, body, current) : await toggleRunners(deps, server, body, current);
          if (result.errors.length > 0) return { status: "invalid", fields: Object.fromEntries(result.errors) };
          const shown = await runnerPage(deps, server, auth.canWrite);
          // A save that failed keeps what was typed, as the component keeps its properties.
          return { status: "ok", body: { server: server.show, ...shown, form: result.form, toasts: result.toasts }, audit: result.audit ?? [] };
        }
        case "cancel": {
          const toasts = await cancelRunner(deps, server, second!);
          return toasts === null ? { status: "notFound" } : page(toasts);
        }
        case "sysbox":
          return { status: "ok", body: { isInstalled: await checkSysbox(deps) } };
        case "sysbox-install": {
          const installed = await installSysbox(deps);
          return { status: "ok", body: { started: installed.started, toasts: installed.toasts, activityId: installed.activityId ?? null } };
        }
        case "sysbox-activity": {
          // DP-269: the activity monitor of the installation (Coolify's <livewire:activity-monitor>).
          if (!isSysboxInstallOf(server.show.uuid, third!)) return { status: "notFound" };
          const activity = await sysboxInstallActivity(env.SERVER_INSTALL_WORKFLOW, third!);
          return activity ? { status: "ok", body: { activity } } : { status: "notFound" };
        }
      }
    });
  } catch (e) {
    if (e instanceof RunnerFormError && e.message === GITHUB_RUNNER_MESSAGES.sshUnavailable) return errorResponse("unsupported", e.message, 501, requestId);
    if (e instanceof RunnerFormError) return errorResponse("validation_failed", e.message, 422, requestId);
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
  if (answer.status === "notFound") return errorResponse("not_found", "Not found", 404, requestId);
  if (answer.status === "invalid") return validationError(requestId, answer.fields);
  // DP-269: GithubRunners' auditLog() lines, once the transaction committed (best effort, as auditLog()).
  for (const line of answer.audit ?? []) await audit({ orgId, subjectId: actor.subjectId, subjectType: actor.subjectType, requestId }, line.event, line.context);
  return successResponse(answer.body, requestId);
}
