// The scanner's commands and parsers (DP-180): the port of ScannerCommands, GrypeReportParser, SyftPackageParser,
// ScannerText::title() and ScanImage's time limits and readPayload(), compared byte for byte with what Coolify's own
// classes answer for the same inputs — fixtures/image-scan-run/goldens.json, emitted by fixtures/image-scan-run/emit.php
// from cases.json (see its README).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as commands from "@deploy-core-worker/image-scan/scanner-commands";
import { parseGrypeReport, parseSyftPackages, title } from "@deploy-core-worker/image-scan/scan-parsers";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (name: string): unknown => JSON.parse(readFileSync(resolve(HERE, "../fixtures/image-scan-run", name), "utf8"));

interface Cases {
  servers: Record<string, { user: string; settings: Record<string, unknown>; metadata: unknown }>;
  commands: Array<{ id: string; server: string; runId: string; method: string; args: unknown[] }>;
  parseOutput: Array<{ id: string; output: string | null }>;
  readPayload: Array<{ id: string; result: { size: number | null; payload: string } }>;
  grype: Array<{ id: string; rows?: unknown[]; ndjson?: string; limit?: number }>;
  syft: Array<{ id: string; rows?: unknown[]; ndjson?: string; limit?: number }>;
  titles: Array<{ id: string; description: string | null; related: string | null; package: string; version: string; severity: string }>;
}
interface Goldens {
  limits: Record<string, Record<string, unknown>>;
  maxLockTtl: number;
  commands: Record<string, { commands?: string[]; thrown?: string }>;
  parseOutput: Record<string, unknown>;
  readPayload: Record<string, unknown>;
  grype: Record<string, unknown>;
  syft: Record<string, unknown>;
  titles: Record<string, string>;
}
const CASES = read("cases.json") as Cases;
const GOLDENS = read("goldens.json") as Goldens;

const serverOf = (name: string): commands.ScannerServer => {
  const s = CASES.servers[name]!;
  return { name, user: s.user, serverMetadata: s.metadata, settings: s.settings };
};

/** json_encode() of a PHP value: what the golden holds (JSON.parse of a float that ends in .0 is an integer either way). */
const ndjson = (c: { rows?: unknown[]; ndjson?: string }): string =>
  c.ndjson ?? c.rows!.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n");

describe("ScannerCommands", () => {
  it.each(Object.keys(CASES.servers))("the limits of server %s", (name) => {
    const server = serverOf(name);
    expect({
      syftTimeout: commands.syftTimeout(server),
      grypeTimeout: commands.grypeTimeout(server),
      saveTimeout: commands.saveTimeout(server),
      cpus: commands.cpus(server),
      lockTtl: commands.lockTtl(server),
      sbomStepTimeout: commands.sbomStepTimeout(server),
      registrySbomStepTimeout: commands.registrySbomStepTimeout(server),
      grypeStepTimeout: commands.grypeStepTimeout(server),
      gateScanReserveSeconds: commands.gateScanReserveSeconds(server),
    }).toEqual(Object.fromEntries(Object.entries(GOLDENS.limits[name]!).filter(([k]) => k !== "memoryOptionsMb" && k !== "cpuOptions")));
  });

  it("MAX_LOCK_TTL", () => expect(commands.MAX_LOCK_TTL).toBe(GOLDENS.maxLockTtl));

  it.each(CASES.commands.map((c) => [c.id, c] as const))("%s", (_id, c) => {
    const golden = GOLDENS.commands[c.id]!;
    let answer: { commands?: string[]; thrown?: string };
    try {
      const subject = new commands.ScannerCommands(serverOf(c.server), c.runId) as unknown as Record<string, (...args: unknown[]) => string[]>;
      answer = { commands: subject[c.method]!.call(subject, ...c.args) };
    } catch (e) {
      if (!(e instanceof commands.InvalidScannerArgument)) throw e;
      answer = { thrown: `InvalidArgumentException: ${e.message}` };
    }
    expect(answer).toEqual(golden);
  });

  it.each(CASES.parseOutput.map((c) => [c.id, c] as const))("parseOutput %s", (_id, c) => {
    // json_encode() writes an empty PHP array as [] where the port has an empty record.
    const asPhp = JSON.parse(JSON.stringify(commands.parseOutput(c.output), (_k, v: unknown) => (v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0 ? [] : v))) as unknown;
    expect(asPhp).toEqual(GOLDENS.parseOutput[c.id]);
  });

  it.each(CASES.readPayload.map((c) => [c.id, c] as const))("readPayload %s", (_id, c) => {
    expect(commands.readPayload(c.result)).toEqual(GOLDENS.readPayload[c.id]);
  });
});

describe("GrypeReportParser and SyftPackageParser", () => {
  it.each(CASES.grype.map((c) => [c.id, c] as const))("grype %s", (_id, c) => {
    expect(parseGrypeReport(ndjson(c), c.limit)).toEqual(GOLDENS.grype[c.id]);
  });

  it.each(CASES.syft.map((c) => [c.id, c] as const))("syft %s", (_id, c) => {
    expect(parseSyftPackages(ndjson(c), c.limit)).toEqual(GOLDENS.syft[c.id]);
  });

  it.each(CASES.titles.map((c) => [c.id, c] as const))("title %s", (_id, c) => {
    expect(title(c.description, c.related, c.package, c.version, c.severity)).toBe(GOLDENS.titles[c.id]);
  });
});
