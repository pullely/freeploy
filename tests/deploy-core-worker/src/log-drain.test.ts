// DP-179: StartLogDrain held to Coolify's own PHP (fixtures/log-drains/goldens.json, emitted by emit.php): the batch
// for New Relic, Axiom and a custom configuration, the networks of the services that join theirs, a non-root SSH user,
// CloudWatch and none, and the refusals of a custom configuration; and checkLogDrainContainer's decision.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fluentBitValue, LOG_DRAIN_CONFIG_VERSION_LABEL, LogDrainError, logDrainNeedsStart, startLogDrainPlan, STOP_LOG_DRAIN_COMMAND, type LogDrainInput } from "@deploy-core-worker/servers/log-drain";
import { sudoCommands } from "@deploy-core-worker/executor";
import { dispatchLogDrain, logDrainInstanceId } from "@deploy-core-worker/servers/log-drain-job";

const here = dirname(fileURLToPath(import.meta.url));
interface Case {
  server: { name: string; user: string };
  settings: Record<string, unknown>;
  services: Array<{ network: string; connect: boolean }>;
  batches: string[];
  answer?: string;
  error?: string;
}
const GOLDENS = JSON.parse(readFileSync(resolve(here, "../fixtures/log-drains/goldens.json"), "utf8")) as { cases: Record<string, Case> };

function input(c: Case): LogDrainInput {
  return {
    serverName: c.server.name,
    is_logdrain_newrelic_enabled: false,
    is_logdrain_axiom_enabled: false,
    is_logdrain_custom_enabled: false,
    is_logdrain_cloudwatch_enabled: false,
    logdrain_newrelic_license_key: null,
    logdrain_newrelic_base_uri: null,
    logdrain_axiom_dataset_name: null,
    logdrain_axiom_api_key: null,
    logdrain_axiom_domain: null,
    logdrain_custom_config: null,
    logdrain_custom_config_parser: null,
    ...(c.settings as Partial<LogDrainInput>),
    serviceNetworks: c.services.filter((s) => s.connect).map((s) => s.network),
  };
}

describe("StartLogDrain (goldens)", () => {
  for (const [id, c] of Object.entries(GOLDENS.cases)) {
    it(`${id}: what Coolify runs or answers`, () => {
      if (c.error !== undefined) {
        expect(() => startLogDrainPlan(input(c))).toThrow(LogDrainError);
        expect(() => startLogDrainPlan(input(c))).toThrow(c.error);
        expect(c.batches).toEqual([]);
        return;
      }
      const plan = startLogDrainPlan(input(c));
      if (plan.kind === "start") {
        expect(c.answer).toBe("");
        expect([sudoCommands({ user: c.server.user }, plan.commands).join("\n")]).toEqual(c.batches);
      } else {
        expect(plan.message).toBe(c.answer);
        // CloudWatch is StopLogDrain's one command; none runs nothing.
        expect(c.batches).toEqual(plan.kind === "stop" ? [STOP_LOG_DRAIN_COMMAND] : []);
      }
    });
  }

  it("the server's name as one Fluent Bit token", () => {
    expect(fluentBitValue("  prod server\t1\n")).toBe("prod-server-1");
  });
});

describe("the API's dispatch (a log-drain Workflow instance)", () => {
  it("starts while a drain is on, stops otherwise; one per server, action and minute", async () => {
    const at = new Date("2026-12-01T10:00:30Z");
    const created: Array<{ id: string; params: unknown }> = [];
    const workflow = { create: async (o: { id: string; params: unknown }) => void created.push(o) };
    const off = { is_logdrain_newrelic_enabled: false, is_logdrain_axiom_enabled: false, is_logdrain_custom_enabled: false, is_logdrain_cloudwatch_enabled: false };
    expect(await dispatchLogDrain(workflow, "srv-1", "org", "5", { ...off, is_logdrain_axiom_enabled: true }, at)).toBe(true);
    expect(await dispatchLogDrain(workflow, "srv-1", "org", "5", off, at)).toBe(true);
    expect(created).toEqual([
      { id: logDrainInstanceId("srv-1", "start", at), params: { kind: "log-drain", orgId: "org", serverId: "5", action: "start" } },
      { id: logDrainInstanceId("srv-1", "stop", at), params: { kind: "log-drain", orgId: "org", serverId: "5", action: "stop" } },
    ]);
    expect(await dispatchLogDrain(undefined, "srv-1", "org", "5", off, at)).toBe(false);
  });
});

describe("checkLogDrainContainer's decision", () => {
  const on = { is_logdrain_newrelic_enabled: true, is_logdrain_axiom_enabled: false, is_logdrain_custom_enabled: false, is_logdrain_cloudwatch_enabled: false };
  const current = { [LOG_DRAIN_CONFIG_VERSION_LABEL]: "4" };
  it("starts a missing, stopped or outdated drain while a Fluent Bit drain is on", () => {
    expect(logDrainNeedsStart(on, null)).toBe("missing");
    expect(logDrainNeedsStart(on, { state: { Status: "exited" }, labels: current })).toBe("stopped");
    expect(logDrainNeedsStart(on, { state: { Status: "running" }, labels: { [LOG_DRAIN_CONFIG_VERSION_LABEL]: "3" } })).toBe("outdated");
    expect(logDrainNeedsStart(on, { state: { Status: "running" }, labels: current })).toBeNull();
    expect(logDrainNeedsStart({ ...on, is_logdrain_newrelic_enabled: false, is_logdrain_cloudwatch_enabled: true }, null)).toBeNull();
  });
});
