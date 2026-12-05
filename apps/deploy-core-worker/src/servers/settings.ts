// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Server/{Advanced,DockerCleanup,LogDrains,Swarm,Sentinel}.php,
// app/Livewire/Server/Sentinel/Show.php, app/Models/ServerSetting.php (generateSentinelToken,
// restoreDefaultSentinelConfiguration, DEFAULT_*) and app/Models/Server.php (sentinelStatus,
// waitBeforeDoingSshCheck, firstSentinelReportTimeoutSeconds, isLogDrainEnabled) (Apache-2.0), modified.
//
// The server settings pages that only read and write deploy.server_settings.
// Saving works as in Coolify; what Coolify then does on the server: a cleanup
// runs in the server's Workflow (DP-146), and stopping the log drain (also what
// enabling the CloudWatch drain does) over the SSH executor (DP-151). DP-178:
// restarting Sentinel is a "sentinel" instance of the server's Workflow, queued
// by the caller after the save (Saved.restart). DP-179: starting a Fluent Bit
// drain runs StartLogDrain over the SSH executor. Without the executor the save
// is kept and the answer says so, except a log drain's enabled flags, which roll
// back as Coolify's do on failure.
import type { DeployServerRow, DeployServerSettingsRow, ServerSettingsPageChanges, ServerSwapSettings } from "@saas/db/deploy";
import type { ServerRemoteOf } from "./remote.js";
import { isFunctional, isSentinelEnabled, ServerError, serverShow, type ServerShow } from "./service.js";
import { generateSentinelToken as sealSentinelToken, sentinelPushUrl } from "./sentinel.js";
import {
  CANVAS_USAGE_MINUTES,
  CANVAS_USAGE_TYPES,
  canvasUsage,
  chartSeries,
  metricsCommand,
  MetricsError,
  RESOURCE_METRIC_TYPES,
  resourceSeries,
  SERVER_METRIC_TYPES,
  type CanvasUsage,
  type MetricSeries,
  type MetricType,
} from "./sentinel-metrics.js";
import { startLogDrainPlan, STOP_LOG_DRAIN_COMMAND } from "./log-drain.js";
import { LOG_DRAIN_TIMEOUT_SECONDS } from "./log-drain-job.js";
import { fleetCommand, fleetServerRead, type FleetRange, type FleetServerRead } from "./fleet-metrics.js";
import {
  SETTINGS_MESSAGES,
  SENTINEL_TOKEN_RE,
  translateCronExpression,
  validateCronExpression,
  type AdvancedInput,
  type DockerCleanupInput,
  type LogDrainsInput,
  type MetricsSettingsInput,
  type SentinelInput,
  type SwarmInput,
} from "./settings-validation.js";

/** Encrypts and decrypts one column's values with the org's data key ("server_settings.<column>"). */
export interface FieldCipher {
  encrypt(column: string, plaintext: string): Promise<string>;
  decrypt(column: string, stored: string): Promise<string>;
}

export interface ServerSettingsStore {
  findServer(uuid: string): Promise<DeployServerRow | null>;
  settings(serverId: string | number): Promise<DeployServerSettingsRow | null>;
  update(serverId: string | number, changes: ServerSettingsPageChanges): Promise<boolean>;
  usesSwarm(): Promise<boolean>;
  /** DP-179: logDrainNetworkConnectCommands() — the destination networks of the server's services that connect to them. */
  logDrainServiceNetworks?(serverId: string | number): Promise<string[]>;
  /** DP-146: DockerCleanupExecutions — the server's latest cleanups, newest first. */
  cleanupExecutions?(serverId: string | number): Promise<Array<{ uuid: string; status: string; message: string | null; cleanup_log: unknown; created_at: string | Date | null; finished_at: string | Date | null }>>;
  /** DP-330: the org's servers whose metrics are on, by name (the global Metrics page). */
  metricsServers?(): Promise<Array<{ uuid: string; name: string }>>;
  /** DP-333: the server's swap settings (deploy.server_swap_settings; the defaults without a row) and their save. */
  swapSettings?(serverId: string | number): Promise<ServerSwapSettings>;
  saveSwapSettings?(serverId: string | number, settings: ServerSwapSettings): Promise<void>;
}

export interface ServerSettingsContext {
  store: ServerSettingsStore;
  cipher: FieldCipher;
  /** The servers' commands over the SSH executor (DP-151: stopping the log drain); absent or null without it. */
  remote?: ServerRemoteOf | null;
  /**
   * DP-178: Sentinel — the key its tokens are sealed with, the console URL the push endpoint is derived from, and
   * whether a restart can be queued (SSH_SESSION and the server's Workflow are bound).
   */
  sentinel?: { secret: string | undefined; consoleUrl: string | undefined; canRestart: boolean };
}

/** The encrypted columns: Coolify's `encrypted` casts, and the log drain keys (Freeploy's). */
export const ENCRYPTED_SETTINGS = ["sentinel_token", "logdrain_custom_config", "logdrain_newrelic_license_key", "logdrain_axiom_api_key"] as const;

/** Copy shown to the user: Coolify's, word for word, then Freeploy's for what needs SSH. */
export const SETTINGS_SERVICE_MESSAGES = {
  serverUpdated: "Server updated.",
  settingsSaved: "Settings saved.",
  swarmUpdated: "Swarm settings updated.",
  sentinelUpdated: "Sentinel settings updated.",
  tokenRegenerated: "Token regenerated.",
  defaultsRestored: "Default Sentinel configuration restored.",
  /** Freeploy's: the SSH executor is not deployed yet. */
  cleanupUnavailable: "Running Docker cleanup needs the SSH executor, which is not available yet.",
  /** DockerCleanup::manualCleanup() */
  cleanupStarted: "Manual cleanup job started. Depending on the amount of data, this might take a while.",
  /** LogDrains::instantSave() / toggleLogDrain() */
  logDrainStarted: "Log drain service started.",
  logDrainStopped: "Log drain service stopped.",
  /** Freeploy's: without the SSH executor, and for a Fluent Bit drain (New Relic, Axiom, custom), which is not ported yet. */
  logDrainStartUnavailable: "Starting the log drain needs the SSH executor, which is not available yet.",
  logDrainFluentBitUnavailable: "Starting a New Relic, Axiom or custom log drain (Fluent Bit) on the server is not available yet.",
  logDrainStopUnavailable: "Stopping the log drain needs the SSH executor, which is not available yet.",
  sentinelRestartUnavailable: "Restarting Sentinel needs the SSH executor, which is not available yet.",
  /** Sentinel::submit(), instantSave(), regenerateSentinelToken(), restoreDefaultConfiguration(), restartSentinel() (DP-178). */
  sentinelUpdatedRestarting: "Sentinel settings updated. Restarting Sentinel.",
  restartingSentinel: "Restarting Sentinel.",
  tokenRegeneratedRestarting: "Token regenerated. Restarting Sentinel.",
  defaultsRestoredRestarting: "Default Sentinel configuration restored. Restarting Sentinel.",
  /** Charts::saveMetricsSettings() and toggleMetrics() (DP-178). */
  metricsSaved: "Metrics settings updated. Restarting Sentinel.",
  metricsEnabled: "Metrics enabled. Starting Sentinel.",
  metricsDisabled: "Metrics disabled. Restarting Sentinel.",
  /** Freeploy's: no SSH executor to ask Sentinel with; Sentinel did not answer (fetchOverSsh()'s null). */
  metricsUnavailable: "Reading the metrics from Sentinel needs the SSH executor, which is not available yet.",
  metricsNoAnswer: "Sentinel did not answer. It may still be starting; try again in a minute.",
} as const;

/** ServerSetting::DEFAULT_* */
export const SENTINEL_DEFAULTS = { refreshRateSeconds: 10, historyDays: 7, pushIntervalSeconds: 60 } as const;
export const DEFAULT_AXIOM_DOMAIN = "us-east-1.aws.edge.axiom.co";

/** A saved section: the page's data, and the server action Coolify would run next, when there is one. */
export interface Saved<T> {
  settings: T;
  message: string | null;
  /** Why the action that follows the save in Coolify did not run. */
  unavailable: string | null;
  /** The action failed as Coolify's would: answered as an error (501), the save rolled back as Coolify rolls it back. */
  failed?: boolean;
  /** DP-178: Sentinel to restart once the transaction is done (StartSentinel::dispatch($server, true)). */
  restart?: { serverId: string; serverUuid: string };
  /** DP-179: the action ran and failed (StartLogDrain's exception): Coolify's error toast (422). */
  error?: string;
}

interface Loaded {
  server: DeployServerRow;
  settings: DeployServerSettingsRow;
}

async function load(ctx: ServerSettingsContext, uuid: string): Promise<Loaded | null> {
  const server = await ctx.store.findServer(uuid);
  if (!server) return null;
  const settings = await ctx.store.settings(server.id);
  return settings ? { server, settings } : null;
}

/** A stored ciphertext as plaintext; null when empty or it does not decrypt. */
async function reveal(ctx: ServerSettingsContext, column: string, stored: string | null): Promise<string | null> {
  if (stored === null || stored === "") return null;
  try {
    return await ctx.cipher.decrypt(`server_settings.${column}`, stored);
  } catch {
    return null;
  }
}

async function seal(ctx: ServerSettingsContext, column: string, value: string | null): Promise<string | null> {
  return value === null || value === "" ? null : ctx.cipher.encrypt(`server_settings.${column}`, value);
}

const num = (v: number | string) => Number(v);

// ---------------------------------------------------------------- Advanced

export type AdvancedSettings = AdvancedInput;

function advanced(s: DeployServerSettingsRow): AdvancedSettings {
  return {
    concurrentBuilds: num(s.concurrent_builds),
    dynamicTimeout: num(s.dynamic_timeout),
    deploymentQueueLimit: num(s.deployment_queue_limit),
    backupCompressionCpuPercentage: num(s.backup_compression_cpu_percentage),
    serverDiskUsageNotificationThreshold: num(s.server_disk_usage_notification_threshold),
    serverDiskUsageCheckFrequency: s.server_disk_usage_check_frequency,
    serverDiskUsageNotificationIntervalHours: num(s.server_disk_usage_notification_interval_hours),
  };
}

export async function showAdvanced(ctx: ServerSettingsContext, uuid: string): Promise<{ server: ServerShow; settings: AdvancedSettings } | null> {
  const l = await load(ctx, uuid);
  return l ? { server: serverShow(l.server), settings: advanced(l.settings) } : null;
}

/** Advanced::submit() (the cron check first) and instantSave() (without it). */
export async function saveAdvanced(ctx: ServerSettingsContext, uuid: string, input: AdvancedInput, instant: boolean): Promise<Saved<AdvancedSettings> | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  if (!instant && !validateCronExpression(input.serverDiskUsageCheckFrequency)) throw new ServerError(SETTINGS_MESSAGES.invalidDiskUsageCron);
  await ctx.store.update(l.server.id, {
    concurrent_builds: input.concurrentBuilds,
    dynamic_timeout: input.dynamicTimeout,
    deployment_queue_limit: input.deploymentQueueLimit,
    backup_compression_cpu_percentage: input.backupCompressionCpuPercentage,
    server_disk_usage_notification_threshold: input.serverDiskUsageNotificationThreshold,
    server_disk_usage_check_frequency: input.serverDiskUsageCheckFrequency,
    server_disk_usage_notification_interval_hours: input.serverDiskUsageNotificationIntervalHours,
  });
  const after = (await ctx.store.settings(l.server.id))!;
  return { settings: advanced(after), message: SETTINGS_SERVICE_MESSAGES.serverUpdated, unavailable: null };
}

// ---------------------------------------------------------------- Docker Cleanup

export interface DockerCleanupSettings {
  dockerCleanupFrequency: string;
  dockerCleanupThreshold: number;
  forceDockerCleanup: boolean;
  deleteUnusedVolumes: boolean;
  deleteUnusedNetworks: boolean;
  disableApplicationImageRetention: boolean;
  /** isCleanupStale / lastExecutionTime: no cleanup has run, so there is no execution yet. */
  isCleanupStale: boolean;
  lastExecutionTime: string | null;
}

function dockerCleanup(s: DeployServerSettingsRow): DockerCleanupSettings {
  return {
    // The docker_cleanup_frequency accessor translates a preset.
    dockerCleanupFrequency: translateCronExpression(s.docker_cleanup_frequency),
    dockerCleanupThreshold: num(s.docker_cleanup_threshold),
    forceDockerCleanup: Boolean(s.force_docker_cleanup),
    deleteUnusedVolumes: Boolean(s.delete_unused_volumes),
    deleteUnusedNetworks: Boolean(s.delete_unused_networks),
    disableApplicationImageRetention: Boolean(s.disable_application_image_retention),
    isCleanupStale: false,
    lastExecutionTime: null,
  };
}

/** A cleanup as the executions list shows it (DP-146). */
export interface DockerCleanupExecutionItem {
  uuid: string;
  status: string;
  message: string | null;
  cleanupLog: Array<{ command: string; output: string }>;
  createdAt: string | null;
  finishedAt: string | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : `${v.replace(" ", "T")}${/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? "" : "Z"}`);

export async function showDockerCleanup(ctx: ServerSettingsContext, uuid: string): Promise<{ server: ServerShow; settings: DockerCleanupSettings; executions: DockerCleanupExecutionItem[] } | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  const rows = (await ctx.store.cleanupExecutions?.(l.server.id)) ?? [];
  const executions = rows.map((x) => ({
    uuid: x.uuid,
    status: x.status,
    message: x.message,
    cleanupLog: Array.isArray(x.cleanup_log) ? (x.cleanup_log as Array<{ command: string; output: string }>) : typeof x.cleanup_log === "string" ? (JSON.parse(x.cleanup_log) as Array<{ command: string; output: string }>) : [],
    createdAt: iso(x.created_at),
    finishedAt: iso(x.finished_at),
  }));
  // lastExecutionTime(): the latest execution's created_at ("ago" is computed in the browser).
  return { server: serverShow(l.server), settings: { ...dockerCleanup(l.settings), lastExecutionTime: executions[0]?.createdAt ?? null }, executions };
}

/** DockerCleanup::submit() (the cron check first) and instantSave() (without it). */
export async function saveDockerCleanup(ctx: ServerSettingsContext, uuid: string, input: DockerCleanupInput, instant: boolean): Promise<Saved<DockerCleanupSettings> | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  if (!instant && !validateCronExpression(input.dockerCleanupFrequency)) throw new ServerError(SETTINGS_MESSAGES.invalidDockerCleanupCron);
  await ctx.store.update(l.server.id, {
    force_docker_cleanup: input.forceDockerCleanup,
    // The docker_cleanup_frequency mutator translates a preset.
    docker_cleanup_frequency: translateCronExpression(input.dockerCleanupFrequency),
    docker_cleanup_threshold: input.dockerCleanupThreshold,
    delete_unused_volumes: input.deleteUnusedVolumes,
    delete_unused_networks: input.deleteUnusedNetworks,
    disable_application_image_retention: input.disableApplicationImageRetention,
  });
  const after = (await ctx.store.settings(l.server.id))!;
  return { settings: dockerCleanup(after), message: SETTINGS_SERVICE_MESSAGES.serverUpdated, unavailable: null };
}

/**
 * DockerCleanup::manualCleanup(): DockerCleanupJob::dispatch($server, true, volumes, networks) — DP-146: `canQueue` where
 * the SSH executor and the server's Workflow are bound; the caller starts it after the transaction. Else 501.
 */
export async function runDockerCleanup(
  ctx: ServerSettingsContext,
  uuid: string,
  canQueue = false,
): Promise<{ message: string; queue: { serverId: string; serverUuid: string; deleteUnusedVolumes: boolean; deleteUnusedNetworks: boolean } } | false> {
  const server = await ctx.store.findServer(uuid);
  if (!server) return false;
  if (!canQueue) throw new ServerError(SETTINGS_SERVICE_MESSAGES.cleanupUnavailable, null, 501);
  const settings = await ctx.store.settings(server.id);
  return {
    message: SETTINGS_SERVICE_MESSAGES.cleanupStarted,
    queue: { serverId: String(server.id), serverUuid: server.uuid, deleteUnusedVolumes: settings?.delete_unused_volumes === true, deleteUnusedNetworks: settings?.delete_unused_networks === true },
  };
}

// ---------------------------------------------------------------- Log Drains

export interface LogDrainSettings extends LogDrainsInput {
  /** Server::isLogDrainEnabled() */
  isLogDrainEnabled: boolean;
}

const isLogDrainEnabled = (s: Pick<DeployServerSettingsRow, "is_logdrain_newrelic_enabled" | "is_logdrain_axiom_enabled" | "is_logdrain_custom_enabled" | "is_logdrain_cloudwatch_enabled">) =>
  Boolean(s.is_logdrain_newrelic_enabled || s.is_logdrain_axiom_enabled || s.is_logdrain_custom_enabled || s.is_logdrain_cloudwatch_enabled);

/**
 * LogDrains::syncData(false): the license key, API key and Fluent Bit
 * configuration only for who may update the server (auth()->user()->can('update')).
 */
async function logDrains(ctx: ServerSettingsContext, s: DeployServerSettingsRow, canUpdate: boolean): Promise<LogDrainSettings> {
  const secret = async (column: "logdrain_newrelic_license_key" | "logdrain_axiom_api_key" | "logdrain_custom_config") => (canUpdate ? reveal(ctx, column, s[column]) : null);
  return {
    isLogDrainNewRelicEnabled: Boolean(s.is_logdrain_newrelic_enabled),
    logDrainNewRelicLicenseKey: await secret("logdrain_newrelic_license_key"),
    logDrainNewRelicBaseUri: s.logdrain_newrelic_base_uri,
    isLogDrainAxiomEnabled: Boolean(s.is_logdrain_axiom_enabled),
    logDrainAxiomDatasetName: s.logdrain_axiom_dataset_name,
    logDrainAxiomDomain: s.logdrain_axiom_domain || DEFAULT_AXIOM_DOMAIN,
    logDrainAxiomApiKey: await secret("logdrain_axiom_api_key"),
    isLogDrainCustomEnabled: Boolean(s.is_logdrain_custom_enabled),
    logDrainCustomConfig: await secret("logdrain_custom_config"),
    logDrainCustomConfigParser: canUpdate ? s.logdrain_custom_config_parser : null,
    isLogDrainCloudwatchEnabled: Boolean(s.is_logdrain_cloudwatch_enabled),
    logDrainCloudwatchRegion: s.logdrain_cloudwatch_region,
    logDrainCloudwatchGroup: s.logdrain_cloudwatch_group,
    logDrainCloudwatchStreamPrefix: s.logdrain_cloudwatch_stream_prefix,
    isLogDrainEnabled: isLogDrainEnabled(s),
  };
}

/** The stored enabled flags, for the flags a save leaves out. */
export async function logDrainFlags(ctx: ServerSettingsContext, uuid: string): Promise<Record<"isLogDrainNewRelicEnabled" | "isLogDrainAxiomEnabled" | "isLogDrainCustomEnabled" | "isLogDrainCloudwatchEnabled", boolean> | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  const s = l.settings;
  return {
    isLogDrainNewRelicEnabled: Boolean(s.is_logdrain_newrelic_enabled),
    isLogDrainAxiomEnabled: Boolean(s.is_logdrain_axiom_enabled),
    isLogDrainCustomEnabled: Boolean(s.is_logdrain_custom_enabled),
    isLogDrainCloudwatchEnabled: Boolean(s.is_logdrain_cloudwatch_enabled),
  };
}

export async function showLogDrains(ctx: ServerSettingsContext, uuid: string, canUpdate: boolean): Promise<{ server: ServerShow; settings: LogDrainSettings } | null> {
  const l = await load(ctx, uuid);
  return l ? { server: serverShow(l.server), settings: await logDrains(ctx, l.settings, canUpdate) } : null;
}

/**
 * LogDrains::submit() ('Settings saved.') and instantSave() (the Status
 * listboxes): every drain's fields saved, after customValidation(). instantSave
 * then starts or stops the log drain on the server, which needs SSH: as
 * toggleLogDrain() does when that action fails, the enabled flags stay as they
 * were stored (the other fields are kept) and the answer is the failure, so a
 * drain never reads Enabled while nothing runs.
 */
export async function saveLogDrains(ctx: ServerSettingsContext, uuid: string, input: LogDrainsInput, instant: boolean): Promise<Saved<LogDrainSettings> | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  const flags = instant
    ? {}
    : {
        is_logdrain_newrelic_enabled: input.isLogDrainNewRelicEnabled,
        is_logdrain_axiom_enabled: input.isLogDrainAxiomEnabled,
        is_logdrain_custom_enabled: input.isLogDrainCustomEnabled,
        is_logdrain_cloudwatch_enabled: input.isLogDrainCloudwatchEnabled,
      };
  await ctx.store.update(l.server.id, {
    ...flags,
    logdrain_newrelic_license_key: await seal(ctx, "logdrain_newrelic_license_key", input.logDrainNewRelicLicenseKey),
    logdrain_newrelic_base_uri: input.logDrainNewRelicBaseUri,
    logdrain_axiom_dataset_name: input.logDrainAxiomDatasetName,
    logdrain_axiom_api_key: await seal(ctx, "logdrain_axiom_api_key", input.logDrainAxiomApiKey),
    logdrain_axiom_domain: input.logDrainAxiomDomain,
    logdrain_custom_config: await seal(ctx, "logdrain_custom_config", input.logDrainCustomConfig),
    logdrain_custom_config_parser: input.logDrainCustomConfigParser,
    logdrain_cloudwatch_region: input.logDrainCloudwatchRegion,
    logdrain_cloudwatch_group: input.logDrainCloudwatchGroup,
    logdrain_cloudwatch_stream_prefix: input.logDrainCloudwatchStreamPrefix,
  });
  const after = (await ctx.store.settings(l.server.id))!;
  const settings = await logDrains(ctx, after, true);
  if (!instant) return { settings, message: SETTINGS_SERVICE_MESSAGES.settingsSaved, unavailable: null };
  const enabling = input.isLogDrainNewRelicEnabled || input.isLogDrainAxiomEnabled || input.isLogDrainCustomEnabled || input.isLogDrainCloudwatchEnabled;
  // DP-151: StartLogDrain's type is the first enabled of New Relic, Axiom, custom, CloudWatch. With none, StopLogDrain;
  // with CloudWatch, StartLogDrain only stops the Fluent Bit container (Docker's awslogs driver ships the logs). Both are
  // `docker rm -f coolify-log-drain` (throwError false) over the SSH executor; the flags are saved first, as syncData(true).
  // DP-179: a Fluent Bit drain (New Relic, Axiom, custom) is StartLogDrain's batch (log-drain.ts), over the same executor.
  const fluentBit = input.isLogDrainNewRelicEnabled || input.isLogDrainAxiomEnabled || input.isLogDrainCustomEnabled;
  const remote = ctx.remote ? await ctx.remote(l.server.id) : null;
  if (remote) {
    const flags = {
      is_logdrain_newrelic_enabled: Boolean(input.isLogDrainNewRelicEnabled),
      is_logdrain_axiom_enabled: Boolean(input.isLogDrainAxiomEnabled),
      is_logdrain_custom_enabled: Boolean(input.isLogDrainCustomEnabled),
      is_logdrain_cloudwatch_enabled: Boolean(input.isLogDrainCloudwatchEnabled),
    };
    await ctx.store.update(l.server.id, fluentBit ? flags : { ...flags, is_logdrain_newrelic_enabled: false, is_logdrain_axiom_enabled: false, is_logdrain_custom_enabled: false });
    if (!fluentBit) await remote.run([STOP_LOG_DRAIN_COMMAND], false);
    else {
      try {
        const plan = startLogDrainPlan({
          ...flags,
          serverName: l.server.name,
          logdrain_newrelic_license_key: settings.logDrainNewRelicLicenseKey,
          logdrain_newrelic_base_uri: settings.logDrainNewRelicBaseUri,
          logdrain_axiom_dataset_name: settings.logDrainAxiomDatasetName,
          logdrain_axiom_api_key: settings.logDrainAxiomApiKey,
          // The stored domain (StartLogDrain trims it and falls back to the default).
          logdrain_axiom_domain: after.logdrain_axiom_domain,
          logdrain_custom_config: settings.logDrainCustomConfig,
          logdrain_custom_config_parser: settings.logDrainCustomConfigParser,
          serviceNetworks: (await ctx.store.logDrainServiceNetworks?.(l.server.id)) ?? [],
        });
        if (plan.kind === "start") await remote.run(plan.commands, true, LOG_DRAIN_TIMEOUT_SECONDS);
      } catch (e) {
        // toggleLogDrain(): the flags as they were stored, the other fields kept; Coolify's error toast.
        await ctx.store.update(l.server.id, {
          is_logdrain_newrelic_enabled: Boolean(l.settings.is_logdrain_newrelic_enabled),
          is_logdrain_axiom_enabled: Boolean(l.settings.is_logdrain_axiom_enabled),
          is_logdrain_custom_enabled: Boolean(l.settings.is_logdrain_custom_enabled),
          is_logdrain_cloudwatch_enabled: Boolean(l.settings.is_logdrain_cloudwatch_enabled),
        });
        const restored = await logDrains(ctx, (await ctx.store.settings(l.server.id))!, true);
        return { settings: restored, message: null, unavailable: null, failed: true, error: e instanceof Error ? e.message : String(e) };
      }
    }
    const saved = await logDrains(ctx, (await ctx.store.settings(l.server.id))!, true);
    return { settings: saved, message: enabling ? SETTINGS_SERVICE_MESSAGES.logDrainStarted : SETTINGS_SERVICE_MESSAGES.logDrainStopped, unavailable: null };
  }
  const why = enabling ? SETTINGS_SERVICE_MESSAGES.logDrainStartUnavailable : SETTINGS_SERVICE_MESSAGES.logDrainStopUnavailable;
  return { settings, message: null, unavailable: why, failed: true };
}

/** StopLogDrain's command (log-drain.ts). */
export { STOP_LOG_DRAIN_COMMAND };

// ---------------------------------------------------------------- Swarm

export interface SwarmSettings {
  isSwarmManager: boolean;
  isSwarmWorker: boolean;
  /** Team::usesSwarm() */
  canUseSwarm: boolean;
}

export async function showSwarm(ctx: ServerSettingsContext, uuid: string): Promise<{ server: ServerShow; settings: SwarmSettings } | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  return { server: serverShow(l.server), settings: { isSwarmManager: Boolean(l.settings.is_swarm_manager), isSwarmWorker: Boolean(l.settings.is_swarm_worker), canUseSwarm: await ctx.store.usesSwarm() } };
}

/** Swarm::instantSave(): only an org that already uses Swarm may change the roles. */
export async function saveSwarm(ctx: ServerSettingsContext, uuid: string, input: SwarmInput): Promise<Saved<SwarmSettings> | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  if (!(await ctx.store.usesSwarm())) throw new ServerError(SETTINGS_MESSAGES.swarmDeprecated);
  await ctx.store.update(l.server.id, { is_swarm_manager: input.isSwarmManager, is_swarm_worker: input.isSwarmWorker });
  const after = (await ctx.store.settings(l.server.id))!;
  return {
    settings: { isSwarmManager: Boolean(after.is_swarm_manager), isSwarmWorker: Boolean(after.is_swarm_worker), canUseSwarm: await ctx.store.usesSwarm() },
    message: SETTINGS_SERVICE_MESSAGES.swarmUpdated,
    unavailable: null,
  };
}

// ---------------------------------------------------------------- Sentinel

export type SentinelStatus = "restarting" | "waiting" | "in_sync" | "out_of_sync";

export interface SentinelSettings {
  isMetricsEnabled: boolean;
  sentinelToken: string;
  sentinelCustomUrl: string | null;
  isSentinelDebugEnabled: boolean;
  sentinelUpdatedAt: string | null;
  sentinelStatus: SentinelStatus;
}

/** A TIMESTAMP WITHOUT TIME ZONE (UTC wall clock) in epoch milliseconds. */
function epoch(v: string | Date | null): number | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.getTime();
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : `${v.replace(" ", "T")}Z`);
  return Number.isNaN(t) ? null : t;
}

/** Server::sentinelStatus(). */
export function sentinelStatus(s: Pick<DeployServerSettingsRow, "sentinel_waiting_since" | "sentinel_updated_at" | "sentinel_push_interval_seconds">, now = Date.now()): SentinelStatus {
  const push = num(s.sentinel_push_interval_seconds);
  const waiting = epoch(s.sentinel_waiting_since);
  if (waiting !== null) return waiting > now - Math.max(30, push + 30) * 1000 ? "waiting" : "out_of_sync";
  const updated = epoch(s.sentinel_updated_at);
  return updated !== null && updated > now - Math.max(120, push * 3) * 1000 ? "in_sync" : "out_of_sync";
}

/**
 * ServerSetting::generateSentinelToken(): DP-178 — the server's uuid sealed with the instance's key (sentinel.ts), so
 * the push endpoint finds the server. Without the key (a worker without DEPLOY_ENCRYPTION_KEY) 32 random bytes,
 * base64: a token no push is accepted with.
 */
export async function generateSentinelToken(ctx: Pick<ServerSettingsContext, "sentinel">, serverUuid: string): Promise<string> {
  if (ctx.sentinel?.secret) return sealSentinelToken(ctx.sentinel.secret, serverUuid);
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
}

/**
 * ServerSetting::ensureValidSentinelToken(): the stored token, or a new one
 * saved when it is missing, does not decrypt or is not a valid token.
 */
async function ensureSentinelToken(ctx: ServerSettingsContext, l: Loaded): Promise<string> {
  const token = await reveal(ctx, "sentinel_token", l.settings.sentinel_token);
  if (token !== null && SENTINEL_TOKEN_RE.test(token)) return token;
  const fresh = await generateSentinelToken(ctx, l.server.uuid);
  await ctx.store.update(l.server.id, { sentinel_token: await seal(ctx, "sentinel_token", fresh) });
  return fresh;
}

/** DP-178: the restart the caller queues after the transaction (StartSentinel::dispatch($server, true)). */
function restartOf(ctx: ServerSettingsContext, l: Loaded): Pick<Saved<unknown>, "restart" | "unavailable"> {
  return ctx.sentinel?.canRestart ? { restart: { serverId: String(l.server.id), serverUuid: l.server.uuid }, unavailable: null } : { unavailable: SETTINGS_SERVICE_MESSAGES.sentinelRestartUnavailable };
}

async function sentinel(ctx: ServerSettingsContext, l: Loaded): Promise<SentinelSettings> {
  const s = l.settings;
  const updated = epoch(s.sentinel_updated_at);
  return {
    isMetricsEnabled: Boolean(s.is_metrics_enabled),
    sentinelToken: await ensureSentinelToken(ctx, l),
    sentinelCustomUrl: s.sentinel_custom_url,
    isSentinelDebugEnabled: Boolean(s.is_sentinel_debug_enabled),
    sentinelUpdatedAt: updated === null ? null : new Date(updated).toISOString(),
    sentinelStatus: sentinelStatus(s),
  };
}

export interface SentinelPage {
  server: ServerShow;
  settings: SentinelSettings | null;
  /** Server::isSentinelEnabled(): the Connection section. */
  isSentinelEnabled: boolean;
}

/** Sentinel/Show and Sentinel::mount(): the Sentinel form only for a functional server. */
export async function showSentinel(ctx: ServerSettingsContext, uuid: string): Promise<SentinelPage | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  return { server: serverShow(l.server), settings: isFunctional(l.server) ? await sentinel(ctx, l) : null, isSentinelEnabled: isSentinelEnabled(l.server) };
}

async function reload(ctx: ServerSettingsContext, l: Loaded): Promise<SentinelSettings> {
  return sentinel(ctx, { server: l.server, settings: (await ctx.store.settings(l.server.id))! });
}

/**
 * Sentinel::submit() ('Sentinel settings updated. Restarting Sentinel.') and
 * instantSave() ('Restarting Sentinel.' when a setting changed). Saving
 * restarts Sentinel in Coolify (ServerSetting::booted()); that needs SSH.
 */
export async function saveSentinel(ctx: ServerSettingsContext, uuid: string, input: SentinelInput, instant: boolean): Promise<Saved<SentinelSettings> | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  const before = await sentinel(ctx, l);
  const metrics = input.isMetricsEnabled ?? before.isMetricsEnabled;
  const debug = input.isSentinelDebugEnabled ?? before.isSentinelDebugEnabled;
  const changed = metrics !== before.isMetricsEnabled || debug !== before.isSentinelDebugEnabled || input.sentinelToken !== before.sentinelToken || input.sentinelCustomUrl !== before.sentinelCustomUrl;
  await ctx.store.update(l.server.id, {
    is_metrics_enabled: metrics,
    sentinel_token: await seal(ctx, "sentinel_token", input.sentinelToken),
    sentinel_custom_url: input.sentinelCustomUrl,
    is_sentinel_debug_enabled: debug,
  });
  const settings = await reload(ctx, l);
  // The updated hook: StartSentinel again when a Sentinel setting changed and Sentinel is on (DP-178: the caller queues it).
  const canRestart = Boolean(ctx.sentinel?.canRestart);
  const restart = changed && l.server.is_sentinel_enabled === true && canRestart ? restartOf(ctx, l) : null;
  if (instant) {
    if (restart) return { settings, message: SETTINGS_SERVICE_MESSAGES.restartingSentinel, ...restart };
    return { settings, message: null, unavailable: changed && !canRestart ? SETTINGS_SERVICE_MESSAGES.sentinelRestartUnavailable : null };
  }
  if (restart) return { settings, message: SETTINGS_SERVICE_MESSAGES.sentinelUpdatedRestarting, ...restart };
  return { settings, message: SETTINGS_SERVICE_MESSAGES.sentinelUpdated, unavailable: canRestart ? null : SETTINGS_SERVICE_MESSAGES.sentinelRestartUnavailable };
}

/** Sentinel::regenerateSentinelToken(): a new token saved; the updated hook restarts Sentinel while it is on. */
export async function regenerateSentinelToken(ctx: ServerSettingsContext, uuid: string): Promise<Saved<SentinelSettings> | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  await ctx.store.update(l.server.id, { sentinel_token: await seal(ctx, "sentinel_token", await generateSentinelToken(ctx, l.server.uuid)) });
  const restart = l.server.is_sentinel_enabled === true ? restartOf(ctx, l) : { unavailable: SETTINGS_SERVICE_MESSAGES.sentinelRestartUnavailable };
  return { settings: await reload(ctx, l), message: "restart" in restart ? SETTINGS_SERVICE_MESSAGES.tokenRegeneratedRestarting : SETTINGS_SERVICE_MESSAGES.tokenRegenerated, ...restart };
}

/**
 * Sentinel::restoreDefaultConfiguration() → restoreDefaultSentinelConfiguration():
 * the collection defaults and debug off; the token and the metrics setting
 * stay; the URL generated again (generateSentinelUrl(): DP-178, the API's
 * origin of this environment, sentinel.ts). Then restartSentinel().
 */
export async function restoreSentinelDefaults(ctx: ServerSettingsContext, uuid: string): Promise<Saved<SentinelSettings> | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  await ctx.store.update(l.server.id, {
    sentinel_custom_url: sentinelPushUrl(null, ctx.sentinel?.consoleUrl),
    sentinel_metrics_refresh_rate_seconds: SENTINEL_DEFAULTS.refreshRateSeconds,
    sentinel_metrics_history_days: SENTINEL_DEFAULTS.historyDays,
    sentinel_push_interval_seconds: SENTINEL_DEFAULTS.pushIntervalSeconds,
    is_sentinel_debug_enabled: false,
  });
  const restart = restartOf(ctx, l);
  return { settings: await reload(ctx, l), message: "restart" in restart ? SETTINGS_SERVICE_MESSAGES.defaultsRestoredRestarting : SETTINGS_SERVICE_MESSAGES.defaultsRestored, ...restart };
}

// ---------------------------------------------------------------- Metrics (DP-178: Server/Charts)

/** Charts's interval choices are minutes; Coolify's view offers 5 minutes to 30 days. */
export const METRICS_MAX_INTERVAL_MINUTES = 30 * 24 * 60;

export interface MetricsPage {
  server: ServerShow;
  isMetricsEnabled: boolean;
  /** DP-212: Server::isSentinelEnabled() — the view's "Metrics are disabled" (with Enable) or "Metrics unavailable". */
  isSentinelEnabled: boolean;
  settings: { sentinelMetricsRefreshRateSeconds: number; sentinelMetricsHistoryDays: number; sentinelPushIntervalSeconds: number };
  interval: number;
  /** loadData()'s refreshChartData: null without metrics, or when Sentinel could not be asked. */
  series: MetricSeries | null;
  /** handleError()'s toast: Sentinel's error, or why it could not be asked. */
  error: string | null;
}

/**
 * Charts::mount() and loadData(): the settings, and — with metrics on — Sentinel's history over `interval` minutes,
 * read over SSH (prefetchMetrics for the five types, one batch). The token stays in the batch.
 */
export async function showMetrics(ctx: ServerSettingsContext, uuid: string, interval: number, now = new Date()): Promise<MetricsPage | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  const s = l.settings;
  const page: MetricsPage = {
    server: serverShow(l.server),
    isMetricsEnabled: Boolean(s.is_metrics_enabled),
    isSentinelEnabled: isSentinelEnabled(l.server),
    settings: { sentinelMetricsRefreshRateSeconds: num(s.sentinel_metrics_refresh_rate_seconds), sentinelMetricsHistoryDays: num(s.sentinel_metrics_history_days), sentinelPushIntervalSeconds: num(s.sentinel_push_interval_seconds) },
    interval,
    series: null,
    error: null,
  };
  if (!page.isMetricsEnabled) return page;
  const output = await askSentinel(ctx, l, SERVER_METRIC_TYPES, interval, now);
  if (output === undefined) return { ...page, error: SETTINGS_SERVICE_MESSAGES.metricsUnavailable };
  try {
    const series = chartSeries(output, interval);
    return series ? { ...page, series } : { ...page, error: SETTINGS_SERVICE_MESSAGES.metricsNoAnswer };
  } catch (e) {
    return { ...page, error: e instanceof MetricsError ? e.message : SETTINGS_SERVICE_MESSAGES.metricsNoAnswer };
  }
}

/**
 * HasMetrics::prefetchMetrics(): one batch to Sentinel over SSH (SentinelMetricsClient::fetchOverSsh(): timeout 8, a
 * failure is no answer, null); undefined without the SSH executor. A container's history with `containerUuid`. The
 * token is decrypted here and travels only in the batch.
 */
async function askSentinel(ctx: ServerSettingsContext, l: Loaded, types: readonly MetricType[], interval: number, now: Date, containerUuid: string | null = null): Promise<string | null | undefined> {
  const remote = ctx.remote ? await ctx.remote(l.server.id) : null;
  if (!remote) return undefined;
  const token = await ensureSentinelToken(ctx, l);
  try {
    return await remote.run([metricsCommand(types, token, now, interval, containerUuid)], true, 8);
  } catch {
    return null;
  }
}

/**
 * DP-323: SentinelTrafficClient::startRemoteFetch() — one command built with the server's Sentinel token
 * (ensureValidSentinelToken()), run over SSH with `timeout`. Null: the server is not the org's; undefined: no SSH
 * executor. What fails on the server is thrown, as Coolify's awaitRemote() throws it.
 */
export async function runWithSentinelToken(ctx: ServerSettingsContext, serverUuid: string, command: (token: string) => string, timeout: number): Promise<string | null | undefined> {
  const l = await load(ctx, serverUuid);
  if (!l) return null;
  const remote = ctx.remote ? await ctx.remote(l.server.id) : null;
  if (!remote) return undefined;
  const token = await ensureSentinelToken(ctx, l);
  return (await remote.run([command(token)], true, timeout)) ?? "";
}

/** DP-212: what Project/Shared/Metrics shows for a resource on `serverUuid`. */
export interface ResourceMetrics {
  serverUuid: string;
  /** $resource->destination->server->isMetricsEnabled() */
  isMetricsEnabled: boolean;
  interval: number;
  /** loadData()'s refreshChartData: the container's CPU (%) and memory (MB); null when not read or not answered. */
  series: { cpu: Array<[number, number]>; memory: Array<[number, number]> } | null;
  error: string | null;
}

/**
 * DP-212: Project/Shared/Metrics::loadData() — the container `containerUuid`'s CPU and memory over `interval` minutes,
 * read from the Sentinel of its server when metrics are on and `read` (the view's x-init: a running container that is
 * not a Compose application). Null: the server is not the org's.
 */
export async function showResourceMetrics(ctx: ServerSettingsContext, serverUuid: string, containerUuid: string, interval: number, read: boolean, now = new Date()): Promise<ResourceMetrics | null> {
  const l = await load(ctx, serverUuid);
  if (!l) return null;
  const page: ResourceMetrics = { serverUuid, isMetricsEnabled: Boolean(l.settings.is_metrics_enabled), interval, series: null, error: null };
  if (!page.isMetricsEnabled || !read) return page;
  const output = await askSentinel(ctx, l, RESOURCE_METRIC_TYPES, interval, now, containerUuid);
  if (output === undefined) return { ...page, error: SETTINGS_SERVICE_MESSAGES.metricsUnavailable };
  try {
    const series = resourceSeries(output, interval);
    return series ? { ...page, series } : { ...page, error: SETTINGS_SERVICE_MESSAGES.metricsNoAnswer };
  } catch (e) {
    return { ...page, error: e instanceof MetricsError ? e.message : SETTINGS_SERVICE_MESSAGES.metricsNoAnswer };
  }
}

/**
 * DP-212: ServerCanvas::usage() for a server with metrics on — the latest CPU, memory and disk of the last minute, each
 * null when Sentinel did not give it. Undefined without the SSH executor; null when the server is not the org's.
 */
export async function serverUsage(ctx: ServerSettingsContext, serverUuid: string, now = new Date()): Promise<CanvasUsage | null | undefined> {
  const l = await load(ctx, serverUuid);
  if (!l) return null;
  const output = await askSentinel(ctx, l, CANVAS_USAGE_TYPES, CANVAS_USAGE_MINUTES, now);
  return output === undefined ? undefined : canvasUsage(output);
}

/** Charts::saveMetricsSettings(): saved; the updated hook restarts Sentinel while it is on. */
export async function saveMetricsSettings(ctx: ServerSettingsContext, uuid: string, input: MetricsSettingsInput): Promise<Saved<MetricsPage["settings"]> | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  const s = l.settings;
  const changed =
    num(s.sentinel_metrics_refresh_rate_seconds) !== input.sentinelMetricsRefreshRateSeconds ||
    num(s.sentinel_metrics_history_days) !== input.sentinelMetricsHistoryDays ||
    num(s.sentinel_push_interval_seconds) !== input.sentinelPushIntervalSeconds;
  if (changed && l.server.is_sentinel_enabled === true && !ctx.sentinel?.canRestart) throw new ServerError(SETTINGS_SERVICE_MESSAGES.sentinelRestartUnavailable, null, 501);
  await ctx.store.update(l.server.id, {
    sentinel_metrics_refresh_rate_seconds: input.sentinelMetricsRefreshRateSeconds,
    sentinel_metrics_history_days: input.sentinelMetricsHistoryDays,
    sentinel_push_interval_seconds: input.sentinelPushIntervalSeconds,
  });
  const restart = changed && l.server.is_sentinel_enabled === true ? restartOf(ctx, l) : { unavailable: null };
  return { settings: input, message: SETTINGS_SERVICE_MESSAGES.metricsSaved, ...restart };
}

/**
 * Charts::toggleMetrics(): is_metrics_enabled flipped (saved quietly), then Sentinel started (StartSentinel::run($server,
 * true)) or restarted — the server's Workflow; refused before anything is saved without it.
 */
export async function toggleMetrics(ctx: ServerSettingsContext, uuid: string): Promise<Saved<{ isMetricsEnabled: boolean }> | null> {
  const l = await load(ctx, uuid);
  if (!l) return null;
  if (!ctx.sentinel?.canRestart) throw new ServerError(SETTINGS_SERVICE_MESSAGES.sentinelRestartUnavailable, null, 501);
  const enabled = !l.settings.is_metrics_enabled;
  await ctx.store.update(l.server.id, { is_metrics_enabled: enabled });
  return { settings: { isMetricsEnabled: enabled }, message: enabled ? SETTINGS_SERVICE_MESSAGES.metricsEnabled : SETTINGS_SERVICE_MESSAGES.metricsDisabled, ...restartOf(ctx, l) };
}

/** Sentinel::restartSentinel() (the Restart / Sync button): StartSentinel::dispatch($server, true) — 501 without the Workflow. */
export async function restartSentinel(ctx: ServerSettingsContext, uuid: string): Promise<{ message: string; restart: { serverId: string; serverUuid: string } } | false> {
  const server = await ctx.store.findServer(uuid);
  if (!server) return false;
  if (!ctx.sentinel?.canRestart) throw new ServerError(SETTINGS_SERVICE_MESSAGES.sentinelRestartUnavailable, null, 501);
  return { message: SETTINGS_SERVICE_MESSAGES.restartingSentinel, restart: { serverId: String(server.id), serverUuid: server.uuid } };
}

// ---------------------------------------------------------------- DP-330: the global Metrics page (Fleet\Metrics)

/** SentinelMetricsClient::REMOTE_TIMEOUT */
export const FLEET_REMOTE_TIMEOUT_SECONDS = 20;

/**
 * Fleet\Metrics::loadData() for one server of the org: null when it is not the org's or its metrics are off
 * (Server::isMetricsEnabled()). A functional server's Sentinel is asked over SSH in one batch (prefetchConcurrently());
 * Coolify does not connect to a server that is not functional, and a failed batch is no answer.
 */
export async function readFleetServer(ctx: ServerSettingsContext, uuid: string, range: FleetRange, now = new Date()): Promise<FleetServerRead | null> {
  const batch = await readSentinelBatch(ctx, uuid, range, now);
  return batch && fleetServerRead(batch.server, batch.output, range);
}

/**
 * SentinelMetricsClient's batch for one server of the org: the answers of its summary, running containers and five
 * histories (fleetUrls()), separated by 0x1E; null when the server is not the org's or its metrics are off. `output`
 * is null when the server is not functional, cannot be asked, or the batch failed.
 */
export async function readSentinelBatch(
  ctx: ServerSettingsContext,
  uuid: string,
  range: FleetRange,
  now = new Date(),
): Promise<{ server: { uuid: string; name: string; functional: boolean }; output: string | null } | null> {
  const l = await load(ctx, uuid);
  if (!l || !l.settings.is_metrics_enabled) return null;
  const functional = isFunctional(l.server);
  let output: string | null = null;
  if (functional) {
    const remote = ctx.remote ? await ctx.remote(l.server.id) : null;
    if (remote) {
      try {
        output = await remote.run([fleetCommand(await ensureSentinelToken(ctx, l), range, now)], true, FLEET_REMOTE_TIMEOUT_SECONDS);
      } catch {
        output = null;
      }
    }
  }
  return { server: { uuid: l.server.uuid, name: l.server.name, functional }, output };
}
