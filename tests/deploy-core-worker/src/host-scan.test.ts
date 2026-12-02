// DP-217: ScanHostPackages replayed against Coolify's own runs of it — fixtures/host-scan/goldens.json, emitted by
// emit.php from cases.json (see its README). Each case's server answers every SSH process the way the case scripts it;
// the answer, every process byte for byte and the server_host_scans row afterwards (the error, the summary, the
// findings in their stored order, the cut flag, the database's date) must be Coolify's.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostScanResult, scanHostPackages, type HostScanStore } from "@deploy-core-worker/image-scan/host-scan";
import type { ScanEnv, ScanStore } from "@deploy-core-worker/image-scan/scan-image";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (name: string): unknown => JSON.parse(readFileSync(resolve(HERE, "../fixtures/host-scan", name), "utf8"));

interface Rule {
  match: string[];
  output?: string;
  exitCode?: number;
}
interface Case {
  id: string;
  enabled?: boolean;
  lock_held?: boolean;
  stored?: { summary: unknown; findings: unknown };
  responses: Rule[];
}
interface Row {
  error_code: string | null;
  error_context: unknown;
  eol: unknown;
  summary: unknown;
  findings: unknown;
  findings_truncated: boolean;
  grype_db_built_at: string | null;
  scanned_now: boolean;
}
interface Goldens {
  now: string;
  runs: Record<string, { answer: boolean | null; thrown: string | null; processes: Array<{ script: string; output?: string; exitCode?: number }>; row: Row | null }>;
}

const CASES = (read("cases.json") as { runs: Case[] }).runs;
const GOLDENS = read("goldens.json") as Goldens;
const NOW = new Date(GOLDENS.now);
const phpTrim = (s: string): string => s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");
const iso = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "+00:00");

describe("ScanHostPackages over a fake SSH executor (DP-217)", () => {
  it.each(CASES)("$id", async (c) => {
    const golden = GOLDENS.runs[c.id]!;
    const processes: Array<{ script: string; output?: string; exitCode?: number }> = [];
    let lockHeld = c.lock_held === true;
    let row: Row | null =
      c.stored === undefined ? null : { error_code: null, error_context: null, eol: null, summary: c.stored.summary, findings: c.stored.findings, findings_truncated: false, grype_db_built_at: null, scanned_now: false };
    const store = {
      cacheGet: async () => null,
      cacheAdd: async () => {
        if (lockHeld) return false;
        lockHeld = true;
        return true;
      },
      cacheForgetIf: async () => {
        lockHeld = c.lock_held === true;
        return true;
      },
    } as unknown as ScanStore;
    const env: ScanEnv & { server: ScanEnv["server"] & { functional: boolean } } = {
      server: { id: "1", name: "parity-server", user: "root", serverMetadata: null, settings: { is_image_scan_enabled: c.enabled ?? true, image_scan_memory_mb: null, image_scan_syft_timeout: null, image_scan_grype_timeout: null, image_scan_cpus: null }, transferredAway: false, functional: true },
      now: () => NOW,
      runId: () => "r".repeat(24),
      store,
      remote: async (commands) => {
        const script = commands.join("\n");
        let answer = { output: "", exitCode: 0 };
        for (const rule of c.responses) {
          if (!rule.match.every((m) => script.includes(m))) continue;
          answer = { output: rule.output ?? "", exitCode: rule.exitCode ?? 0 };
          break;
        }
        processes.push({ script, ...(answer.output === "" ? {} : { output: answer.output }), ...(answer.exitCode === 0 ? {} : { exitCode: answer.exitCode }) });
        return answer.exitCode === 0 ? phpTrim(answer.output) : null;
      },
    };
    const hostStore: HostScanStore = {
      save: async (r: ReturnType<typeof hostScanResult>, builtAt: Date) => {
        row = { error_code: null, error_context: null, eol: r.eol, summary: r.summary, findings: JSON.parse(JSON.stringify(r.findings)), findings_truncated: r.truncated, grype_db_built_at: iso(builtAt), scanned_now: true };
      },
      recordFailure: async (code, context) => {
        row = { ...(row ?? { eol: null, summary: null, findings: null, findings_truncated: false, grype_db_built_at: null, scanned_now: false }), error_code: code, error_context: Object.keys(context).length === 0 ? null : context };
      },
    };
    const answer = await scanHostPackages(env, hostStore);
    expect(golden.thrown).toBeNull();
    expect(answer).toBe(golden.answer);
    expect(processes).toEqual(golden.processes);
    expect(row).toEqual(golden.row);
  });
});
