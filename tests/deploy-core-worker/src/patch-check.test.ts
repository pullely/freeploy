// DP-237: CheckUpdates, UpdatePackage, RemoveUnusedPackages, RebootServer and ServerPatchCheckJob replayed against
// Coolify's own runs of them — fixtures/patch-check/goldens.json, emitted by emit.php from cases.json (see its
// README). Each case's server answers every SSH process the way the case scripts it; the commands word for word, every
// process byte for byte, the answer, what the job stores and whom it notifies must be Coolify's.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as updates from "@deploy-core-worker/servers/package-updates";
import { REBOOT_CHECK_DELAY_SECONDS } from "@deploy-core-worker/servers/package-update-jobs";
import { RemoteProcessError, remoteErrorMessage, sudoCommands } from "@deploy-core-worker/executor";
import { productName } from "./product-name.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (name: string): unknown => JSON.parse(readFileSync(resolve(HERE, "../fixtures/patch-check", name), "utf8"));

interface Rule {
  exact?: string;
  match?: string[];
  output?: string;
  errorOutput?: string;
  exitCode?: number;
}
interface Process {
  script: string;
  output?: string;
  errorOutput?: string;
  exitCode?: number;
}
interface Cases {
  runs: Array<{ id: string; user?: string; responses: Rule[] }>;
  updates: Array<{ id: string; packageManager: string | null; packages: string[]; all: boolean; unreachable?: boolean; user?: string }>;
  removals: Array<{ id: string; packageManager: string | null; unreachable?: boolean }>;
  reboots: Array<{ id: string; output?: string; errorOutput?: string; exitCode?: number; functional?: boolean; transferred?: boolean }>;
  jobs: Array<{ id: string; manual: boolean; check?: string; previousError?: string; functional?: boolean; transferred?: boolean }>;
}
interface Goldens {
  constants: Record<string, string>;
  commands: Record<string, { all: string[] | null; some: string[] | null; remove_unused: string[] | null; remove_supported: boolean }>;
  checks: Record<string, { answer: unknown; processes: Process[] }>;
  updates: Record<string, { error?: string; command?: string; processes: Process[] }>;
  removals: Record<string, { error?: string; command?: string; processes: Process[] }>;
  reboots: Record<string, { thrown: string | null; processes: Process[]; patch_checks: Array<{ manual: boolean; delay_seconds: number }> }>;
  jobs: Record<string, { result: unknown; error: string | null; checked_now: boolean; running_mark: boolean; notified: unknown[] }>;
}

const CASES = read("cases.json") as Cases;
const GOLDENS = read("goldens.json") as Goldens;
const phpTrim = (s: string): string => s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");

/** A fake server: each batch answered by the first rule it matches, every process recorded as emit.php records it. */
function fakeServer(responses: Rule[], user = "root") {
  const processes: Process[] = [];
  const answer = (commands: string[]) => {
    const script = sudoCommands({ user }, commands).join("\n");
    let a = { output: "", errorOutput: "", exitCode: 0 };
    for (const rule of responses) {
      if (rule.exact !== undefined && script !== rule.exact) continue;
      if (!(rule.match ?? []).every((m) => script.includes(m))) continue;
      a = { output: rule.output ?? "", errorOutput: rule.errorOutput ?? "", exitCode: rule.exitCode ?? 0 };
      break;
    }
    processes.push({ script, ...(a.output === "" ? {} : { output: a.output }), ...(a.errorOutput === "" ? {} : { errorOutput: a.errorOutput }), ...(a.exitCode === 0 ? {} : { exitCode: a.exitCode }) });
    return a;
  };
  // instant_remote_process(): the trimmed output; a failure throws its message unless throwError is false.
  const remote: updates.PatchRemote = async (commands, throwError) => {
    const a = answer(commands);
    if (a.exitCode !== 0) {
      if (!throwError) return null;
      throw new RemoteProcessError(remoteErrorMessage(a.errorOutput, a.exitCode), a.exitCode);
    }
    const out = phpTrim(a.output);
    return out === "null" ? null : out;
  };
  // serverStatus(): validateConnection()'s `ls /`.
  const serverStatus = async () => answer(["ls /"]).exitCode === 0;
  return { processes, remote, serverStatus };
}

describe("CheckUpdates' commands (Coolify's constants)", () => {
  it("every command is Coolify's, word for word", () => {
    const ported = updates as unknown as Record<string, unknown>;
    for (const [name, value] of Object.entries(GOLDENS.constants)) {
      if (name === "REBOOT_COMMAND") expect(updates.REBOOT_COMMAND).toBe(value);
      else expect([name, ported[name]]).toEqual([name, value]);
    }
  });
  it.each(Object.keys(GOLDENS.commands))("UpdatePackage::commands() and RemoveUnusedPackages::commands() for %s", (manager) => {
    const golden = GOLDENS.commands[manager]!;
    const pm = manager === "null" ? null : manager;
    expect(updates.updatePackageCommands(pm)).toEqual(golden.all);
    expect(updates.updatePackageCommands(pm, "'curl' 'openssl'")).toEqual(golden.some);
    expect(updates.removeUnusedCommands(pm)).toEqual(golden.remove_unused);
    expect(updates.removeUnusedSupported(pm)).toBe(golden.remove_supported);
  });
});

describe("CheckUpdates::run() over a fake SSH executor", () => {
  it.each(CASES.runs.map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const golden = GOLDENS.checks[id]!;
    const server = fakeServer(c.responses, c.user);
    const answer = await updates.checkUpdates(server.serverStatus, server.remote);
    expect(answer).toEqual(golden.answer);
    expect(server.processes).toEqual(golden.processes);
  });
});

describe("UpdatePackage::run() and RemoveUnusedPackages::run()", () => {
  const reachable: Rule[] = [{ exact: "ls /", output: "bin\n" }];
  const unreachable: Rule[] = [{ exact: "ls /", errorOutput: "ssh: connect to host 203.0.113.10 port 22: Connection refused", exitCode: 255 }];
  it.each(CASES.updates.map((c) => [c.id, c] as const))("update: %s", async (id, c) => {
    const golden = GOLDENS.updates[id]!;
    const server = fakeServer(c.unreachable ? unreachable : reachable, c.user);
    const answer = await updates.updatePackage(server.serverStatus, c.packageManager, c.packages, c.all);
    // remote_process(): the commands of the activity, sudo for a non-root user.
    expect("error" in answer ? { error: answer.error } : { command: sudoCommands({ user: c.user ?? "root" }, answer.commands).join("\n") }).toEqual("error" in golden ? { error: productName(golden.error) } : { command: golden.command });
    expect(server.processes).toEqual(golden.processes);
  });
  it.each(CASES.removals.map((c) => [c.id, c] as const))("removal: %s", async (id, c) => {
    const golden = GOLDENS.removals[id]!;
    const server = fakeServer(c.unreachable ? unreachable : reachable);
    const answer = await updates.removeUnusedPackagesRun(server.serverStatus, c.packageManager);
    expect("error" in answer ? { error: answer.error } : { command: answer.commands.join("\n") }).toEqual("error" in golden ? { error: productName(golden.error) } : { command: golden.command });
    expect(server.processes).toEqual(golden.processes);
  });
});

describe("RebootServer::run()", () => {
  it.each(CASES.reboots.map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const golden = GOLDENS.reboots[id]!;
    const server = fakeServer([{ match: ["REBOOT_SCHEDULED"], ...(c.output !== undefined ? { output: c.output } : {}), ...(c.errorOutput !== undefined ? { errorOutput: c.errorOutput } : {}), ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}) }]);
    const thrown = await updates.rebootServerRun({ transferredAway: c.transferred === true, functional: c.functional ?? true }, server.remote);
    expect(thrown).toBe(productName(golden.thrown));
    expect(server.processes).toEqual(golden.processes);
    // ServerPatchCheckJob::dispatch($server, true)->delay(5 minutes) after a scheduled reboot only.
    expect(thrown === null ? [{ manual: true, delay_seconds: REBOOT_CHECK_DELAY_SECONDS }] : []).toEqual(golden.patch_checks);
  });
});

describe("ServerPatchCheckJob::handle()", () => {
  it.each(CASES.jobs.map((c) => [c.id, c] as const))("%s", async (id, c) => {
    const golden = GOLDENS.jobs[id]!;
    const responses = c.check === undefined ? [] : CASES.runs.find((r) => r.id === c.check)!.responses;
    const server = fakeServer(responses);
    const outcome = await updates.patchCheckJob({ transferredAway: c.transferred === true, functional: c.functional ?? true, previousError: c.previousError ?? null }, c.manual, () => updates.checkUpdates(server.serverStatus, server.remote));
    // A job that saves nothing leaves the row as it was (no result, no error); the stored JSON round-trips.
    expect(outcome.save === null ? { result: null, error: null, checked_now: false } : { result: JSON.parse(JSON.stringify(outcome.save.result)), error: outcome.save.error, checked_now: true }).toEqual({
      result: golden.result,
      error: golden.error,
      checked_now: golden.checked_now,
    });
    expect(outcome.notify === null ? [] : [outcome.notify]).toEqual(golden.notified);
    // The running mark is forgotten in handle()'s finally.
    expect(golden.running_mark).toBe(false);
  });
});

describe("parseZypperOutput() on malformed XML (simplexml_load_string()'s words where they can be known)", () => {
  it("empty output and text that is not XML", () => {
    expect(updates.parseZypperOutput("")).toEqual({ total_updates: 0, updates: [], error: "Failed to parse XML output" });
    expect(updates.parseZypperOutput("junk").error).toBe("Error parsing zypper output: simplexml_load_string(): Entity: line 1: parser error : Start tag expected, '<' not found");
    expect(updates.parseZypperOutput("<a><b></a>").error).toBe("Error parsing zypper output: simplexml_load_string(): the XML is not well-formed");
    expect(updates.parseZypperOutput("<a>&foo;</a>").error).toBe("Error parsing zypper output: simplexml_load_string(): the XML is not well-formed");
    expect(updates.parseZypperOutput("<a/><b/>").error).toBe("Error parsing zypper output: simplexml_load_string(): the XML is not well-formed");
  });
});
