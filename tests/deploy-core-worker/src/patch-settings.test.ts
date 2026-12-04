// DP-251: the scheduled patch check and the Patching page's settings, held to Coolify's own PHP
// (fixtures/patch-settings/goldens.json, emitted by its emit.php): ServerManagerJob::patchCheckCron(), when
// shouldRunCronNow() fires, Patches::isValidPatchCheckFrequency(), the time pattern, ConfigureAutomaticSecurityUpdates'
// commands and refusals; then the page's submit and toggle, and the cron's dispatch.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dueCronOccurrence } from "@deploy-core-worker/helpers/cron";
import {
  autoSecurityUpdatesCommands,
  autoSecurityUpdatesSupported,
  configureAutomaticSecurityUpdates,
  dispatchScheduledPatchChecks,
  isValidAutoSecurityUpdatesTime,
  isValidPatchCheckFrequency,
  patchCheckCron,
  PATCH_SETTINGS_MESSAGES,
  submitPatchSettings,
  toggleAutomaticSecurityUpdates,
  type PatchSettingsDeps,
  type PatchSettingsServer,
} from "@deploy-core-worker/servers/patch-settings";
import { productName } from "./product-name.js";

interface Goldens {
  now: string;
  cron: Array<{ id: number; frequency: string | null; cron: string }>;
  due: Array<{ cron: string; at: string; timezone: string; due: boolean }>;
  frequencies: Array<{ frequency: string; valid: boolean | string }>;
  times: Array<{ time: string; valid: boolean }>;
  commands: Array<{ packageManager: string; enabled: boolean; time: string; commands: string[] }>;
  supportFor: Array<{ packageManager: string | null; supported: boolean }>;
  handle: Array<{ packageManager: string; time: string; thrown: string | null }>;
}
const g = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "patch-settings", "goldens.json"), "utf8")) as Goldens;
const utc = (s: string) => new Date(`${s.replace(" ", "T")}Z`);

describe("the scheduled patch check (DP-251)", () => {
  it.each(g.cron.map((c) => [`${c.id} ${JSON.stringify(c.frequency)}`, c] as const))("patchCheckCron() of server %s", (_n, c) => {
    expect(patchCheckCron(c.id, c.frequency)).toBe(c.cron);
  });

  it.each(g.due.map((d) => [`${d.cron} at ${d.at} ${d.timezone}`, d] as const))("%s: due as shouldRunCronNow() says", (_n, d) => {
    expect(dueCronOccurrence(d.cron, utc(d.at), d.timezone, 0) !== null).toBe(d.due);
  });

  it("starts one scheduled check per server and occurrence, in the server's time zone", async () => {
    const created: Array<{ id: string; params: unknown }> = [];
    const workflow = {
      create: async (o: { id: string; params: unknown }) => {
        if (created.some((c) => c.id === o.id)) throw new Error("exists");
        created.push(o);
      },
    };
    // Server 1: Sunday 04:01 UTC; server 2 with a daily check at 00:00 in Berlin (23:00 UTC); server 3 not due.
    const servers = [
      { id: "1", uuid: "s1", org_id: "o1", server_timezone: null, patch_check_frequency: null },
      { id: "2", uuid: "s2", org_id: "o2", server_timezone: "Europe/Berlin", patch_check_frequency: "daily" },
      { id: "3", uuid: "s3", org_id: "o1", server_timezone: "UTC", patch_check_frequency: "0 3 * * 1" },
    ];
    const first = await dispatchScheduledPatchChecks(servers, workflow, utc("2026-11-22 04:01:00"), 0);
    expect(first).toEqual({ due: 1, dispatched: 1, failed: 0 });
    expect(created[0]!.params).toEqual({ kind: "patch-check", orgId: "o1", serverId: "1", manual: false });
    // A later tick within the catch-up window finds the same occurrence: not started twice.
    expect(await dispatchScheduledPatchChecks(servers, workflow, utc("2026-11-22 04:03:00"), 5)).toEqual({ due: 1, dispatched: 0, failed: 1 });
    expect(await dispatchScheduledPatchChecks(servers, workflow, utc("2026-11-22 23:00:00"), 0)).toEqual({ due: 1, dispatched: 1, failed: 0 });
    expect(created.map((c) => (c.params as { serverId: string }).serverId)).toEqual(["1", "2"]);
  });
});

describe("the Patching page's settings (DP-251)", () => {
  it.each(g.frequencies.map((f) => [JSON.stringify(f.frequency), f] as const))("isValidPatchCheckFrequency(%s)", (_n, f) => {
    expect(isValidPatchCheckFrequency(f.frequency)).toBe(f.valid === true);
  });

  it.each(g.times.map((t) => [JSON.stringify(t.time), t] as const))("the time pattern of %s", (_n, t) => {
    expect(isValidAutoSecurityUpdatesTime(t.time)).toBe(t.valid);
  });

  it.each(g.commands.map((c) => [`${c.packageManager} ${c.enabled ? "on" : "off"} ${c.time}`, c] as const))("ConfigureAutomaticSecurityUpdates::commands(): %s", (_n, c) => {
    expect(autoSecurityUpdatesCommands(c.packageManager, c.enabled, c.time)).toEqual(c.commands);
  });

  it("supports apt and dnf, and refuses as handle() does", () => {
    for (const s of g.supportFor) expect(autoSecurityUpdatesSupported(s.packageManager)).toBe(s.supported);
    for (const h of g.handle) expect(() => configureAutomaticSecurityUpdates(h.packageManager, true, h.time)).toThrow(h.thrown!.replace(/^\w+: /, ""));
  });

  const server = (over: Partial<PatchSettingsServer> = {}): PatchSettingsServer => ({ transferredAway: false, frequency: null, autoSecurityUpdates: false, time: "03:00", packageManager: "apt", ...over });
  function deps(run = true) {
    const ran: string[][] = [];
    const saved: unknown[] = [];
    const d: PatchSettingsDeps = {
      run: run ? async (commands) => void ran.push(commands) : null,
      saveSettings: async (frequency, time) => void saved.push({ frequency, time }),
      saveAutomaticSecurityUpdates: async (enabled, time) => void saved.push({ enabled, time }),
    };
    return { d, ran, saved };
  }

  it("submit(): checks the frequency and the time, applies a changed time of switched-on updates, then stores", async () => {
    const a = deps();
    await expect(submitPatchSettings(a.d, server(), { frequency: "*/30 * * * *", time: "03:00" })).rejects.toThrow(PATCH_SETTINGS_MESSAGES.invalidFrequency);
    await expect(submitPatchSettings(a.d, server(), { frequency: "", time: "3:00" })).rejects.toThrow(PATCH_SETTINGS_MESSAGES.invalidTime);
    expect(await submitPatchSettings(a.d, server(), { frequency: " daily ", time: "03:00" })).toBe(PATCH_SETTINGS_MESSAGES.saved);
    expect(a.saved).toEqual([{ frequency: "daily", time: "03:00" }]);
    expect(a.ran).toEqual([]);
    const b = deps();
    await submitPatchSettings(b.d, server({ autoSecurityUpdates: true, frequency: "daily" }), { frequency: "", time: "04:30" });
    expect(b.ran).toEqual([autoSecurityUpdatesCommands("apt", true, "04:30")]);
    expect(b.saved).toEqual([{ frequency: null, time: "04:30" }]);
    // Nothing changed: nothing written.
    const c = deps();
    await submitPatchSettings(c.d, server({ frequency: "weekly" }), { frequency: "weekly", time: "03:00" });
    expect(c.saved).toEqual([]);
  });

  it("toggleAutomaticSecurityUpdates(): configures the server, then stores the switch", async () => {
    const a = deps();
    expect(await toggleAutomaticSecurityUpdates(a.d, server({ packageManager: "dnf" }), { time: "02:15" })).toEqual({ message: PATCH_SETTINGS_MESSAGES.autoUpdatesOn, enabled: true });
    expect(a.ran).toEqual([autoSecurityUpdatesCommands("dnf", true, "02:15")]);
    expect(a.saved).toEqual([{ enabled: true, time: "02:15" }]);
    const off = deps();
    expect((await toggleAutomaticSecurityUpdates(off.d, server({ autoSecurityUpdates: true }), { time: "03:00" })).message).toBe(PATCH_SETTINGS_MESSAGES.autoUpdatesOff);
    expect(off.ran).toEqual([autoSecurityUpdatesCommands("apt", false, "03:00")]);
    await expect(toggleAutomaticSecurityUpdates(deps().d, server({ packageManager: "zypper" }), { time: "03:00" })).rejects.toThrow(PATCH_SETTINGS_MESSAGES.unsupported);
    await expect(toggleAutomaticSecurityUpdates(deps().d, server({ transferredAway: true }), { time: "03:00" })).rejects.toThrow(productName("This server is managed by another Coolify instance."));
    const none = deps(false);
    await expect(toggleAutomaticSecurityUpdates(none.d, server(), { time: "03:00" })).rejects.toMatchObject({ unavailable: true });
    expect(none.saved).toEqual([]);
  });
});
