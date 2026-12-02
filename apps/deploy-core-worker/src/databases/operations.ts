// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Project/Database/Heading.php (start, restart, stop) and
// app/Jobs/ServerStorageSaveJob.php (Apache-2.0), modified.
//
// The heading's Start, Restart and Stop, as what a route answers: the engine of start-engine.ts with the server
// and the rows of one database, and Freeploy's side of what Coolify queues beside a start.
//
// Coolify answers the click at once and runs the start in a queued job whose log the page follows. Here the
// start runs before the answer, and the answer carries its log: there is no queue and no activity table yet.
// What Coolify queues beside it is done in place where it can be:
//   - ServerStorageSaveJob (the file of a new certificate): written at once, before the start checks which
//     files are missing — so a regenerated certificate replaces the file an earlier one left on the server.
//   - StartDatabaseProxy (a public database): run after the start.
//   - RegenerateSslCertJob (every certificate of the server, after its CA was made): DP-168 queues it
//     (ssl/regenerate-job.ts) where the access can; otherwise it is named in the answer's `deferred`.
// The broadcasts and the notification have no receiver yet.
import type { DeploymentExecutor } from "../deployments/engine.js";
import type { GenerateSslCertificateOptions, GeneratedSslCertificate } from "../ssl/ssl-helper.js";
import { escapeshellarg } from "../deployments/php.js";
import { instantRemote, saveContentFileOnServer } from "./content-files.js";
import {
  DATABASE_OPERATION_MESSAGES,
  initialStartState,
  regenerateDatabaseCertificate,
  runDatabaseProxyStart,
  runDatabaseProxyStop,
  runDatabaseRestart,
  runDatabaseRestartCheck,
  runDatabaseStart,
  runDatabaseStop,
  runStartStep,
  type DatabaseEffect,
  type DatabaseEngineDeps,
  type DatabaseOperationContext,
  type DatabaseOperationStore,
  type DatabaseStartState,
} from "./start-engine.js";
import { databaseWorkdir } from "./start-plan.js";
import { RESERVATION_MESSAGES, START_OPERATION_SECONDS, type OperationReservations } from "./operation-reservation.js";

/** One database's rows and server, as an operation on it needs them. */
export interface DatabaseServerAccess {
  /** The database as it is now. */
  context(): Promise<DatabaseOperationContext>;
  store: DatabaseOperationStore;
  /** The SSH executor of the database's server; null when there is none (no binding, no server, no key). */
  executor: DeploymentExecutor | null;
  /** Replaceable in tests. */
  now?: () => Date;
  sleep?: (seconds: number) => Promise<void>;
  generateCertificate?: (options: GenerateSslCertificateOptions) => Promise<GeneratedSslCertificate>;
  /**
   * DP-168: dispatch(new RegenerateSslCertJob(server_id: …, force_regeneration: true)) for the database's server, after
   * its CA certificate was created; true when it is (or will be) queued. Absent where the server's Workflow is not bound.
   */
  queueRegenerateServerCertificates?: () => Promise<boolean>;
  /** DP-196: DatabaseOperationReservation for a start or restart run here; absent where the caller holds it (a Workflow run). */
  reservations?: OperationReservations;
}

export const OPERATION_MESSAGES = {
  /** Heading::restart() */
  restarting: "Restarting database.",
  /** HasDatabaseStatusInfo::regenerateSslCertificate() */
  certificateRegenerated: "SSL certificates regenerated. Restart database to apply changes.",
  /** Freeploy's */
  noExecutor: "The database's server cannot be reached: it has no private key.",
  regenerateServerCertificates: "Regenerating the other certificates of the server after its CA certificate was created",
} as const;

const noExecutor: DeploymentExecutor = {
  run: () => Promise.reject(new Error(OPERATION_MESSAGES.noExecutor)),
};

/** What ran beside an operation, and what was left. */
interface Beside {
  proxyQueued: boolean;
  deferred: string[];
  /** Why a certificate file could not be written. */
  fileErrors: string[];
}

const beside0 = (): Beside => ({ proxyQueued: false, deferred: [], fileErrors: [] });

function depsOf(access: DatabaseServerAccess, uuid: string, beside: Beside): DatabaseEngineDeps {
  const executor = access.executor ?? noExecutor;
  const effect = async (effect: DatabaseEffect): Promise<void> => {
    if (effect.type !== "job") return;
    if (effect.job === "StartDatabaseProxy") beside.proxyQueued = true;
    else if (effect.job === "RegenerateSslCertJob") {
      const queued = await access.queueRegenerateServerCertificates?.().catch(() => false);
      if (!queued) beside.deferred.push(OPERATION_MESSAGES.regenerateServerCertificates);
    }
    else if (effect.job === "ServerStorageSaveJob" && access.executor !== null) {
      // ServerStorageSaveJob: $fileVolume->saveStorageOnServer(). A failed job fails nothing else.
      try {
        await saveContentFileOnServer(executor, effect.file, databaseWorkdir(uuid));
      } catch (e) {
        // The start writes the file when it is missing.
        beside.fileErrors.push(e instanceof Error ? e.message : String(e));
      }
    }
  };
  return {
    executor,
    store: access.store,
    now: access.now ?? (() => new Date()),
    sleep: access.sleep ?? ((seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000))),
    effect,
    ...(access.generateCertificate ? { generateCertificate: access.generateCertificate } : {}),
  };
}

export interface DatabaseActionAnswer {
  action: "start" | "restart" | "stop";
  /** Why Coolify refused before anything ran (its error toast); null when it ran. */
  refused: string | null;
  /** Coolify's words for what happened, where it has any. */
  message: string | null;
  /** A start's log and how it ended. */
  activity: { status: string; exitCode: number | null; error: string | null; log: Array<{ type: string; output: string }> } | null;
  /** The database's status afterwards. */
  status: string;
  /** The TCP proxy of a public database, when the start asked for it. */
  proxy: { started: boolean; disabled: string | null; error: string | null } | null;
  /** What Coolify queues beside this and nothing does yet. */
  deferred: string[];
}

const activityOf = (state: DatabaseStartState): DatabaseActionAnswer["activity"] =>
  state.activity === null ? null : { status: state.activity.status, exitCode: state.activity.exitCode, error: state.activity.error, log: state.activity.log.map((entry) => ({ type: entry.type, output: entry.output })) };

/** Heading::start(), restart() and stop(), run to their end. `dockerCleanup` is the stop's checkbox. */
export async function performDatabaseAction(access: DatabaseServerAccess, action: "start" | "restart" | "stop", dockerCleanup = true): Promise<DatabaseActionAnswer> {
  const ctx = await access.context();
  const beside = beside0();
  const deps = depsOf(access, ctx.database.uuid, beside);
  const answer: DatabaseActionAnswer = { action, refused: null, message: null, activity: null, status: ctx.database.status, proxy: null, deferred: beside.deferred };
  // A server Coolify would use, which the executor cannot reach: nothing runs and nothing is stored.
  if (access.executor === null && ctx.server.functional) return { ...answer, refused: OPERATION_MESSAGES.noExecutor };

  if (action === "stop") {
    // StopDatabase answers with a sentence; anything but its success is why the database was not stopped.
    const result = await runDatabaseStop(deps, ctx, dockerCleanup);
    if (result === DATABASE_OPERATION_MESSAGES.stopped) answer.message = result;
    else answer.refused = result;
  } else {
    // StartDatabase::handle() / RestartDatabase::handle(): the reservation first; another operation refuses the action.
    const token = access.reservations ? await access.reservations.acquire(ctx.database.uuid, START_OPERATION_SECONDS) : undefined;
    if (token === null) return { ...answer, refused: RESERVATION_MESSAGES.inProgress };
    try {
      await startOrRestart(access, deps, ctx, action, answer, beside);
    } finally {
      if (token) await access.reservations!.release(ctx.database.uuid, token).catch(() => undefined);
    }
  }
  answer.status = (await access.context()).database.status;
  return answer;
}

async function startOrRestart(access: DatabaseServerAccess, deps: DatabaseEngineDeps, ctx: DatabaseOperationContext, action: "start" | "restart", answer: DatabaseActionAnswer, beside: Beside): Promise<void> {
  const state = action === "start" ? await runDatabaseStart(deps, ctx, access.context) : await runDatabaseRestart(deps, ctx, access.context);
  answer.refused = state.refused;
  answer.activity = activityOf(state);
  if (action === "restart" && state.refused === null) answer.message = OPERATION_MESSAGES.restarting;
  if (beside.proxyQueued) {
    // StartDatabaseProxy::dispatch($database)
    try {
      const proxy = await runDatabaseProxyStart(deps, await access.context());
      answer.proxy = { started: proxy.disabled === null, disabled: proxy.disabled, error: null };
    } catch (e) {
      answer.proxy = { started: false, disabled: null, error: e instanceof Error ? e.message : String(e) };
    }
  }
}

/** General::instantSave()'s StartDatabaseProxy::run(): the proxy of the database as it is stored now. */
export async function startDatabaseProxy(access: DatabaseServerAccess): Promise<{ disabled: string | null }> {
  const ctx = await access.context();
  return runDatabaseProxyStart(depsOf(access, ctx.database.uuid, beside0()), ctx);
}

/** General::instantSave()'s StopDatabaseProxy::run() */
export async function stopDatabaseProxy(access: DatabaseServerAccess): Promise<void> {
  const ctx = await access.context();
  await runDatabaseProxyStop(depsOf(access, ctx.database.uuid, beside0()), ctx);
}

/**
 * regenerateSslCertificate(): the rows of a new certificate, and — with a server to reach — its files. Answers
 * what was done, and whether the files were written.
 */
export async function regenerateCertificate(access: DatabaseServerAccess): Promise<{ outcome: "regenerated" | "no-certificate" | "no-ca"; filesWritten: boolean; deferred: string[] }> {
  const ctx = await access.context();
  const beside = beside0();
  const outcome = await regenerateDatabaseCertificate(depsOf(access, ctx.database.uuid, beside), ctx);
  return { outcome, filesWritten: access.executor !== null && beside.fileErrors.length === 0, deferred: beside.deferred };
}

// ── DP-140: the queued Start, Restart, Stop and delete ─────────────────────────────────────────────────

/**
 * Where a queued start or restart stands between two steps of its Workflow: a plain object the Workflow keeps
 * between steps. Each step reads the database again (`access` is new for each).
 */
export interface QueuedDatabaseStart {
  action: "start" | "restart";
  /** RestartDatabase's own checks have run (a start has none). */
  restartChecked: boolean;
  state: DatabaseStartState;
  /** The start asked for StartDatabaseProxy. */
  proxyQueued: boolean;
  proxy: DatabaseActionAnswer["proxy"];
  deferred: string[];
  fileErrors: string[];
  /** Nothing is left to run. */
  done: boolean;
}

export const queuedDatabaseStart = (action: "start" | "restart"): QueuedDatabaseStart => ({
  action,
  restartChecked: action === "start",
  state: initialStartState(),
  proxyQueued: false,
  proxy: null,
  deferred: [],
  fileErrors: [],
  done: false,
});

/**
 * One step of StartDatabase::dispatch() or RestartDatabase::dispatch() as a Workflow runs it: RestartDatabase's
 * checks, then each step of the start (check, start, status or failed), then the StartDatabaseProxy it queued.
 */
export async function runQueuedDatabaseStartStep(access: DatabaseServerAccess, progress: QueuedDatabaseStart): Promise<QueuedDatabaseStart> {
  const next: QueuedDatabaseStart = { ...progress, deferred: [...progress.deferred], fileErrors: [...progress.fileErrors] };
  if (next.done) return next;
  const ctx = await access.context();
  const beside: Beside = { proxyQueued: next.proxyQueued, deferred: next.deferred, fileErrors: next.fileErrors };
  const deps = depsOf(access, ctx.database.uuid, beside);
  // A server Coolify would use, which the executor cannot reach: nothing runs.
  if (access.executor === null && ctx.server.functional) return { ...next, state: { ...next.state, step: null, refused: OPERATION_MESSAGES.noExecutor }, done: true };
  if (!next.restartChecked) {
    const refused = await runDatabaseRestartCheck(deps, ctx);
    if (refused !== null) return { ...next, state: { ...initialStartState(), step: null, refused }, done: true };
    return { ...next, restartChecked: true };
  }
  if (next.state.step !== null) {
    const state = await runStartStep(deps, ctx, next.state);
    return { ...next, state, proxyQueued: beside.proxyQueued };
  }
  if (next.proxyQueued && next.proxy === null && next.state.refused === null) {
    // StartDatabaseProxy::dispatch($database)
    try {
      const proxy = await runDatabaseProxyStart(deps, ctx);
      return { ...next, proxy: { started: proxy.disabled === null, disabled: proxy.disabled, error: null } };
    } catch (e) {
      return { ...next, proxy: { started: false, disabled: null, error: e instanceof Error ? e.message : String(e) } };
    }
  }
  return { ...next, done: true };
}

/** DeleteResourceJob's options for a database. */
export interface DatabaseDeleteOptions {
  deleteVolumes: boolean;
  deleteConfigurations: boolean;
  dockerCleanup: boolean;
}

/**
 * DeleteResourceJob::handle() for a database, its server's part: StopDatabase::run($database, dockerCleanup,
 * keepAnonymousDataVolume: false), then deleteConfigurations() and deleteVolumes() (each without throwError).
 * Answers what went wrong, if anything: the rows are deleted whatever happened (deleteLocalResource()).
 */
export async function deleteDatabaseOnServer(access: DatabaseServerAccess, options: DatabaseDeleteOptions): Promise<{ error: string | null }> {
  const ctx = await access.context();
  if (!ctx.server.functional) return { error: DATABASE_OPERATION_MESSAGES.serverNotFunctional };
  if (access.executor === null) return { error: OPERATION_MESSAGES.noExecutor };
  const deps = depsOf(access, ctx.database.uuid, beside0());
  try {
    const stopped = await runDatabaseStop(deps, ctx, options.dockerCleanup, false);
    const workdir = databaseWorkdir(ctx.database.uuid);
    // deleteConfigurations(): only a directory that ends with the database's uuid.
    if (options.deleteConfigurations && workdir.endsWith(ctx.database.uuid)) await instantRemote(access.executor, [`rm -rf ${workdir}`], false);
    if (options.deleteVolumes) for (const storage of ctx.persistentStorages) await instantRemote(access.executor, [`docker volume rm -f ${escapeshellarg(storage.name)}`], false);
    return { error: stopped === DATABASE_OPERATION_MESSAGES.stopped ? null : stopped };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}
