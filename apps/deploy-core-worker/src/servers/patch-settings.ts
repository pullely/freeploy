// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ServerManagerJob.php (patchCheckCron, the patch check of
// processServerTasks), app/Livewire/Server/Security/Patches.php (submit, toggleAutomaticSecurityUpdates,
// applyAutomaticSecurityUpdates, isValidPatchCheckFrequency, sendTestEmail) and
// app/Actions/Server/ConfigureAutomaticSecurityUpdates.php (Apache-2.0), modified.
//
// DP-251: the scheduled patch check and the Patching page's settings.
//   - patchCheckCron(): the server's check frequency (a preset or a cron expression), else weekly at a stable
//     per-server time on Sunday between 04:00 and 23:59; dispatchScheduledPatchChecks() starts a scheduled (not
//     manual) ServerPatchCheckJob — a "patch-check" instance of the server's Workflow — for each server whose cron is
//     due in its time zone, one instance per server and occurrence (shouldRunCronNow()'s dedup key).
//   - submit(): the frequency checked (isValidPatchCheckFrequency(): valid, at most once an hour), the time checked,
//     a changed time of switched-on updates applied on the server first, then both stored.
//   - toggleAutomaticSecurityUpdates(): ConfigureAutomaticSecurityUpdates over SSH (apt's unattended-upgrades or
//     dnf-automatic, security updates only, at the time), then the switch stored.
//   - sendTestEmail(): only in development (isDev()), which Freeploy never is: Coolify's error toast.
import { VALID_CRON_STRINGS } from "../helpers/cron-presets.js";
import { cronMatcher, dueCronOccurrence, validateCronExpressionStrict } from "../helpers/cron.js";
import { base64Encode } from "../deployments/php.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { asPlatformAdmin, listServersForPatchCheck } from "@saas/db/deploy";
import type { Env } from "../env.js";
import { CATCH_UP_WINDOW_MINUTES } from "../databases/backup-schedule.js";

export const PATCH_SETTINGS_MESSAGES = {
  invalidFrequency: "Invalid check frequency. Use a cron expression or a preset (daily, weekly, monthly) that runs at most once per hour.",
  invalidTime: "Invalid time. Use the 24-hour format HH:MM, for example 03:00.",
  saved: "Patch settings saved.",
  autoUpdatesOn: "Automatic security updates turned on.",
  autoUpdatesOff: "Automatic security updates turned off.",
  unsupported: 'Automatic security updates are supported only on Debian, Ubuntu, and RHEL-family servers. Run "Check for updates" first, so Freeploy knows the package manager.',
  /** sendTestEmail() outside development. */
  testEmailDevOnly: "Test email functionality is only available in development mode.",
} as const;

// ── ServerManagerJob ────────────────────────────────────────────────────────

/** ServerManagerJob::patchCheckCron() */
export function patchCheckCron(serverId: number, frequency: string | null | undefined): string {
  if (frequency !== null && frequency !== undefined && frequency.trim() !== "") return VALID_CRON_STRINGS[frequency] ?? frequency;
  const slot = serverId % (20 * 60);
  return `${slot % 60} ${4 + Math.floor(slot / 60)} * * 0`;
}

export interface PatchCheckCronServer {
  id: string;
  uuid: string;
  org_id: string;
  server_timezone: string | null;
  patch_check_frequency: string | null;
}

/** The Workflow's `create()`. */
type Workflow = { create(options: { id: string; params: unknown }): Promise<unknown> };

/** The instance of one scheduled check: one per server and occurrence (shouldRunCronNow()'s `server-patch-check-v2:{id}`). */
export const scheduledPatchCheckInstanceId = (serverUuid: string, occurrence: Date): string => `patch-check-scheduled-${serverUuid}-${Math.floor(occurrence.getTime() / 60_000).toString(36)}`;

export interface PatchCheckDispatchSummary {
  due: number;
  dispatched: number;
  failed: number;
}

/**
 * processServerTasks()'s ServerPatchCheckJob::dispatch($server): for each server whose cron is due (within the catch-up
 * window), a scheduled patch check. An instance that exists already was started by an earlier tick.
 */
export async function dispatchScheduledPatchChecks(servers: readonly PatchCheckCronServer[], workflow: Workflow, at: Date, windowMinutes: number): Promise<PatchCheckDispatchSummary> {
  const summary: PatchCheckDispatchSummary = { due: 0, dispatched: 0, failed: 0 };
  for (const server of servers) {
    const occurrence = dueCronOccurrence(patchCheckCron(Number(server.id), server.patch_check_frequency), at, server.server_timezone, windowMinutes);
    if (occurrence === null) continue;
    summary.due++;
    try {
      await workflow.create({ id: scheduledPatchCheckInstanceId(server.uuid, occurrence), params: { kind: "patch-check", orgId: server.org_id, serverId: server.id, manual: false } });
      summary.dispatched++;
    } catch {
      summary.failed++;
    }
  }
  return summary;
}

/** The scheduled() handler's patch checks: nothing without the executor and the server's Workflow. */
export async function runPatchCheckCron(env: Env, at: Date): Promise<PatchCheckDispatchSummary | null> {
  if (!env.SSH_SESSION || !env.SERVER_INSTALL_WORKFLOW || !env.PLATFORM_DB) return null;
  const workflow = env.SERVER_INSTALL_WORKFLOW;
  const db = createSqlExecutor(env.PLATFORM_DB);
  try {
    const servers = await asPlatformAdmin(db, (tx) => listServersForPatchCheck(tx));
    return await dispatchScheduledPatchChecks(servers, { create: (options) => workflow.create(options as never) }, at, CATCH_UP_WINDOW_MINUTES);
  } finally {
    await db.dispose();
  }
}

// ── the Patching page's settings ────────────────────────────────────────────

/**
 * Patches::isValidPatchCheckFrequency(): a valid cron expression or preset whose next runs are at least an hour apart.
 * The next runs are read in UTC (CronExpression's default), where an expression's runs are an hour or more apart exactly
 * when its minute field names one minute.
 */
export function isValidPatchCheckFrequency(frequency: string): boolean {
  if (!validateCronExpressionStrict(frequency)) return false;
  const expression = (VALID_CRON_STRINGS[frequency] ?? frequency).trim();
  const minuteField = expression.split(/\s+/)[0]!;
  const matches = cronMatcher(`${minuteField} * * * *`);
  if (!matches) return false;
  let minutes = 0;
  for (let minute = 0; minute < 60; minute++) if (matches({ minute, hour: 0, day: 1, month: 1, weekday: 4 })) minutes++;
  return minutes === 1;
}

/** ConfigureAutomaticSecurityUpdates::TIME_PATTERN */
export const AUTO_SECURITY_UPDATES_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
/** preg_match() of TIME_PATTERN: PCRE's `$` also matches before a final line break. */
export const isValidAutoSecurityUpdatesTime = (time: string): boolean => AUTO_SECURITY_UPDATES_TIME_PATTERN.test(time.endsWith("\n") ? time.slice(0, -1) : time);

export const APT_CONFIG_FILE = "/etc/apt/apt.conf.d/52coolify-unattended-upgrades";
export const APT_TIMER_DROP_IN_DIRECTORY = "/etc/systemd/system/apt-daily-upgrade.timer.d";
export const DNF_CONFIG_FILE = "/etc/dnf/automatic.conf";

/** ConfigureAutomaticSecurityUpdates::supportFor() */
export const autoSecurityUpdatesSupported = (packageManager: unknown): packageManager is "apt" | "dnf" => packageManager === "apt" || packageManager === "dnf";

/** ConfigureAutomaticSecurityUpdates::aptConfig() */
export const APT_UNATTENDED_CONFIG = [
  "// Managed by Coolify: install security updates only.",
  'APT::Periodic::Update-Package-Lists "1";',
  'APT::Periodic::Unattended-Upgrade "1";',
  "#clear Unattended-Upgrade::Allowed-Origins;",
  "#clear Unattended-Upgrade::Origins-Pattern;",
  "Unattended-Upgrade::Origins-Pattern {",
  '    "origin=Debian,codename=${distro_codename}-security,label=Debian-Security";',
  '    "origin=Debian,codename=${distro_codename},label=Debian-Security";',
  '    "origin=Ubuntu,archive=${distro_codename}-security";',
  '    "origin=UbuntuESMApps,archive=${distro_codename}-apps-security";',
  '    "origin=UbuntuESM,archive=${distro_codename}-infra-security";',
  "};",
  "",
].join("\n");

/** ConfigureAutomaticSecurityUpdates::timerDropIn() */
export const timerDropIn = (time: string): string => `[Timer]\nOnCalendar=\nOnCalendar=*-*-* ${time}\nRandomizedDelaySec=0\n`;

const DNF_TIMER_SELECTION = "t=dnf-automatic.timer; if [ -e /usr/lib/systemd/system/dnf5-automatic.timer ]; then t=dnf5-automatic.timer; fi; ";

/** ConfigureAutomaticSecurityUpdates::commands(); throws Coolify's error for another package manager. */
export function autoSecurityUpdatesCommands(packageManager: string, enabled: boolean, time: string): string[] {
  if (packageManager === "apt") {
    const dropIn = `${APT_TIMER_DROP_IN_DIRECTORY}/coolify.conf`;
    if (!enabled) return [`rm -f ${APT_CONFIG_FILE} ${dropIn}`, "systemctl daemon-reload"];
    return [
      "sh -c 'command -v unattended-upgrade >/dev/null 2>&1 || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y unattended-upgrades; }'",
      `mkdir -p ${APT_TIMER_DROP_IN_DIRECTORY}`,
      `echo '${base64Encode(APT_UNATTENDED_CONFIG)}' | base64 -d | tee ${APT_CONFIG_FILE} > /dev/null`,
      `echo '${base64Encode(timerDropIn(time))}' | base64 -d | tee ${dropIn} > /dev/null`,
      `chmod 644 ${APT_CONFIG_FILE} ${dropIn}`,
      "systemctl daemon-reload",
      "systemctl enable --now apt-daily.timer apt-daily-upgrade.timer",
    ];
  }
  if (packageManager === "dnf") {
    if (!enabled) {
      return [`sh -c 'set -e; ${DNF_TIMER_SELECTION}if [ -e /usr/lib/systemd/system/$t ]; then systemctl disable --now $t; fi; rm -f /etc/systemd/system/$t.d/coolify.conf; systemctl daemon-reload'`];
    }
    const f = DNF_CONFIG_FILE;
    return [
      "dnf install -y dnf-automatic",
      `sh -c 'set -e; f=${f}; touch $f; ` +
        'sed -i -E "/^[[:space:]]*(upgrade_type|apply_updates)[[:space:]]*=/d" $f; ' +
        'grep -q "^\\[commands\\]" $f || printf "\\n[commands]\\n" >> $f; ' +
        'sed -i -e "/^\\[commands\\]/a upgrade_type = security" -e "/^\\[commands\\]/a apply_updates = yes" $f; ' +
        "chmod 644 $f'",
      `sh -c 'set -e; ${DNF_TIMER_SELECTION}` +
        "mkdir -p /etc/systemd/system/$t.d; " +
        `echo ${base64Encode(timerDropIn(time))} | base64 -d > /etc/systemd/system/$t.d/coolify.conf; ` +
        "chmod 644 /etc/systemd/system/$t.d/coolify.conf; " +
        "systemctl daemon-reload; systemctl enable --now $t'",
    ];
  }
  throw new Error(`Automatic security updates are not supported for the package manager ${packageManager}.`);
}

/** ConfigureAutomaticSecurityUpdates::handle(): its two refusals, then the commands. */
export function configureAutomaticSecurityUpdates(packageManager: string, enabled: boolean, time: string): string[] {
  if (!isValidAutoSecurityUpdatesTime(time)) throw new Error("The time must be in HH:MM format (00:00 to 23:59).");
  if (!autoSecurityUpdatesSupported(packageManager)) throw new Error(`Automatic security updates are not supported for the package manager ${packageManager}.`);
  return autoSecurityUpdatesCommands(packageManager, enabled, time);
}

/** What the settings' actions read of the server. */
export interface PatchSettingsServer {
  transferredAway: boolean;
  frequency: string | null;
  autoSecurityUpdates: boolean;
  time: string;
  /** patch_check_result's package_manager */
  packageManager: unknown;
}

/** What the settings' actions reach: the commands over SSH (instant_remote_process) and the settings' writes. */
export interface PatchSettingsDeps {
  /** Null without the SSH executor (the 501). */
  run: ((commands: string[]) => Promise<void>) | null;
  saveSettings(frequency: string | null, time: string): Promise<void>;
  saveAutomaticSecurityUpdates(enabled: boolean, time: string): Promise<void>;
  /**
   * DP-340: auditPatchAction('auto_security_updates_updated', …) once ConfigureAutomaticSecurityUpdates::run() ran:
   * `result: success`, or `result: failed` with the exception's class (level error).
   */
  audited?: (context: { enabled: boolean; time: string; package_manager: unknown; result: "success" | "failed"; error?: string }, level: "info" | "error") => void;
}

/** A refusal as handleError() shows it (`unavailable`: the step needs the SSH executor). */
export class PatchSettingsError extends Error {
  constructor(
    message: string,
    readonly unavailable = false,
  ) {
    super(message);
  }
}

export const MANAGED_ELSEWHERE = "This server is managed by another Freeploy instance.";

/** applyAutomaticSecurityUpdates(): ensureManagedHere(), the saved package manager, ConfigureAutomaticSecurityUpdates::run(). */
async function applyAutomaticSecurityUpdates(deps: PatchSettingsDeps, server: PatchSettingsServer, enabled: boolean, time: string): Promise<void> {
  if (server.transferredAway) throw new PatchSettingsError(MANAGED_ELSEWHERE);
  if (!autoSecurityUpdatesSupported(server.packageManager)) throw new PatchSettingsError(PATCH_SETTINGS_MESSAGES.unsupported);
  const commands = configureAutomaticSecurityUpdates(server.packageManager, enabled, time);
  if (!deps.run) throw new PatchSettingsError("Configuring automatic security updates on the server needs the SSH executor, which is not available yet.", true);
  const context = { enabled, time, package_manager: server.packageManager };
  try {
    await deps.run(commands);
  } catch (e) {
    // instant_remote_process()'s RuntimeException (class_basename($e)).
    deps.audited?.({ ...context, result: "failed", error: "RuntimeException" }, "error");
    throw e;
  }
  deps.audited?.({ ...context, result: "success" }, "info");
}

/** Patches::submit(): answers the success toast; throws the error toast. */
export async function submitPatchSettings(deps: PatchSettingsDeps, server: PatchSettingsServer, input: { frequency: unknown; time: unknown }): Promise<string> {
  const frequency = String(input.frequency ?? "").trim();
  if (frequency !== "" && !isValidPatchCheckFrequency(frequency)) throw new PatchSettingsError(PATCH_SETTINGS_MESSAGES.invalidFrequency);
  const time = String(input.time ?? "").trim();
  if (!isValidAutoSecurityUpdatesTime(time)) throw new PatchSettingsError(PATCH_SETTINGS_MESSAGES.invalidTime);
  if (server.autoSecurityUpdates && time !== server.time) await applyAutomaticSecurityUpdates(deps, server, true, time);
  const stored = frequency === "" ? null : frequency;
  if (stored !== server.frequency || time !== server.time) await deps.saveSettings(stored, time);
  return PATCH_SETTINGS_MESSAGES.saved;
}

/** Patches::toggleAutomaticSecurityUpdates(): answers the success toast; throws the error toast. */
export async function toggleAutomaticSecurityUpdates(deps: PatchSettingsDeps, server: PatchSettingsServer, input: { time: unknown }): Promise<{ message: string; enabled: boolean }> {
  const enabled = !server.autoSecurityUpdates;
  const time = String(input.time ?? "").trim();
  if (!isValidAutoSecurityUpdatesTime(time)) throw new PatchSettingsError(PATCH_SETTINGS_MESSAGES.invalidTime);
  await applyAutomaticSecurityUpdates(deps, server, enabled, time);
  await deps.saveAutomaticSecurityUpdates(enabled, time);
  return { message: enabled ? PATCH_SETTINGS_MESSAGES.autoUpdatesOn : PATCH_SETTINGS_MESSAGES.autoUpdatesOff, enabled };
}
