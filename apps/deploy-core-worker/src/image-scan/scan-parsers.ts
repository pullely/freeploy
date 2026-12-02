// Derived from coollabsio/coolify@91b7e3e:app/Services/ImageScan/GrypeReportParser.php,
// app/Services/ImageScan/SyftPackageParser.php, app/Services/ImageScan/Package.php and
// app/Services/ImageScan/ScannerText.php (title, sentence) (Apache-2.0), modified.
//
// What a scan stores from the scanners' NDJSON (DP-180): Grype's matches (grype.tmpl) as findings, Syft's packages
// (syft.tmpl) as the SBOM's package list, and a finding's title from its description. Held to
// tests/deploy-core-worker/fixtures/image-scan-run/goldens.json.
import { clean, displayIdFor, fallbackTitle, looksLikeChangelog, tidyTitle, type Finding } from "./finding.js";
import { float, isNumeric, isRecord, mbSubstr, phpTrim } from "./php.js";
import { EXPLOITED, LIKELY, exploitSignal } from "./rules.js";

const MAX_BYTES = 10 * 1024 * 1024;
const SEVERITIES = ["critical", "high", "medium", "low"];
const MAX_LICENSES = 32;

export interface Package {
  id: string;
  name: string;
  version: string;
  type: string;
  licenses: string[];
  purl: string;
  layerId: string;
}

export interface GrypeReport {
  findings: Finding[];
  truncated: boolean;
  eol: { name: string; version: string } | null;
}

/** strlen(): the UTF-8 bytes. */
export const byteLength = (s: string): number => new TextEncoder().encode(s).length;

/** The nesting of arrays and objects in a JSON value. */
function depthOf(value: unknown): number {
  if (Array.isArray(value)) return 1 + value.reduce<number>((m, v) => Math.max(m, depthOf(v)), 0);
  if (isRecord(value)) return 1 + Object.values(value).reduce<number>((m, v) => Math.max(m, depthOf(v)), 0);
  return 0;
}

/** json_decode($line, true, $depth) as an array, else null (PHP's depth counts the scalars' level too). */
function decodeRow(line: string, depth: number): Record<string, unknown> | unknown[] | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!(isRecord(value) || Array.isArray(value)) || depthOf(value) > depth - 1) return null;
  return value;
}

/** foreach over a PHP array: a list's or an object's values. */
const valuesOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : isRecord(v) ? Object.values(v) : []);
const isPhpArray = (v: unknown): boolean => Array.isArray(v) || isRecord(v);
const field = (row: Record<string, unknown> | unknown[], key: string): unknown => (Array.isArray(row) ? undefined : row[key]);
const has = (row: Record<string, unknown> | unknown[], key: string): boolean => !Array.isArray(row) && Object.prototype.hasOwnProperty.call(row, key);

/** PHP's truthiness of a string. */
const truthy = (s: string): boolean => s !== "" && s !== "0";

/** GrypeReportParser::parse() */
export function parseGrypeReport(ndjson: string, limit = 5000): GrypeReport {
  let findings: Finding[] = [];
  let eol: GrypeReport["eol"] = null;
  if (byteLength(ndjson) > MAX_BYTES) return { findings: [], truncated: true, eol: null };
  for (const raw of ndjson.split("\n")) {
    const line = phpTrim(raw);
    if (line === "") continue;
    const row = decodeRow(line, 8);
    if (row === null) continue;
    if (has(row, "eol") && !has(row, "id")) {
      eol = eolOf(field(row, "eol"));
      continue;
    }
    const finding = findingOf(row);
    if (finding !== null) findings.push(finding);
  }
  const truncated = findings.length > limit;
  if (truncated) findings = mostImportantFirst(findings).slice(0, limit);
  return { findings, truncated, eol };
}

function mostImportantFirst(findings: Finding[]): Finding[] {
  const rank = (f: Finding): number => {
    const signal = exploitSignal(f);
    return signal === EXPLOITED ? 0 : signal === LIKELY ? 1 : 2;
  };
  const keyed = findings.map((f, index) => ({ k: [rank(f), -(f.risk ?? 0), index] as const, f }));
  keyed.sort((a, b) => {
    for (let i = 0; i < 3; i++) if (a.k[i]! !== b.k[i]!) return a.k[i]! < b.k[i]! ? -1 : 1;
    return 0;
  });
  return keyed.map((e) => e.f);
}

function eolOf(value: unknown): GrypeReport["eol"] {
  if (!isPhpArray(value)) return null;
  const v = value as Record<string, unknown>;
  const name = clean(v.name ?? null, 64);
  if (name === "") return null;
  return { name, version: clean(v.version ?? null, 64) };
}

function findingOf(row: Record<string, unknown> | unknown[]): Finding | null {
  const get = (key: string): unknown => field(row, key) ?? null;
  const id = clean(get("id"), 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id)) return null;
  let severity = clean(get("sev"), 16).toLowerCase();
  severity = severity === "negligible" ? "low" : severity;
  const fixState = clean(get("fix"), 32);
  const fixVersions = isPhpArray(get("fixv")) ? valuesOf(get("fixv")) : [];
  let fixedIn = clean(get("sugg"), 128);
  if (fixedIn === "" && fixState === "fixed") fixedIn = clean(fixVersions[0] ?? null, 128);

  const aliases: string[] = [];
  for (const related of valuesOf(get("rel"))) {
    const alias = clean(related, 64);
    if (alias !== "" && alias !== id) aliases.push(alias);
  }
  const uniqueAliases = [...new Set(aliases)];
  severity = SEVERITIES.includes(severity) ? severity : "unknown";
  const pkg = clean(get("pkg"), 214);
  const version = clean(get("ver"), 128);
  const namespace = clean(get("ns"), 128);
  const desc = get("desc");
  const rdesc = get("rdesc");
  return {
    id,
    aliases: uniqueAliases,
    severity,
    package: pkg,
    version,
    type: clean(get("type"), 32),
    artifactId: clean(get("art"), 64),
    fixedIn: fixedIn !== "" ? fixedIn : null,
    fixState,
    kev: get("kev") === true,
    epss: isNumeric(get("epss")) ? float(get("epss")) : null,
    risk: isNumeric(get("risk")) ? float(get("risk")) : null,
    summary: clean(desc, 300),
    layer: "app",
    cvssScore: score(get("cvss"), get("rcvss"), namespace),
    title: title(typeof desc === "string" ? desc : null, typeof rdesc === "string" ? rdesc : null, pkg, version, severity),
    displayId: displayIdFor(id, uniqueAliases),
    namespace,
    matchType: clean(get("mt"), 64),
  };
}

interface ScoreEntry {
  nvd: boolean;
  version: number;
  score: number;
}

/** The base score of the finding's own source, then the NVD score of it or its first related vulnerability. */
function score(own: unknown, related: unknown, namespace: string): number | null {
  const ownEntries = scoreEntries(own);
  const relatedEntries = scoreEntries(related);
  const isNvdNamespace = namespace.toLowerCase().startsWith("nvd");
  const groups = [isNvdNamespace ? ownEntries : ownEntries.filter((e) => !e.nvd), [...ownEntries, ...relatedEntries].filter((e) => e.nvd)];
  for (const group of groups) {
    let best: ScoreEntry | null = null;
    for (const entry of group) {
      if (best === null || entry.version > best.version || (entry.version === best.version && entry.nvd && !best.nvd)) best = entry;
    }
    if (best !== null) return best.score;
  }
  return null;
}

function scoreEntries(entries: unknown): ScoreEntry[] {
  const out: ScoreEntry[] = [];
  for (const entry of valuesOf(entries).slice(0, 32)) {
    if (!isPhpArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    if (!isNumeric(e.score ?? null) || !isNumeric(e.version ?? null)) continue;
    const s = float(e.score);
    const version = float(e.version);
    if (version < 3.0 || s <= 0.0 || s > 10.0) continue;
    out.push({ nvd: clean(e.source ?? null, 128).toLowerCase().includes("nvd"), version, score: s });
  }
  return out;
}

/** SyftPackageParser::parse() */
export function parseSyftPackages(ndjson: string, limit = 10000): { packages: Package[]; truncated: boolean } {
  const packages: Package[] = [];
  let truncated = false;
  if (byteLength(ndjson) > MAX_BYTES) return { packages: [], truncated: true };
  for (const raw of ndjson.split("\n")) {
    const line = phpTrim(raw);
    if (line === "") continue;
    const row = decodeRow(line, 8);
    if (row === null) continue;
    const pkg = packageOf(row);
    if (pkg === null) continue;
    if (packages.length >= limit) {
      truncated = true;
      break;
    }
    packages.push(pkg);
  }
  return { packages, truncated };
}

function packageOf(row: Record<string, unknown> | unknown[]): Package | null {
  const get = (key: string): unknown => field(row, key) ?? null;
  const id = clean(get("id"), 64);
  const name = clean(get("name"), 214);
  if (id === "" || name === "") return null;
  const licenses: string[] = [];
  for (const value of valuesOf(get("licenses"))) {
    const license = clean(value, 128);
    if (license !== "" && licenses.length < MAX_LICENSES) licenses.push(license);
  }
  return { id, name, version: clean(get("version"), 128), type: clean(get("type"), 32), licenses, purl: clean(get("purl"), 512), layerId: clean(get("layer"), 80) };
}

// ── ScannerText::title() ────────────────────────────────────────────────────

/** PCRE's \w with Unicode properties (PHP's /u): letters, numbers, underscore. */
const W = "[\\p{L}\\p{N}_]";

/** A short single-line title: the first sentence of the description, else of the related description. */
export function title(description: string | null, relatedDescription: string | null, pkg: string, version: string, severity: string): string {
  const own = looksLikeChangelog(description) ? "" : sentence(description);
  let text = own;
  if (!truthy(text)) {
    const related = sentence(relatedDescription);
    text = truthy(related) ? related : sentence(description);
  }
  if (text.split(/\s+/u).filter((w) => w !== "").length < 4) return fallbackTitle(pkg, version, severity);
  return text;
}

const URL_IN_PARENS = /\(\s*(?:https?|ftp):\/\/[^\s()]*\s*\)/giu;
const URL = new RegExp(`(?:https?|ftp)://\\S+|(?<!${W})www\\.\\S+`, "giu");
const EMPHASIS = new RegExp(`(?<!${W})(\\*\\*|~~)(?=\\S)(.+?)(?<=\\S)\\1(?!${W})`, "gu");
const UNDERLINE = new RegExp(`(?<!${W})__(?=\\S)([^_]*?\\s[^_]*?)(?<=\\S)__(?!${W})`, "gu");
const FIRST_SENTENCE = new RegExp(`^(.*?(?<!(?<!${W})[eE]\\.[gG])(?<!(?<!${W})[iI]\\.[eE])[.!?])\\s+\\p{Lu}`, "su");

function sentence(input: string | null): string {
  if (input === null) return "";
  let text = input.replace(/\s+/gu, " ");
  text = clean(text, 2000);
  text = text.replace(/!?\[([^\]]*)\]\([^)\s]*\)/gu, "$1");
  text = text.replace(URL_IN_PARENS, "");
  text = text.replace(URL, (m) => m.slice(m.replace(/[.,;:)]+$/, "").length));
  text = text.replace(EMPHASIS, "$2");
  text = text.replace(UNDERLINE, "$1");
  text = text.replace(/`(?=\S)([^`]*?)(?<=\S)`/gu, "$1");
  text = text.replace(/^(?:#{1,6}|>)\s+/u, "");
  text = tidyTitle(phpTrim(text.replace(/\s+/gu, " ")));
  const m = FIRST_SENTENCE.exec(text);
  if (m) text = m[1]!;
  if ([...text].length <= 120) return text;
  let cut = mbSubstr(text, 0, 119);
  const space = cut.lastIndexOf(" ");
  if (space > 0) cut = cut.slice(0, space);
  return cut.replace(/[ \t,;:.-]+$/, "") + "…";
}
