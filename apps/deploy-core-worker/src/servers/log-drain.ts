// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/{StartLogDrain,StopLogDrain}.php, app/Jobs/ServerCheckJob.php
// (checkLogDrainContainer), app/Models/Server.php (isLogDrainEnabled, isFluentBitLogDrainEnabled) and
// app/Models/ServerSetting.php (DEFAULT_AXIOM_DOMAIN) (Apache-2.0), modified.
//
// DP-179: starting a log drain. Pure: StartLogDrain's type, its Fluent Bit files (fluent-bit.conf, parsers.conf, the
// Compose file, the README, the .env with the provider's keys) and the batch that writes them under
// /data/coolify/log-drains and runs coolify-log-drain, then joins the networks of the server's services that connect to
// their destination's network. The keys travel only in that batch (base64, on the remote shell's stdin); none is
// logged or answered. CloudWatch is StopLogDrain (Docker's awslogs driver ships the logs), as DP-151 runs it.
import { escapeshellarg } from "../deployments/php.js";
import { fluentBitConfigError } from "./settings-validation.js";

/** StartLogDrain::CONFIG_VERSION and its label. */
export const LOG_DRAIN_CONFIG_VERSION = "4";
export const LOG_DRAIN_CONFIG_VERSION_LABEL = "coolify.logDrainConfigVersion";
export const LOG_DRAIN_CONTAINER = "coolify-log-drain";
/** StopLogDrain's command. */
export const STOP_LOG_DRAIN_COMMAND = "docker rm -f coolify-log-drain";
/** ServerSetting::DEFAULT_AXIOM_DOMAIN */
export const DEFAULT_AXIOM_DOMAIN = "us-east-1.aws.edge.axiom.co";

export type LogDrainType = "newrelic" | "axiom" | "custom" | "cloudwatch" | "none";

/** The enabled flags. */
export interface LogDrainFlags {
  is_logdrain_newrelic_enabled: boolean;
  is_logdrain_axiom_enabled: boolean;
  is_logdrain_custom_enabled: boolean;
  is_logdrain_cloudwatch_enabled: boolean;
}

/** StartLogDrain::handle()'s type: the first enabled of New Relic, Axiom, custom, CloudWatch. */
export function logDrainType(s: LogDrainFlags): LogDrainType {
  if (s.is_logdrain_newrelic_enabled) return "newrelic";
  if (s.is_logdrain_axiom_enabled) return "axiom";
  if (s.is_logdrain_custom_enabled) return "custom";
  if (s.is_logdrain_cloudwatch_enabled) return "cloudwatch";
  return "none";
}

/** Server::isLogDrainEnabled() */
export const isLogDrainEnabled = (s: LogDrainFlags): boolean => logDrainType(s) !== "none";
/** Server::isFluentBitLogDrainEnabled() */
export const isFluentBitLogDrainEnabled = (s: LogDrainFlags): boolean => Boolean(s.is_logdrain_newrelic_enabled || s.is_logdrain_axiom_enabled || s.is_logdrain_custom_enabled);

/** What StartLogDrain reads; the keys and the custom configuration decrypted. */
export interface LogDrainInput extends LogDrainFlags {
  serverName: string;
  logdrain_newrelic_license_key: string | null;
  logdrain_newrelic_base_uri: string | null;
  logdrain_axiom_dataset_name: string | null;
  logdrain_axiom_api_key: string | null;
  logdrain_axiom_domain: string | null;
  logdrain_custom_config: string | null;
  logdrain_custom_config_parser: string | null;
  /** logDrainNetworkConnectCommands(): the destination networks of the server's services that connect to them. */
  serviceNetworks: string[];
}

/** StartLogDrain's exception (handleError() rethrows it): the message is Coolify's. */
export class LogDrainError extends Error {}

/** What StartLogDrain answers without a batch, or the batch. */
export type LogDrainPlan = { kind: "stop"; message: string } | { kind: "none"; message: string } | { kind: "start"; type: "newrelic" | "axiom" | "custom"; commands: string[] };

/** fluentBitValue(): one token, whitespace and control characters as dashes. */
export const fluentBitValue = (value: string): string => value.trim().replace(/[\s\x00-\x1F\x7F]+/g, "-");

const enc = new TextEncoder();
const base64 = (text: string): string => {
  let binary = "";
  for (const b of enc.encode(text)) binary += String.fromCharCode(b);
  return btoa(binary);
};

const HEADER = `
[SERVICE]
    Flush     5
    Daemon    off
    Log_Level warn
    Parsers_File  parsers.conf
[INPUT]
    Name              forward
    Buffer_Chunk_Size 1M
    Buffer_Max_Size   6M
[FILTER]
    Name grep
    Match *
    Exclude log ^127\\.0\\.0\\.1\\s
`;

function coolifyFieldsFilter(serverName: string): string {
  return `[FILTER]
    Name                modify
    Match               *
    Set                 coolify.server_name ${fluentBitValue(serverName)}
    Rename              COOLIFY_APP_NAME coolify.app_name
    Rename              COOLIFY_PROJECT_NAME coolify.project_name
    Rename              COOLIFY_SERVER_IP coolify.server_ip
    Rename              COOLIFY_ENVIRONMENT_NAME coolify.environment_name
    Rename              coolify.resourceName coolify.app_name
    Rename              coolify.projectName coolify.project_name
    Rename              coolify.environmentName coolify.environment_name
    Rename              coolify.serviceName coolify.service_name
    Remove              coolify.resourceName
    Remove              coolify.projectName
    Remove              coolify.environmentName
`;
}

const NEWRELIC_OUTPUT = `[OUTPUT]
    Name nrlogs
    Match *
    license_key \${LICENSE_KEY}
    # https://log-api.eu.newrelic.com/log/v1 - EU
    # https://log-api.newrelic.com/log/v1 - US
    base_uri \${BASE_URI}
`;

const AXIOM_OUTPUT = `[OUTPUT]
    Name            http
    Match           *
    Host            \${AXIOM_DOMAIN}
    Port            443
    URI             /v1/ingest/\${AXIOM_DATASET_NAME}
    # Authorization Bearer should be an API token
    Header Authorization Bearer \${AXIOM_API_KEY}
    compress gzip
    format json
    json_date_key _time
    json_date_format iso8601
    tls On
`;

const DEFAULT_PARSERS = `
[PARSER]
    Name        empty_line_skipper
    Format      regex
    Regex       /^(?!\\s*$).+/
`;

const COMPOSE = `
services:
  coolify-log-drain:
    image: cr.fluentbit.io/fluent/fluent-bit:5.1
    container_name: coolify-log-drain
    command: -c /fluent-bit.conf
    env_file:
      - .env
    volumes:
      - ./fluent-bit.conf:/fluent-bit.conf:ro
      - ./parsers.conf:/parsers.conf:ro
      - ./files:/files:ro
    ports:
      - 127.0.0.1:24224:24224
    labels:
      - coolify.managed=true
      - ${LOG_DRAIN_CONFIG_VERSION_LABEL}=${LOG_DRAIN_CONFIG_VERSION}
    restart: unless-stopped
`;

const README = (provider: string) => `# ${provider} Log Drain
This log drain is based on [Fluent Bit](https://fluentbit.io/).

Files:
- \`fluent-bit.conf\` - configuration file for Fluent Bit
- \`docker-compose.yml\` - docker-compose file to run Fluent Bit
- \`.env\` - environment variables for Fluent Bit
- \`files/\` - your own files, such as credentials or certificates. Coolify does not overwrite them. Fluent Bit reads them at \`/files\`.
`;

/** StartLogDrain::handle() as a plan (as root: the SSH session adds sudo for a non-root user). Throws LogDrainError. */
export function startLogDrainPlan(i: LogDrainInput): LogDrainPlan {
  const type = logDrainType(i);
  if (type === "cloudwatch") return { kind: "stop", message: "Amazon CloudWatch Logs uses the built-in Docker awslogs driver." };
  if (type === "none") return { kind: "none", message: "No log drain is enabled." };
  const fields = coolifyFieldsFilter(i.serverName);
  let config: string;
  if (type === "newrelic") config = base64(`${HEADER}${fields}${NEWRELIC_OUTPUT}`);
  else if (type === "axiom") config = base64(`${HEADER}${fields}${AXIOM_OUTPUT}`);
  else {
    const configError = fluentBitConfigError(i.logdrain_custom_config ?? "");
    if (configError !== null) throw new LogDrainError(`Custom log drain config is not allowed: ${configError}`);
    const parsersError = fluentBitConfigError(i.logdrain_custom_config_parser ?? "", true);
    if (parsersError !== null) throw new LogDrainError(`Custom log drain parser config is not allowed: ${parsersError}`);
    config = base64(i.logdrain_custom_config ?? "");
  }
  const parsers = type === "custom" ? base64(i.logdrain_custom_config_parser ?? "") : base64(DEFAULT_PARSERS);
  const provider = type === "newrelic" ? "New Relic" : type === "axiom" ? "Axiom" : "Custom";
  const configPath = "/data/coolify/log-drains";
  const composePath = `${configPath}/docker-compose.yml`;
  let env: string;
  if (type === "newrelic") env = `LICENSE_KEY=${i.logdrain_newrelic_license_key ?? ""}\nBASE_URI=${i.logdrain_newrelic_base_uri ?? ""}\n`;
  else if (type === "axiom") {
    const domain = (i.logdrain_axiom_domain ?? "").trim() || DEFAULT_AXIOM_DOMAIN;
    env = `AXIOM_DOMAIN=${domain}\nAXIOM_DATASET_NAME=${i.logdrain_axiom_dataset_name ?? ""}\nAXIOM_API_KEY=${i.logdrain_axiom_api_key ?? ""}\n`;
  } else env = "";
  const networks = [...new Set(i.serviceNetworks.filter((n) => n !== ""))];
  return {
    kind: "start",
    type,
    commands: [
      "echo 'Saving configuration'",
      `mkdir -p ${configPath}`,
      `mkdir -p ${configPath}/files`,
      `chmod 700 ${configPath}/files`,
      `echo '${parsers}' | base64 -d | tee ${configPath}/parsers.conf > /dev/null`,
      `echo '${config}' | base64 -d | tee ${configPath}/fluent-bit.conf > /dev/null`,
      `echo '${base64(COMPOSE)}' | base64 -d | tee ${composePath} > /dev/null`,
      `echo '${base64(README(provider))}' | base64 -d | tee ${configPath}/README.md > /dev/null`,
      `echo '${base64(env)}' | base64 -d | tee ${configPath}/.env > /dev/null`,
      "echo 'Pulling Fluent Bit'",
      `docker compose -f ${composePath} pull --quiet --ignore-pull-failures`,
      "echo 'Starting Fluent Bit'",
      "docker rm -f coolify-log-drain >/dev/null 2>&1 || true",
      `docker compose -f ${composePath} up -d`,
      // logDrainNetworkConnectCommands(): only while a Fluent Bit drain is on (it is, here).
      ...networks.map((n) => `docker network connect ${escapeshellarg(n)} coolify-log-drain >/dev/null 2>&1 || true`),
    ],
  };
}

/**
 * ServerCheckJob::checkLogDrainContainer(): with a Fluent Bit drain on, start it again when coolify-log-drain is missing,
 * not running, or was made with older files (its config version label). Coolify's claimOutdatedRefresh() lets one
 * restart through every 10 minutes; Freeploy's restart writes the label, so the next check finds it current.
 */
export function logDrainNeedsStart(flags: LogDrainFlags, container: { state: { Status?: unknown }; labels: Record<string, unknown> } | null): "missing" | "stopped" | "outdated" | null {
  if (!isFluentBitLogDrainEnabled(flags)) return null;
  if (!container) return "missing";
  if (String(container.state?.Status ?? "") !== "running") return "stopped";
  return String(container.labels[LOG_DRAIN_CONFIG_VERSION_LABEL] ?? "") === LOG_DRAIN_CONFIG_VERSION ? null : "outdated";
}
