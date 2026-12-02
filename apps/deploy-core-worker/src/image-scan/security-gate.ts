// Derived from coollabsio/coolify@91b7e3e:app/Services/ImageScan/SecurityGate.php and app/Enums/ImageScanErrorCode.php
// (message) (Apache-2.0), modified.
//
// "Block deploys" (spec 15.8, DP-219): decides from the stored findings of the new image whether a deploy starts. No
// remote calls. "on" blocks on a relevant finding with an exploit signal that the running image does not have (by ID and
// aliases; such findings the running image has too are a warning); before the first deploy every finding is new, and an
// app that ran before without an earlier scan to compare with gets a warning and becomes the baseline. "strict" blocks on
// any relevant finding with an exploit signal or a package fix, and on an end-of-life OS. "off" never blocks. A scan that
// cannot run, or whose report was cut, follows "If the scan cannot run". Its sentences go to the deployment log and the
// deployment's stored result, so where Coolify names itself in prose they read "Freeploy", as every deployment log line does.
import { clean, type Finding } from "./finding.js";
import type { ImageScanRow } from "./model.js";
import { dataGet, isRecord, lower, phpTrim, type Json } from "./php.js";
import type { GateMode, OnScanError } from "./policy.js";
import { findings } from "./resource-scans.js";
import { EXPLOITED, LIKELY, exploitSignal, isRelevant, type RelevanceRules } from "./rules.js";
import type { ImageScanErrorCode } from "./scan-image.js";

const LOG_LIMIT = 5;

/** One problem of a gate result, as the deployment stores it. */
export interface GateRow {
  id: string;
  display_id: string;
  severity: string;
  score: number | null;
  package: string;
  version: string;
  fixed_in: string | null;
  kev: boolean;
  signal: string | null;
}

export interface GateResult {
  blocked: boolean;
  /** Counts the problems (email, deploy log). */
  headline: string;
  /** Does not count them (chat and webhook channels). */
  headline_plain: string;
  new: GateRow[];
  carried: GateRow[];
  error: ImageScanErrorCode | null;
  scan_ran: boolean;
  mode: GateMode;
  eol: { name: string; version: string } | null;
  baseline_missing: boolean;
}

/** The context of an error message: the server's name, a number, the step. */
export type ErrorContext = Record<string, Json>;

/** ImageScanErrorCode::message() */
export function errorMessage(code: ImageScanErrorCode, context: ErrorContext = {}): string {
  const server = String(context.server ?? "the server");
  const n = String(context.n ?? "?");
  switch (code) {
    case "disk_space":
      return context.n !== undefined && context.n !== null ? `Not enough disk space on ${server}: ${n} GB needed.` : `Not enough disk space on ${server}.`;
    case "db_too_old":
      return `The vulnerability database is ${n} days old. ${server} cannot reach grype.anchore.io.`;
    case "db_missing":
      return `The vulnerability database is not on ${server} yet. Wait for the first update to finish or check that ${server} can reach grype.anchore.io.`;
    case "timeout":
      switch (context.step ?? null) {
        case "db-status":
          return `The check of the vulnerability database took too long and was stopped. Grype reads the whole database file, which is slow on a slow disk. Raise the Grype time limit on the Vulnerabilities page of ${server}.`;
        case "save":
          return `Docker took too long to export the image and was stopped. Raise the Syft time limit on the Vulnerabilities page of ${server}.`;
        case "sbom":
          return `Syft took too long and was stopped. Raise the Syft time limit on the Vulnerabilities page of ${server}.`;
        case "grype":
          return `Grype took too long and was stopped. Raise the Grype time limit on the Vulnerabilities page of ${server}.`;
        default:
          return "The scan took too long and was stopped.";
      }
    case "out_of_memory":
      return `The scanner ran out of memory and was stopped. Raise the scanner memory limit on the Vulnerabilities page of ${server}, and make sure that ${server} has that much free memory.`;
    case "lock_busy":
      return `Another scan is still running on ${server}.`;
    case "registry_auth":
      return `Freeploy cannot read this image from its registry. Log in to the registry on ${server}.`;
    case "build_server_off":
      return "Image scanning is off on the build server.";
    case "scanning_off":
      return `Turn on image scanning on ${server}.`;
    case "custom_command":
      return "Freeploy cannot check the image because this application uses a custom build or start command.";
    case "image_missing":
      return `The image is not on ${server}. Click Scan now to pull and scan it. An image that Freeploy builds needs a new deploy.`;
    case "pull_failed":
      return `Freeploy could not pull the image to ${server}. Check the image name, and log in to its registry on ${server} if it is private.`;
    case "truncated":
      return "The scan result was too large to read completely.";
    case "no_package_database":
      return `Freeploy found no package database of a supported package manager (dpkg, rpm, apk, pacman) on ${server}.`;
    case "unknown":
      return "The scan could not run.";
  }
}

const GATE_MODES: readonly GateMode[] = ["off", "on", "strict"];

/** SecurityGate::evaluate() */
export function evaluate(
  newScan: ImageScanRow | null,
  running: ImageScanRow | null,
  modeInput: string,
  rules: RelevanceRules,
  errorInput: ImageScanErrorCode | null = null,
  context: ErrorContext = {},
  onScanError: OnScanError = "deploy",
  baselineMissing = false,
): GateResult {
  const mode: GateMode = (GATE_MODES as readonly string[]).includes(modeInput) ? (modeInput as GateMode) : "off";
  const completed = newScan !== null && newScan.status === "completed";
  let error = errorInput;

  if (mode === "off") return result({ scanRan: completed && error === null, mode });

  if (error === null && !completed) error = "unknown";
  // A cut report can miss the findings that block, so it counts as a scan that could not run.
  if (error === null && truthy(dataGet(newScan!.summary, "truncated", false))) error = "truncated";

  if (error !== null) {
    const blocked = onScanError === "block";
    const headline = (blocked ? "Deploy blocked: " : "Scan skipped: ") + errorMessage(error, context);
    return result({ blocked, headline, headlinePlain: headline, error, mode });
  }

  const runningIds = running === null ? new Set<string>() : idSet(findings(running));
  const blocking: GateRow[] = [];
  const carried: GateRow[] = [];
  const seen = new Set<string>();
  for (const finding of findings(newScan!)) {
    const key = lower(finding.id);
    if (seen.has(key) || !isRelevant(finding, rules)) continue;
    seen.add(key);
    const signal = exploitSignal(finding);
    if (mode === "strict") {
      if (signal !== null || hasPackageFix(finding)) blocking.push(row(finding, signal));
      continue;
    }
    if (signal === null) continue;
    if (baselineMissing || inSet(finding, runningIds)) carried.push(row(finding, signal));
    else blocking.push(row(finding, signal));
  }

  let eol: GateResult["eol"] = null;
  const eolDistro = dataGet(newScan!.summary, "eol_distro");
  if (mode === "strict" && isRecord(eolDistro)) eol = { name: clean(eolDistro.name ?? "", 64), version: clean(eolDistro.version ?? "", 32) };

  const sortedBlocking = sorted(blocking);
  const blocked = sortedBlocking.length > 0 || eol !== null;
  return result({
    blocked,
    headline: blocked ? headline(sortedBlocking, eol) : "",
    headlinePlain: blocked ? headline(sortedBlocking, eol, false) : "",
    newRows: sortedBlocking,
    carried: sorted(carried),
    scanRan: true,
    mode,
    eol,
    baselineMissing: baselineMissing && mode === "on",
  });
}

/** SecurityGate::logLines(): the headline and the blocking problems, or "passed", then the problems the running image has too. */
export function logLines(r: GateResult): string[] {
  const lines: string[] = [];
  if (r.error !== null) return r.headline === "" ? [] : [r.headline];
  if (!r.scan_ran) return [];
  if (r.blocked) {
    lines.push(r.headline, ...rowLines(r.new, null));
    if (r.eol !== null) lines.push("  " + phpTrim(`This image uses ${ucfirst(r.eol.name)} ${r.eol.version}`) + ", which no longer gets security fixes.");
    lines.push("See the Security page for all problems.");
  } else {
    lines.push("Image scan: passed.");
  }
  if (r.baseline_missing) lines.push("Freeploy has no earlier scan of this app to compare with. This deploy becomes the baseline.");
  if (r.carried.length > 0) {
    const use = r.carried.some((x) => x.signal === EXPLOITED) ? "are using" : "are likely to use";
    lines.push(`${r.baseline_missing ? "This image has " : "Already in the running image: "}${problems(r.carried.length)} that attackers ${use}.`, ...rowLines(r.carried, r.baseline_missing ? null : "already running"));
  }
  return lines;
}

/** What the deployment stores (`scan_gate_result`); its surfaces read blocked, scan_ran, error, count, headline and top. */
export interface StoredGateResult {
  blocked: boolean;
  scan_ran: boolean;
  error: string | null;
  mode: string;
  count: number;
  headline: string;
  headline_plain: string;
  top: GateRow[];
  carried: GateRow[];
  carried_count: number;
  baseline_missing: boolean;
  /** The action that fixes a blocked image, for the gate popover. */
  action?: { sentence: string; button: boolean };
  /** The digest that lets "Deploy anyway" start the blocked image. */
  repo_digest?: string;
  /** The local image ID: a later deploy of a blocked image stays blocked. */
  image_id?: string;
}

/** SecurityGate::stored() */
export function stored(r: GateResult): StoredGateResult {
  return {
    blocked: r.blocked,
    scan_ran: r.scan_ran,
    error: r.error,
    mode: r.mode,
    count: r.new.length + (r.eol !== null ? 1 : 0),
    headline: r.headline,
    headline_plain: r.headline_plain,
    top: r.new.slice(0, LOG_LIMIT),
    carried: r.carried.slice(0, LOG_LIMIT),
    carried_count: r.carried.length,
    baseline_missing: r.baseline_missing,
  };
}

function headline(blocking: readonly GateRow[], eol: GateResult["eol"], counted = true): string {
  const signal = blocking.filter((r) => r.signal !== null);
  if (signal.length > 0) {
    const use = signal.some((r) => r.signal === EXPLOITED) ? "are using" : "are likely to use";
    return counted ? `Deploy blocked: this image has ${problems(signal.length)} that attackers ${use}.` : `Deploy blocked: this image has security problems that attackers ${use}.`;
  }
  if (!counted) return "Deploy blocked: this image needs a security update.";
  const count = blocking.length + (eol !== null ? 1 : 0);
  return `Deploy blocked: this image has ${problems(count)} that ${count === 1 ? "needs" : "need"} a security update.`;
}

const problems = (count: number): string => (count > 1 ? `${count} security problems` : "a security problem");

function rowLines(rows: readonly GateRow[], suffix: string | null): string[] {
  const lines: string[] = [];
  for (const r of rows.slice(0, LOG_LIMIT)) {
    const score = r.score !== null ? `${numberFormat1(r.score)} ` : "";
    const note = suffix ?? (r.signal === EXPLOITED ? "used by attackers" : r.signal === LIKELY ? "likely to be exploited" : r.fixed_in !== null && phpTrim(r.fixed_in) !== "" ? `fixed in ${r.fixed_in}` : "");
    lines.push(`  ${r.display_id}  ${score}${ucfirst(r.severity)}  ${r.package} ${r.version}  ${note}`.replace(/[ \t\n\r\0\x0B]+$/, ""));
  }
  if (rows.length > LOG_LIMIT) lines.push(`  and ${rows.length - LOG_LIMIT} more`);
  return lines;
}

const hasPackageFix = (f: Finding): boolean => f.fixState === "fixed" && f.fixedIn !== null && phpTrim(f.fixedIn) !== "";

function idSet(list: readonly Finding[]): Set<string> {
  const ids = new Set<string>();
  for (const f of list) for (const id of [f.id, ...f.aliases]) if (id !== "") ids.add(lower(id));
  return ids;
}

const inSet = (f: Finding, ids: ReadonlySet<string>): boolean => [f.id, ...f.aliases].some((id) => id !== "" && ids.has(lower(id)));

function row(f: Finding, signal: string | null): GateRow {
  return {
    id: clean(f.id, 128),
    display_id: clean(f.displayId, 128),
    severity: clean(f.severity, 16).toLowerCase(),
    score: f.cvssScore,
    package: clean(f.package, 200),
    version: clean(f.version, 100),
    fixed_in: f.fixedIn === null ? null : clean(f.fixedIn, 100),
    kev: f.kev,
    signal,
  };
}

/** Exploited first, then likely, then the score, then the severity (usort with `<=>` on the three, stable). */
function sorted(rows: readonly GateRow[]): GateRow[] {
  const rank = (signal: string | null): number => (signal === EXPLOITED ? 2 : signal === LIKELY ? 1 : 0);
  const severity: Record<string, number> = { critical: 2, high: 1 };
  const key = (r: GateRow): number[] => [rank(r.signal), r.score ?? -1.0, severity[r.severity] ?? 0];
  return [...rows].sort((a, b) => {
    const [x, y] = [key(b), key(a)];
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
    return 0;
  });
}

function result(values: { blocked?: boolean; headline?: string; headlinePlain?: string; newRows?: GateRow[]; carried?: GateRow[]; error?: ImageScanErrorCode | null; scanRan?: boolean; mode?: GateMode; eol?: GateResult["eol"]; baselineMissing?: boolean }): GateResult {
  return {
    blocked: values.blocked ?? false,
    headline: values.headline ?? "",
    headline_plain: values.headlinePlain ?? "",
    new: values.newRows ?? [],
    carried: values.carried ?? [],
    error: values.error ?? null,
    scan_ran: values.scanRan ?? false,
    mode: values.mode ?? "off",
    eol: values.eol ?? null,
    baseline_missing: values.baselineMissing ?? false,
  };
}

const ucfirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** number_format($score, 1): PHP rounds half away from zero. */
function numberFormat1(value: number): string {
  const rounded = Math.sign(value) * Math.round(Math.abs(value) * 10 + 1e-9) / 10;
  return rounded.toFixed(1);
}

/** (bool) of a stored value, as PHP casts it. */
function truthy(value: unknown): boolean {
  return !(value === false || value === null || value === undefined || value === 0 || value === "" || value === "0" || (Array.isArray(value) && value.length === 0));
}
