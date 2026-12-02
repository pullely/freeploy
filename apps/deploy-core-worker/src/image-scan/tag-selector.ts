// Derived from coollabsio/coolify@91b7e3e:app/Services/ImageScan/TagSelector.php and
// app/Services/ImageScan/CandidateEvaluator.php (Apache-2.0), modified.
//
// DP-215: the pure parts of the version check (RefreshCandidates). TagSelector picks newer version tags of an image from
// a registry tag list; CandidateEvaluator decides whether a candidate image is better than the current one (spec 15.4).
// Held to fixtures/image-scan-candidates/goldens.json.
import type { Finding } from "./finding.js";
import { ImageRef } from "./image-ref.js";
import { lower } from "./php.js";
import { exploitSignal, isRelevant, type RelevanceRules } from "./rules.js";

// ── TagSelector ─────────────────────────────────────────────────────────────

export const MAX_TAGS = 10_000;

const PRE_RELEASE = /(?:^|[._-])(?:rc|beta|alpha|dev|nightly|edge|preview|canary)\d*(?:$|[._-])/i;
const VERSION_TAG = /^(?<prefix>[^0-9]*)(?<version>[0-9]{1,9}(?:\.[0-9]{1,9})*)(?<suffix>(?:[-_+].*)?)$/;

interface ParsedTag {
  prefix: string;
  parts: number[];
  suffix: string;
}

export interface SelectedTags {
  line: string | null;
  patch: string | null;
  major: string | null;
  floating: boolean;
}

/** TagSelector::parse(): `prefix + numeric version + suffix`, or null for a tag that is not a version. */
function parseTag(tag: string): ParsedTag | null {
  if (!ImageRef.isValidTag(tag) || tag.startsWith("sha256-") || /\.(sig|att|sbom)$/.test(tag) || PRE_RELEASE.test(tag)) return null;
  const match = VERSION_TAG.exec(tag);
  if (match === null) return null;
  const prefix = match.groups!.prefix!;
  if (prefix !== "" && (!/[-_.v]$/i.test(prefix) || /^sha[-_]?$/i.test(prefix))) return null;
  return { prefix, parts: match.groups!.version!.split(".").map((p) => parseInt(p, 10)), suffix: match.groups!.suffix! };
}

/** TagSelector::compare(): the parts padded with zeros, compared in order. */
function compareParts(a: readonly number[], b: readonly number[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const sameParts = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

/** TagSelector::newest(): the first of the newest. */
function newest(tags: ReadonlyMap<string, number[]>, keep: (parts: number[]) => boolean): string | null {
  let found: string | null = null;
  let foundParts: number[] = [];
  for (const [tag, parts] of tags) {
    if (!keep(parts)) continue;
    if (found === null || compareParts(parts, foundParts) > 0) {
      found = tag;
      foundParts = parts;
    }
  }
  return found;
}

/** TagSelector::isVersion() */
export const isVersionTag = (tag: string): boolean => parseTag(tag) !== null;

/**
 * TagSelector::select(): `line` the newest tag of the same major (the newest floating tag when the current one is
 * floating), `patch` the newest of the same major and minor for an exact tag of three or more parts, `major` the newest
 * of a higher major. All null for a tag that is not a version.
 */
export function selectTags(currentTag: string, tags: readonly unknown[]): SelectedTags {
  const current = parseTag(currentTag);
  if (current === null) return { line: null, patch: null, major: null, floating: false };
  // PHP's array keyed by tag: a repeated tag keeps its first place and its parts.
  const sameKind = new Map<string, number[]>();
  for (const tag of tags.slice(0, MAX_TAGS)) {
    const parsed = typeof tag === "string" ? parseTag(tag) : null;
    if (parsed !== null && parsed.prefix === current.prefix && parsed.suffix === current.suffix) sameKind.set(tag as string, parsed.parts);
  }
  const n = current.parts.length;
  let floating = false;
  for (const parts of sameKind.values()) {
    if (parts.length > n && sameParts(parts.slice(0, n), current.parts)) {
      floating = true;
      break;
    }
  }
  const sameShape = new Map([...sameKind].filter(([, parts]) => parts.length === n));
  let line = newest(sameShape, (parts) => parts[0] === current.parts[0] && compareParts(parts, current.parts) >= 0);
  if (line === currentTag && !floating) line = null;
  let patch: string | null = null;
  if (!floating && n >= 3) {
    patch = newest(sameShape, (parts) => parts[0] === current.parts[0] && parts[1] === current.parts[1] && compareParts(parts, current.parts) > 0);
    patch = patch === line ? null : patch;
  }
  const higherMajor = (parts: number[]) => parts[0]! > current.parts[0]!;
  const major = newest(sameShape, higherMajor) ?? newest(sameKind, higherMajor);
  return { line, patch, major, floating };
}

// ── CandidateEvaluator ──────────────────────────────────────────────────────

const COUNTED_SEVERITIES = ["critical", "high", "medium"] as const;
export type SeverityCounts = { critical: number; high: number; medium: number };

const ids = (finding: Finding): string[] => [...new Set([finding.id, ...finding.aliases].filter((id) => id !== ""))];
/** IDs compare without case, like ignores and the fix classifier. */
const keys = (finding: Finding): string[] => [...new Set(ids(finding).map(lower))];
const keySet = (findings: readonly Finding[]): Set<string> => {
  const set = new Set<string>();
  for (const f of findings) for (const k of keys(f)) set.add(k);
  return set;
};
const hasAny = (finding: Finding, set: ReadonlySet<string>): boolean => keys(finding).some((k) => set.has(k));

export function relevantOf(findings: readonly Finding[], rules: RelevanceRules): Finding[] {
  return findings.filter((f) => isRelevant(f, rules));
}

/** The current findings that the candidate no longer has. */
export function fixedOf(current: readonly Finding[], candidate: readonly Finding[]): Finding[] {
  const remaining = keySet(candidate);
  return current.filter((f) => !hasAny(f, remaining));
}

/** The current findings that the other list also has under one of their IDs. */
export function sharedOf(current: readonly Finding[], other: readonly Finding[]): Finding[] {
  const fixed = new Set(fixedOf(current, other));
  return current.filter((f) => !fixed.has(f));
}

/** Adds no finding with an exploit signal, and fixes one with an exploit signal, leaves an end-of-life distro, or has fewer relevant findings. */
export function isBetter(currentFindings: readonly Finding[], candidateFindings: readonly Finding[], rules: RelevanceRules, currentEol: unknown, candidateEol: unknown): boolean {
  const current = keySet(currentFindings.filter((f) => rules.ignores.matches(f) === null));
  const candidateRelevant = relevantOf(candidateFindings, rules);
  for (const finding of candidateRelevant) if (exploitSignal(finding) !== null && !hasAny(finding, current)) return false;
  const currentRelevant = relevantOf(currentFindings, rules);
  const fixesExploit = fixedOf(currentRelevant, candidateFindings).some((f) => exploitSignal(f) !== null);
  const eol = (v: unknown) => (v === null || v === undefined ? 0 : 1);
  return fixesExploit || (eol(currentEol) === 1 && eol(candidateEol) === 0) || candidateRelevant.length + eol(candidateEol) < currentRelevant.length + eol(currentEol);
}

/** IDs and aliases of the relevant current findings that the candidate no longer has under any of their IDs. */
export function fixedIds(current: readonly Finding[], candidate: readonly Finding[], rules: RelevanceRules): string[] {
  return [...new Set(fixedOf(relevantOf(current, rules), candidate).flatMap(ids))];
}

/** The relevant critical, high and medium findings of the candidate that the current relevant ones do not have, once per ID. */
export function addedCount(currentRelevant: readonly Finding[], candidate: readonly Finding[], rules: RelevanceRules): number {
  const known = keySet(currentRelevant);
  const added = new Set<string>();
  for (const f of relevantOf(candidate, rules)) {
    if ((COUNTED_SEVERITIES as readonly string[]).includes(lower(f.severity)) && !hasAny(f, known)) added.add(lower(f.id));
  }
  return added.size;
}

export function severityCounts(findings: readonly Finding[]): SeverityCounts {
  const counts: SeverityCounts = { critical: 0, high: 0, medium: 0 };
  for (const f of findings) {
    const severity = lower(f.severity);
    if (severity === "critical" || severity === "high" || severity === "medium") counts[severity]++;
  }
  return counts;
}
