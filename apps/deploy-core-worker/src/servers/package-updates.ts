// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/{CheckUpdates,UpdatePackage,RebootServer,
// RemoveUnusedPackages}.php (Apache-2.0), modified.
//
// DP-237: what runs on a server to find and apply its operating system package updates. CheckUpdates whole — the
// os-release, the package manager of the distribution, each manager's commands (apt, dnf, zypper, pacman, apk), the
// held and phased updates, the security advisories, the risk of each update, the reboot state and the installed
// kernels — over one `remote` (each instant_remote_process() one batch), UpdatePackage's and RemoveUnusedPackages'
// commands and checks, and RebootServer's command. The jobs that run them are servers/package-update-jobs.ts.
//
// Departure: zypper's XML is read by a small parser here (a Worker has no libxml). Empty output and output that is not
// XML fail with simplexml_load_string()'s words; other malformed XML fails as "the XML is not well-formed", not with
// libxml's own message, and its checks are not libxml's in every detail.
import { escapeshellarg } from "../deployments/php.js";
import { FULL_UPGRADE_ONLY, riskFor, versionAtLeast } from "../image-scan/server-scanning.js";
import { phpTrim } from "../image-scan/php.js";

export { FULL_UPGRADE_ONLY };

/** One instant_remote_process(): the trimmed output; with throwError (the default) a failed command throws its message. */
export type PatchRemote = (commands: string[], throwError: boolean) => Promise<string | null>;

// ── CheckUpdates' commands (word for word) ─────────────────────────────────

export const DNF_UPGRADES_COMMAND =
  "LANG=C dnf repoquery -q --refresh --upgrades --latest-limit 1 --qf \"%{name} %{arch} %{evr} %{repoid}\\n\"";
export const APT_SIMULATE_UPGRADE_COMMAND =
  "LANG=C apt-get -s upgrade 2>/dev/null";
export const APT_SIMULATE_PHASED_UPGRADE_COMMAND =
  "LANG=C apt-get -s -o APT::Get::Always-Include-Phased-Updates=true upgrade 2>/dev/null";
export const APT_HELD_COMMAND =
  "apt-mark showhold 2>/dev/null";
export const APK_SIMULATE_UPGRADE_COMMAND =
  "LANG=C apk upgrade -s 2>/dev/null";
export const RPM_INSTALLED_COMMAND =
  "rpm -qa --qf \"%{NAME} %{ARCH} %{VERSION}-%{RELEASE}\\n\"";
export const PACMAN_CHECK_COMMAND =
  "sh -c 'if command -v checkupdates >/dev/null 2>&1 && command -v fakeroot >/dev/null 2>&1; then checkupdates; rc=$?; if [ $rc -eq 2 ]; then exit 0; fi; exit $rc; fi; db=$(mktemp -d) || exit 1; chmod 755 \"$db\"; ln -s /var/lib/pacman/local \"$db/local\"; if ! LANG=C pacman -Sy --dbpath \"$db\" --logfile /dev/null >/dev/null; then rm -rf \"$db\"; exit 1; fi; pacman -Qu --dbpath \"$db\" 2>/dev/null; rm -rf \"$db\"; exit 0'";
export const DNF_SECURITY_COMMAND =
  "sh -c 'LANG=C dnf updateinfo list --security -q 2>/dev/null; exit 0'";
export const ZYPPER_SECURITY_COMMAND =
  "sh -c 'LANG=C zypper -n -x patch --dry-run --category security 2>/dev/null; exit 0'";
export const REBOOT_CHECK_COMMAND =
  "sh -c 'if [ -f /var/run/reboot-required ]; then echo REBOOT=yes; exit 0; fi; if command -v needrestart >/dev/null 2>&1; then k=$(needrestart -b 2>/dev/null | sed -n \"s/^NEEDRESTART-KSTA: *//p\"); case \"$k\" in 2|3) echo REBOOT=yes; exit 0;; 1) echo REBOOT=no; exit 0;; esac; fi; if command -v dnf >/dev/null 2>&1; then o=$(LANG=C dnf needs-restarting -r 2>/dev/null); case \"$o\" in *\"Reboot is required\"*) echo REBOOT=yes; exit 0;; *\"should not be necessary\"*) echo REBOOT=no; exit 0;; esac; fi; if command -v zypper >/dev/null 2>&1; then zypper -q needs-rebooting >/dev/null 2>&1; rc=$?; if [ $rc -eq 102 ]; then echo REBOOT=yes; exit 0; fi; if [ $rc -eq 0 ]; then echo REBOOT=no; exit 0; fi; fi; if [ -d /var/lib/dpkg ]; then echo REBOOT=no; exit 0; fi; echo REBOOT=unknown'";
export const KERNELS_COMMAND =
  "sh -c 'echo \"RUNNING|$(uname -r)\"; if command -v dpkg-query >/dev/null 2>&1; then dpkg-query -W -f=\"\\${db:Status-Abbrev}|\\${Package}|\\${Version}\\n\" \"linux-image-[0-9]*\" 2>/dev/null | sed -n \"s/^ii *|/KERNEL|/p\"; fi; if command -v rpm >/dev/null 2>&1; then rpm -q --qf \"KERNEL|%{NAME}|%{VERSION}-%{RELEASE}|%{ARCH}\\n\" kernel-core kernel kernel-uek-core 2>/dev/null | grep \"^KERNEL|\"; fi; if command -v grubby >/dev/null 2>&1; then b=$(grubby --default-kernel 2>/dev/null); case \"$b\" in */vmlinuz-*) echo \"BOOT|${b##*/vmlinuz-}\";; esac; elif [ -f /etc/default/grub ]; then d=$(cat /etc/default/grub /etc/default/grub.d/*.cfg 2>/dev/null | sed -n \"s/^[[:space:]]*GRUB_DEFAULT=//p\" | tail -n 1 | tr -d \"\\042\\047\"); if [ \"$d\" = saved ]; then d=$(grub-editenv list 2>/dev/null | sed -n \"s/^saved_entry=//p\"); fi; case \"$d\" in \"\"|0) echo \"BOOT|newest\";; *) r=$(printf \"%s\\n\" \"$d\" | sed -n -e \"s/.*with Linux \\([^ ]*\\).*/\\1/p\" -e \"s/.*gnulinux-\\([0-9][^>]*\\)-\\(advanced\\|recovery\\)-.*/\\1/p\" | head -n 1); if [ -n \"$r\" ]; then echo \"BOOT|$r\"; fi;; esac; fi; exit 0'";

/** RebootServer::COMMAND: the reboot starts a few seconds later, so the SSH command returns before the connection drops. */
export const REBOOT_COMMAND =
  "sh -c 'if command -v systemd-run >/dev/null 2>&1; then systemd-run --on-active=5 --timer-property=AccuracySec=1s systemctl reboot >/dev/null 2>&1; else nohup sh -c \"sleep 5; reboot\" >/dev/null 2>&1 </dev/null & fi; echo REBOOT_SCHEDULED'";

export const HELD_REASON_LABELS: Record<string, string> = { phased: "Phased rollout", held: "Held" };

export const PACKAGE_MESSAGES = {
  notReady: "Server is not reachable or not ready.",
  packageRequired: "Package name required when 'all' is false.",
  invalidPackage: "Invalid package name. Package names can only contain alphanumeric characters, hyphens, underscores, periods, plus signs, and colons.",
  fullUpgradeOnly: 'This operating system supports only a full system upgrade. Use "Update all packages".',
  osNotSupported: "OS not supported",
  removeUnsupported: "Freeploy cannot remove unused packages on this operating system.",
  rebootNotStarted: "The reboot could not be started.",
  unsupportedPackageManager: "Unsupported package manager",
} as const;

// ── UpdatePackage, RemoveUnusedPackages ────────────────────────────────────

/**
 * UpdatePackage::commands(): commands that never wait for input. A null package updates all packages; escaped may hold
 * several escaped names, separated by spaces. Null when the package manager is not supported.
 */
export function updatePackageCommands(packageManager: string | null, escaped: string | null = null): string[] | null {
  const aptOptions = "-y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";
  switch (packageManager) {
    case "apt":
      return [
        "env DEBIAN_FRONTEND=noninteractive apt-get update -qq",
        escaped === null ? `env DEBIAN_FRONTEND=noninteractive apt-get ${aptOptions} upgrade` : `env DEBIAN_FRONTEND=noninteractive apt-get ${aptOptions} install --only-upgrade ${escaped}`,
      ];
    case "dnf":
      return [escaped === null ? "dnf upgrade -y" : `dnf upgrade -y ${escaped}`];
    case "zypper":
      return [escaped === null ? "zypper --non-interactive update" : `zypper --non-interactive update ${escaped}`];
    case "pacman":
      return escaped === null ? ["pacman -Syu --noconfirm"] : null;
    case "apk":
      return ["apk update", escaped === null ? "apk upgrade" : `apk upgrade ${escaped}`];
    default:
      return null;
  }
}

/** RemoveUnusedPackages::commands(): null when the package manager is not supported. */
export function removeUnusedCommands(packageManager: string | null): string[] | null {
  switch (packageManager) {
    case "apt":
      return ["env DEBIAN_FRONTEND=noninteractive apt-get -y autoremove"];
    case "dnf":
      return ["dnf autoremove -y", "sh -c 'dnf remove -y --oldinstallonly || true'"];
    case "zypper":
      return ["zypper --non-interactive purge-kernels"];
    default:
      return null;
  }
}

/** RemoveUnusedPackages::supports() */
export const removeUnusedSupported = (packageManager: string | null): boolean => removeUnusedCommands(packageManager) !== null;

const PACKAGE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._+:-]*$/;

/**
 * UpdatePackage::handle()'s checks after serverStatus(): the packages to update (unique, in order; none for all) and
 * the commands, or the error it answers.
 */
export function updatePackagePlan(packageManager: string | null, packages: readonly unknown[], all: boolean): { packages: string[]; commands: string[] } | { error: string } {
  if (!all && packages.length === 0) return { error: PACKAGE_MESSAGES.packageRequired };
  const names = all ? [] : [...new Set(packages)];
  for (const p of names) if (typeof p !== "string" || !PACKAGE_NAME.test(p)) return { error: PACKAGE_MESSAGES.invalidPackage };
  const valid = names as string[];
  if (!all && packageManager !== null && FULL_UPGRADE_ONLY.includes(packageManager)) return { error: PACKAGE_MESSAGES.fullUpgradeOnly };
  const commands = updatePackageCommands(packageManager, all ? null : valid.map(escapeshellarg).join(" "));
  if (commands === null) return { error: PACKAGE_MESSAGES.osNotSupported };
  return { packages: valid, commands };
}

/** UpdatePackage::handle(): serverStatus(), then the checks; the commands remote_process() runs, or the error. */
export async function updatePackage(serverStatus: () => Promise<boolean>, packageManager: string | null, packages: readonly unknown[], all: boolean): Promise<{ packages: string[]; commands: string[] } | { error: string }> {
  try {
    if (!(await serverStatus())) return { error: PACKAGE_MESSAGES.notReady };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  return updatePackagePlan(packageManager, packages, all);
}

/** RemoveUnusedPackages::handle(): the commands first, then serverStatus(). */
export async function removeUnusedPackagesRun(serverStatus: () => Promise<boolean>, packageManager: string | null): Promise<{ commands: string[] } | { error: string }> {
  const commands = removeUnusedCommands(packageManager);
  if (commands === null) return { error: PACKAGE_MESSAGES.removeUnsupported };
  if (!(await serverStatus())) return { error: PACKAGE_MESSAGES.notReady };
  return { commands };
}

/**
 * RebootServer::handle(): assertNotTransferredAway(), isFunctional(), then the command; null when the reboot is
 * scheduled (the check five minutes later is the caller's), else the message it throws.
 */
export async function rebootServerRun(server: { transferredAway: boolean; functional: boolean }, remote: PatchRemote): Promise<string | null> {
  if (server.transferredAway) return "This server is managed by another Freeploy instance.";
  if (!server.functional) return PACKAGE_MESSAGES.notReady;
  try {
    const output = await remote([REBOOT_COMMAND], true);
    return String(output ?? "").includes("REBOOT_SCHEDULED") ? null : PACKAGE_MESSAGES.rebootNotStarted;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** What ServerPatchCheckJob::handle() does with a server and its check: the saved result, and the notification. */
export interface PatchCheckOutcome {
  /** saveResult()'s values; null when nothing is saved. */
  save: { result: PatchResult | []; error: string | null } | null;
  /** ServerPatchCheck's patchData; null when none is sent. */
  notify: PatchResult | null;
}

/** saveResult(): an error keeps only the osId and the package manager (Arr::only; [] when it has neither). */
export function patchCheckSave(patchData: PatchResult): { result: PatchResult | []; error: string | null } {
  const error = patchData.error === null || patchData.error === undefined ? null : String(patchData.error);
  if (error === null) return { result: patchData, error };
  const only: PatchResult = {};
  for (const key of Object.keys(patchData)) if (key === "osId" || key === "package_manager") only[key] = patchData[key];
  return { result: Object.keys(only).length === 0 ? [] : only, error };
}

/** ServerPatchCheckJob::handle() after its middleware (the caller forgets the running mark in its `finally`). */
export async function patchCheckJob(server: { transferredAway: boolean; functional: boolean; previousError: string | null }, manual: boolean, check: () => Promise<PatchResult>): Promise<PatchCheckOutcome> {
  if (server.transferredAway) return { save: null, notify: null };
  if (!server.functional) return { save: manual ? patchCheckSave({ error: PACKAGE_MESSAGES.notReady }) : null, notify: null };
  let patchData: PatchResult;
  try {
    patchData = await check();
  } catch (e) {
    return { save: patchCheckSave({ error: e instanceof Error ? e.message : String(e) }), notify: null };
  }
  const save = patchCheckSave(patchData);
  if (patchData.error !== null && patchData.error !== undefined) {
    // Notify only when the state changes from ok to error, not on every check of a broken server.
    return { save, notify: server.previousError === null || phpTrim(server.previousError) === "" ? patchData : null };
  }
  return { save, notify: !manual && Number(patchData.total_updates ?? 0) > 0 ? patchData : null };
}

// ── CheckUpdates ────────────────────────────────────────────────────────────

export type PatchUpdate = Record<string, unknown> & { package: string };
export type PatchResult = Record<string, unknown>;

/** The os-release's ID, normalized as install.sh does, and its package manager. */
export function packageManagerOf(osId: string): string | null {
  const osType = ["manjaro", "manjaro-arm", "endeavouros"].includes(osId) ? "arch" : ["pop", "linuxmint", "zorin"].includes(osId) ? "ubuntu" : osId === "fedora-asahi-remix" ? "fedora" : osId;
  if (osType === "arch") return "pacman";
  if (osType === "alpine") return "apk";
  if (["ubuntu", "debian", "raspbian"].includes(osType)) return "apt";
  if (["centos", "fedora", "rhel", "ol", "rocky", "almalinux", "amzn"].includes(osType)) return "dnf";
  if (["sles", "opensuse-leap", "opensuse-tumbleweed"].includes(osType)) return "zypper";
  return null;
}

/** PHP's empty() of a string. */
const empty = (s: string): boolean => s === "" || s === "0";
/** PHP's trim($value, '"'). */
const trimQuotes = (s: string): string => s.replace(/^"+|"+$/g, "");

/** CheckUpdates::handle(): a check of the server's package updates, or its error. */
export async function checkUpdates(serverStatus: () => Promise<boolean>, remote: PatchRemote): Promise<PatchResult> {
  let osId = "unknown";
  let packageManager: string | null = null;
  try {
    if (!(await serverStatus())) return { error: PACKAGE_MESSAGES.notReady };
    const output = (await remote(["cat /etc/os-release"], true)) ?? "";
    const osInfo: Record<string, string> = {};
    for (const line of output.split("\n")) {
      if (empty(line) || !line.includes("=")) continue;
      const eq = line.indexOf("=");
      osInfo[line.slice(0, eq)] = trimQuotes(line.slice(eq + 1));
    }
    osId = osInfo.ID ?? "";
    packageManager = packageManagerOf(osId);
    const text = async (command: string, throwError = true) => (await remote([command], throwError)) ?? "";
    let out: PatchResult;
    let securityPackages: string[] | null = null;
    switch (packageManager) {
      case "zypper":
        out = parseZypperOutput(await text("LANG=C zypper -tx list-updates"));
        securityPackages = parseZypperSecurityPackages(await text(ZYPPER_SECURITY_COMMAND, false));
        break;
      case "dnf": {
        const upgrades = await text(DNF_UPGRADES_COMMAND);
        const installed = await text(RPM_INSTALLED_COMMAND);
        out = parseDnfOutput(upgrades, installed);
        securityPackages = parseDnfSecurityPackages(await text(DNF_SECURITY_COMMAND, false));
        break;
      }
      case "apt": {
        await remote(["apt-get update -qq"], true);
        const listed = parseAptOutput(await text("LANG=C apt list --upgradable 2>/dev/null"));
        const held = await text(APT_HELD_COMMAND, false);
        const upgrade = await text(APT_SIMULATE_UPGRADE_COMMAND, false);
        const phased = await text(APT_SIMULATE_PHASED_UPGRADE_COMMAND, false);
        out = separateHeldUpdates(listed, parseAptHeldPackages(held, upgrade, phased));
        break;
      }
      case "pacman":
        out = parsePacmanOutput(await text(PACMAN_CHECK_COMMAND));
        break;
      case "apk": {
        await remote(["apk update -q"], true);
        const listed = parseApkOutput(await text("LANG=C apk list --upgradable 2>/dev/null"));
        out = separateHeldUpdates(listed, parseApkHeldPackages(listed, await text(APK_SIMULATE_UPGRADE_COMMAND, false)));
        break;
      }
      default:
        return { osId, error: PACKAGE_MESSAGES.unsupportedPackageManager, package_manager: packageManager };
    }
    out = addUpdateDetails(out, packageManager, securityPackages);
    out.reboot_required = parseRebootStatus(await text(REBOOT_CHECK_COMMAND, false));
    out.kernels = parseKernels(await text(KERNELS_COMMAND, false));
    out.osId = osId;
    out.package_manager = packageManager;
    return out;
  } catch (e) {
    return { osId, package_manager: packageManager, error: e instanceof Error ? e.message : String(e) };
  }
}

const updatesOf = (out: PatchResult): PatchUpdate[] => (Array.isArray(out.updates) ? (out.updates as PatchUpdate[]) : []);

/** addUpdateDetails(): the security flag and the risk of each update, and the number of security updates. */
export function addUpdateDetails(out: PatchResult, packageManager: string, securityPackages: string[] | null = null): PatchResult {
  const knowsSecurity = packageManager === "apt" || securityPackages !== null;
  out.updates = updatesOf(out).map((u) => ({
    ...u,
    security: packageManager === "apt" ? String(u.repository ?? "").split(",").some((suite) => suite.endsWith("-security")) : (securityPackages ?? []).includes(u.package),
    risk: riskFor(packageManager, u.package),
  }));
  out.security_updates = knowsSecurity ? updatesOf(out).filter((u) => u.security === true).length : null;
  return out;
}

const unique = (values: string[]): string[] => [...new Set(values)];

/** parseDnfSecurityPackages(): the package names of dnf4's and dnf5's `updateinfo list --security`. */
export function parseDnfSecurityPackages(output: string): string[] {
  const packages: string[] = [];
  for (const token of output.split(/\s+/)) {
    const m = /^(.+)-[^-/]+-[^-/]+\.[A-Za-z0-9_]+$/.exec(token);
    if (m) packages.push(m[1]!);
  }
  return unique(packages);
}

/** parseZypperSecurityPackages(): the packages a security patch would upgrade. */
export function parseZypperSecurityPackages(output: string): string[] {
  const packages: string[] = [];
  for (const block of output.matchAll(/<to-upgrade>([\s\S]*?)<\/to-upgrade>/g)) {
    for (const solvable of block[1]!.matchAll(/<solvable\b[^>]*>/g)) {
      const name = /\bname="([^"]+)"/.exec(solvable[0]);
      if (/\bkind="package"/.test(solvable[0]) && name) packages.push(name[1]!);
    }
  }
  return unique(packages);
}

/** PHP's filled() of a string or null. */
const filledStr = (s: string | undefined): s is string => s !== undefined && phpTrim(s) !== "";

export interface InstalledKernel {
  package: string;
  version: string;
  release: string;
}

/** parseKernels(): KERNELS_COMMAND's running kernel, boot kernel and installed kernels; null without a running one. */
export function parseKernels(output: string): { running: string; boot: string | null; installed: InstalledKernel[] } | null {
  let running: string | null = null;
  let boot: string | null = null;
  const installed: InstalledKernel[] = [];
  for (const line of output.split(/\r\n|\n|\r/)) {
    const parts = phpTrim(line).split("|");
    if (parts[0] === "RUNNING" && filledStr(parts[1])) running = parts[1];
    else if (parts[0] === "BOOT" && filledStr(parts[1])) boot = parts[1];
    else if (parts[0] === "KERNEL" && filledStr(parts[1]) && filledStr(parts[2])) {
      installed.push({ package: parts[1], version: parts[2], release: filledStr(parts[3]) ? `${parts[2]}.${parts[3]}` : parts[1].replace(/^linux-image-/, "") });
    }
  }
  if (boot === "newest") {
    const newest = installed.reduce<InstalledKernel | null>((carry, k) => (carry === null || versionAtLeast(k.version, carry.version) ? k : carry), null);
    boot = newest?.release ?? null;
  }
  return running === null ? null : { running, boot, installed };
}

/** parseRebootStatus() */
export const parseRebootStatus = (output: string): boolean | null => (output.includes("REBOOT=yes") ? true : output.includes("REBOOT=no") ? false : null);

/** parseZypperOutput(): `zypper -x list-updates`. */
export function parseZypperOutput(output: string): PatchResult {
  // simplexml_load_string(): false for an empty text; a warning (an ErrorException in Laravel) for malformed XML.
  if (output === "") return { total_updates: 0, updates: [], error: "Failed to parse XML output" };
  const root = parseXml(output);
  if (root === null) {
    const first = /\S/.exec(output);
    const reason = first === null || output[first.index] !== "<" ? `Entity: line ${output.slice(0, first?.index ?? output.length).split("\n").length}: parser error : Start tag expected, '<' not found` : "the XML is not well-formed";
    return { total_updates: 0, updates: [], error: `Error parsing zypper output: simplexml_load_string(): ${reason}` };
  }
  const updates: PatchUpdate[] = [];
  const visit = (el: XmlElement) => {
    for (const child of el.children) {
      if (el.name === "update-list" && child.name === "update") {
        const source = child.children.find((c) => c.name === "source");
        updates.push({
          package: child.attributes.name ?? "",
          new_version: child.attributes.edition ?? "",
          current_version: child.attributes["edition-old"] ?? "",
          architecture: child.attributes.arch ?? "",
          repository: source?.attributes.alias ?? "",
          summary: child.children.find((c) => c.name === "summary")?.text ?? "",
          description: child.children.find((c) => c.name === "description")?.text ?? "",
        });
      }
      visit(child);
    }
  };
  // xpath('//update-list/update'), in document order.
  visit(root);
  return { total_updates: updates.length, updates };
}

/** parseDnfOutput(): DNF_UPGRADES_COMMAND's "name arch evr repoid" lines, with RPM_INSTALLED_COMMAND's versions. */
export function parseDnfOutput(output: string, installed = ""): PatchResult {
  const installedVersions = new Map<string, string>();
  for (const line of installed.split("\n")) {
    const parts = phpTrim(line).split(/\s+/);
    if (parts.length === 3) installedVersions.set(`${parts[0]}.${parts[1]}`, parts[2]!);
  }
  const updates = new Map<string, PatchUpdate>();
  for (const line of output.split("\n")) {
    const parts = phpTrim(line).split(/\s+/);
    if (parts.length !== 4) continue;
    const [pkg, architecture, newVersion, repository] = parts as [string, string, string, string];
    updates.set(`${pkg}.${architecture}`, { package: pkg, new_version: newVersion.replace(/^0:/, ""), repository, architecture, current_version: installedVersions.get(`${pkg}.${architecture}`) ?? "unknown" });
  }
  return { total_updates: updates.size, updates: [...updates.values()] };
}

/** parseAptOutput(): `apt list --upgradable`. */
export function parseAptOutput(output: string): PatchResult {
  const updates: PatchUpdate[] = [];
  for (const line of output.split("\n")) {
    if (empty(line) || line.includes("Listing...")) continue;
    const m = /^(.+?)\/(\S+)\s+(\S+)\s+(\S+)\s+\[upgradable from: (.+?)\]/.exec(line);
    if (m) updates.push({ package: m[1]!, repository: m[2]!, new_version: m[3]!, architecture: m[4]!, current_version: m[5]! });
  }
  return { total_updates: updates.length, updates };
}

/** separateHeldUpdates(): what the package manager does not install moves to held_updates, with its reason. */
export function separateHeldUpdates(out: PatchResult, heldPackages: Record<string, string>): PatchResult {
  const all = updatesOf(out);
  const isHeld = (u: PatchUpdate) => Object.prototype.hasOwnProperty.call(heldPackages, u.package);
  out.updates = all.filter((u) => !isHeld(u));
  out.held_updates = all.filter(isHeld).map((u) => ({ ...u, held_reason: heldPackages[u.package] }));
  out.total_updates = updatesOf(out).length;
  return out;
}

/** parseAptHeldPackages(): the phased updates (the difference of the two simulations) and the held packages. */
export function parseAptHeldPackages(held: string, upgrade: string, upgradeWithPhased: string): Record<string, string> {
  const installs = (output: string): string[] | null => {
    if (!/^\d+ upgraded,/m.test(output)) return null;
    return [...output.matchAll(/^Inst ([^\s:]+)/gm)].map((m) => m[1]!);
  };
  const installed = installs(upgrade);
  const installedWithPhased = installs(upgradeWithPhased);
  const phased = installed === null || installedWithPhased === null ? [] : installedWithPhased.filter((p) => !installed.includes(p));
  const result: Record<string, string> = {};
  for (const p of phased) result[p] = "phased";
  for (const m of held.matchAll(/^([^\s:]+)/gm)) result[m[1]!] = "held";
  return result;
}

/** parseApkHeldPackages(): the listed updates `apk upgrade -s` would not install. */
export function parseApkHeldPackages(out: PatchResult, simulation: string): Record<string, string> {
  if (!/^OK: /m.test(simulation)) return {};
  const upgrading = [...simulation.matchAll(/^\(\s*\d+\/\d+\) Upgrading (\S+) \(/gm)].map((m) => m[1]!);
  const result: Record<string, string> = {};
  for (const u of updatesOf(out)) if (!upgrading.includes(u.package)) result[u.package] = "held";
  return result;
}

/** parsePacmanOutput(): "package current -> new" lines; the others in unparsed_lines. */
export function parsePacmanOutput(output: string): PatchResult {
  const updates: PatchUpdate[] = [];
  const unparsed: string[] = [];
  for (const line of output.split("\n")) {
    if (empty(line)) continue;
    const m = /^(\S+)\s+(\S+)\s+->\s+(\S+)$/.exec(line);
    if (m) updates.push({ package: m[1]!, current_version: m[2]!, new_version: m[3]!, architecture: "unknown", repository: "unknown" });
    else unparsed.push(line);
  }
  const result: PatchResult = { total_updates: updates.length, updates };
  if (unparsed.length > 0) result.unparsed_lines = unparsed;
  return result;
}

/** parseApkOutput(): `apk list --upgradable`. */
export function parseApkOutput(output: string): PatchResult {
  const updates: PatchUpdate[] = [];
  for (const line of output.split("\n")) {
    if (empty(line)) continue;
    const m = /^(.+)-([0-9]\S*) (\S+) \{\S+\} \([^)]+\) \[upgradable from: .+?-([0-9][^\]]+)\]$/.exec(line);
    if (m) updates.push({ package: m[1]!, new_version: m[2]!, architecture: m[3]!, current_version: m[4]! });
  }
  return { total_updates: updates.length, updates };
}

// ── a small XML reader for zypper's output ─────────────────────────────────

interface XmlElement {
  name: string;
  attributes: Record<string, string>;
  children: XmlElement[];
  /** The element's own text (SimpleXMLElement's string cast): its text and CDATA, not its children's. */
  text: string;
}

const decodeEntities = (s: string): string | null => {
  let bad = false;
  const out = s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);|&/g, (whole, ref: string | undefined) => {
    if (ref === undefined) {
      bad = true;
      return whole;
    }
    if (ref.startsWith("#x")) return String.fromCodePoint(Number.parseInt(ref.slice(2), 16));
    if (ref.startsWith("#")) return String.fromCodePoint(Number.parseInt(ref.slice(1), 10));
    const named: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
    if (!(ref in named)) bad = true;
    return named[ref] ?? whole;
  });
  return bad ? null : out;
};

/** The document's root element, or null when the text is not well-formed XML (simplexml_load_string() is false). */
function parseXml(input: string): XmlElement | null {
  const s = input.replace(/^﻿/, "");
  let i = 0;
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;
  const NAME = /^[A-Za-z_:][-A-Za-z0-9_:.]*/;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    const textEnd = lt === -1 ? s.length : lt;
    const chunk = s.slice(i, textEnd);
    if (chunk !== "") {
      if (stack.length === 0) {
        if (chunk.trim() !== "") return null;
      } else {
        const decoded = decodeEntities(chunk);
        if (decoded === null) return null;
        stack[stack.length - 1]!.text += decoded;
      }
    }
    if (lt === -1) break;
    i = lt;
    if (s.startsWith("<?", i)) {
      const end = s.indexOf("?>", i);
      if (end === -1) return null;
      i = end + 2;
    } else if (s.startsWith("<!--", i)) {
      const end = s.indexOf("-->", i);
      if (end === -1) return null;
      i = end + 3;
    } else if (s.startsWith("<![CDATA[", i)) {
      const end = s.indexOf("]]>", i);
      if (end === -1 || stack.length === 0) return null;
      stack[stack.length - 1]!.text += s.slice(i + 9, end);
      i = end + 3;
    } else if (s.startsWith("<!", i)) {
      const end = s.indexOf(">", i);
      if (end === -1 || root !== null || stack.length > 0) return null;
      i = end + 1;
    } else if (s.startsWith("</", i)) {
      const end = s.indexOf(">", i);
      if (end === -1) return null;
      const name = s.slice(i + 2, end).trim();
      const open = stack.pop();
      if (!open || open.name !== name) return null;
      i = end + 1;
    } else {
      const m = NAME.exec(s.slice(i + 1));
      if (!m) return null;
      const el: XmlElement = { name: m[0], attributes: {}, children: [], text: "" };
      let j = i + 1 + m[0].length;
      for (;;) {
        const ws = /^\s*/.exec(s.slice(j))![0];
        j += ws.length;
        if (s.startsWith("/>", j) || s.startsWith(">", j)) break;
        if (ws === "") return null;
        const attr = /^([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*("([^"<]*)"|'([^'<]*)')/.exec(s.slice(j));
        if (!attr) return null;
        if (attr[1]! in el.attributes) return null;
        const value = decodeEntities(attr[3] ?? attr[4] ?? "");
        if (value === null) return null;
        // Attribute value normalization: whitespace characters become spaces.
        el.attributes[attr[1]!] = value.replace(/[\t\n\r]/g, " ");
        j += attr[0].length;
      }
      const selfClosing = s.startsWith("/>", j);
      i = j + (selfClosing ? 2 : 1);
      if (stack.length === 0) {
        if (root !== null) return null;
        root = el;
      } else stack[stack.length - 1]!.children.push(el);
      if (!selfClosing) stack.push(el);
    }
  }
  return root !== null && stack.length === 0 ? root : null;
}
