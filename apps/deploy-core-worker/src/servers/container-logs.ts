// Derived from coollabsio/coolify@91b7e3e:bootstrap/helpers/docker.php (containersOwnedBy, getCurrentServiceContainerStatus,
// getCurrentDatabaseContainerStatus, getCurrentServiceSubContainerStatus, filterServiceSubContainersByName,
// format_docker_labels_to_json, normalizeLogLines, parseLogTimestampFlag, buildContainerLogsCommand, getContainerLogs,
// getContainerStatus), bootstrap/helpers/shared.php (removeAnsiColors, sanitizeLogsForExport), bootstrap/helpers/constants.php
// (DOCKER_LOGS_LOCAL_TIMEOUT) and app/Models/EnvironmentVariable.php (logRedactionSecretsFor) (Apache-2.0), modified.
//
// A resource's containers and their logs, read over the SSH executor (DP-159): what /api/v1's logs_by_uuid routes and the
// console's Logs page run with instant_remote_process(). The output is redacted with the resource's secrets before it
// leaves (sanitizeLogsForExport()); nothing read here is stored or logged.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { findSharedVariableForReference, listEnvironmentVariables, type DeployEnvironmentVariableResourceRow, type SharedVariableRefScope } from "@saas/db/deploy";
import { dockerPsByOwnerCommands } from "../helpers/docker.js";
import { redactSensitiveText, remoteCommandWithTimeout } from "../helpers/remote-process.js";
import { escapeshellarg } from "../deployments/php.js";
import { logRedactionSecretsFor, type LogRedactionSecrets, type RuntimeVariable } from "../deployments/runtime-env.js";
import { withoutEdgeLineBreaks } from "../environment-variables/env-format.js";
import { resolveRealValue, SHARED_VARIABLE_TYPES, sharedVariableReferences, type ResolvedSharedVariable, type SharedVariableType } from "../environment-variables/references.js";
import { columnCipher } from "../handlers/cloud-tokens.js";

/** instant_remote_process($commands, $server, $throwError, timeout: $timeout) */
export type ContainerRemote = (commands: string[], throwError?: boolean, timeout?: number) => Promise<string | null>;

/** A container as `docker ps --format '{{json .}}'` describes it. */
export type DockerContainer = Record<string, unknown>;

/** DOCKER_LOGS_LOCAL_TIMEOUT: the seconds getContainerLogs() waits for the batch. */
export const DOCKER_LOGS_LOCAL_TIMEOUT = 45;

/** format_docker_command_output_to_json(): one JSON document a line; nothing at all when a line is not JSON. */
export function dockerJsonLines(output: string | null): unknown[] {
  const out: unknown[] = [];
  for (const line of (output ?? "").split("\n")) {
    // ->reject(empty): "" and "0".
    if (line === "" || line === "0") continue;
    try {
      out.push(JSON.parse(line) as unknown);
    } catch {
      return [];
    }
  }
  return out;
}

const isObject = (v: unknown): v is DockerContainer => v !== null && typeof v === "object" && !Array.isArray(v);

/** containersOwnedBy(): the containers labelled for the resource (each once, by ID). */
export async function containersOwnedBy(remote: ContainerRemote, type: "application" | "service" | "database", uuid: string): Promise<DockerContainer[]> {
  const seen = new Set<unknown>();
  // ->filter()->unique('ID'): an empty array is dropped, and the first of each ID kept.
  return dockerJsonLines(await remote(dockerPsByOwnerCommands(type, uuid))).filter((c): c is DockerContainer => isObject(c) && Object.keys(c).length > 0 && !seen.has(c.ID) && Boolean(seen.add(c.ID)));
}

/** format_docker_labels_to_json() of a container's Labels: the first line's "k=v" pairs, split on ",". */
export function dockerLabels(raw: unknown): Map<string, string> {
  const labels = new Map<string, string>();
  if (isObject(raw)) {
    for (const [k, v] of Object.entries(raw)) labels.set(k, String(v));
    return labels;
  }
  const first = String(raw ?? "")
    .split("\n")
    .find((line) => line !== "" && line !== "0");
  for (const pair of (first ?? "").split(",")) {
    const at = pair.indexOf("=");
    if (at >= 0) labels.set(pair.slice(0, at), pair.slice(at + 1));
  }
  return labels;
}

/** filterServiceSubContainersByName(): the containers whose coolify.name label is $name. */
export function filterServiceSubContainersByName(containers: DockerContainer[], name: string): DockerContainer[] {
  return containers.filter((c) => dockerLabels(c.Labels ?? []).get("coolify.name") === name);
}

/** filter_var($v, FILTER_VALIDATE_INT): a decimal integer (surrounding whitespace allowed, no leading zeros), else null. */
function filterInt(v: string | null): number | null {
  if (v === null) return null;
  const t = v.replace(/^[ \t\n\r\v\f]+|[ \t\n\r\v\f]+$/g, "");
  if (!/^[+-]?(0|[1-9]\d*)$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

/** normalizeLogLines($request->query('lines')): 'all' (or -1) for every line, 100 when absent or invalid, at most 10000. */
export function normalizeLogLines(raw: string | null, fallback = 100, max = 10000): number | "all" {
  if (raw === "all") return "all";
  const lines = filterInt(raw);
  if (lines === -1) return "all";
  if (lines === null || lines < -1) return fallback;
  return Math.min(lines, max);
}

/** parseLogTimestampFlag(): FILTER_VALIDATE_BOOLEAN with FILTER_NULL_ON_FAILURE, false otherwise. */
export function parseLogTimestampFlag(raw: string | null): boolean {
  return raw !== null && ["1", "true", "on", "yes"].includes(raw.trim().toLowerCase());
}

/** buildContainerLogsCommand() */
export function buildContainerLogsCommand(isSwarm: boolean, containerId: string, lines: number | "all" = 100, showTimestamps = false): string {
  let command = isSwarm ? `docker service logs -n ${lines}` : `docker logs -n ${lines}`;
  if (showTimestamps) command += " --timestamps";
  return remoteCommandWithTimeout(`${command} ${escapeshellarg(containerId)}`, 30) + " 2>&1";
}

/** removeAnsiColors() */
export const removeAnsiColors = (text: string): string => text.replace(/\x1b\[[A-Za-z0-9];?[0-9]*m?/g, "");

/** getContainerLogs(): the output of `docker logs` without its colours (it throws as instant_remote_process does). */
export async function getContainerLogs(remote: ContainerRemote, isSwarm: boolean, containerId: string, lines: number | "all" = 100, showTimestamps = false): Promise<string> {
  return removeAnsiColors((await remote([buildContainerLogsCommand(isSwarm, containerId, lines, showTimestamps)], true, DOCKER_LOGS_LOCAL_TIMEOUT)) ?? "");
}

/** buildContainerStatusCommand() */
export function containerStatusCommand(isSwarm: boolean, container: string): string {
  if (isSwarm) return remoteCommandWithTimeout("docker service ls --filter " + escapeshellarg(`name=${container}`) + " --format '{{json .}}' ");
  return remoteCommandWithTimeout("docker inspect --format '{{json .}}' " + escapeshellarg(container));
}

/** getContainerStatus($server, $container, all_data: true): the container's data, or null where Coolify answers 'exited'. */
export async function containerData(remote: ContainerRemote, isSwarm: boolean, container: string): Promise<DockerContainer | null> {
  const output = await remote([containerStatusCommand(isSwarm, container)], false, 30);
  if (!output) return null;
  const first = dockerJsonLines(output)[0];
  // is_array(): a decoded object (or list); a scalar line is not one.
  return first !== undefined && first !== null && typeof first === "object" ? (first as DockerContainer) : null;
}

/** sanitizeLogsForExport($text, $secrets) */
export const sanitizeLogsForExport = (text: string, secrets: LogRedactionSecrets): string => redactSensitiveText(text, secrets.known, secrets.locked);

/**
 * EnvironmentVariable::logRedactionSecretsFor() of an application (with its preview variables when asked) or a service:
 * its variables decrypted with their shared references filled in, as a deployment reads them; locked ones (or ones that
 * reference a locked shared variable) always hidden, the others when the resource redacts every value in its logs.
 * `locked`: the resource's own secrets (an application's HTTPS credential).
 */
export async function resourceLogSecrets(
  tx: SqlExecutor,
  orgId: string,
  secret: string | undefined,
  type: "application" | "service",
  resource: Pick<DeployEnvironmentVariableResourceRow, "id" | "project_id" | "environment_id" | "server_id" | "redact_all_env_values_in_logs">,
  includePreview = false,
  locked: string[] = [],
): Promise<LogRedactionSecrets> {
  const cipher = columnCipher(tx, orgId, secret, "environment_variables.value");
  const sharedCipher = columnCipher(tx, orgId, secret, "shared_environment_variables.value");
  const scopes: Record<SharedVariableType, SharedVariableRefScope | null> = {
    team: { type: "team" },
    project: { type: "project", id: resource.project_id },
    environment: { type: "environment", id: resource.environment_id },
    server: resource.server_id === null ? null : { type: "server", id: resource.server_id },
  };
  const found = new Map<string, ResolvedSharedVariable | null>();
  const shared = async (type: string, key: string): Promise<ResolvedSharedVariable | null> => {
    const name = `${type}.${key}`;
    if (!found.has(name)) {
      const scope = (SHARED_VARIABLE_TYPES as readonly string[]).includes(type) ? scopes[type as SharedVariableType] : null;
      const row = scope ? await findSharedVariableForReference(tx, scope, key) : null;
      found.set(name, row ? { value: await sharedCipher.decrypt(row.value), isShownOnce: row.is_shown_once } : null);
    }
    return found.get(name) ?? null;
  };
  const rows = [...(await listEnvironmentVariables(tx, type, resource.id, false)), ...(includePreview ? await listEnvironmentVariables(tx, type, resource.id, true) : [])];
  const variables: RuntimeVariable[] = [];
  for (const row of rows) {
    const value = row.value ? withoutEdgeLineBreaks(await cipher.decrypt(row.value)) : null;
    let referencesLocked = false;
    for (const reference of sharedVariableReferences(value)) if ((await shared(reference.type, reference.key))?.isShownOnce) referencesLocked = true;
    variables.push({
      key: row.key,
      value,
      realValue: resolveRealValue(value, { find: (t, k) => found.get(`${t}.${k}`) ?? null }),
      is_literal: row.is_literal,
      is_multiline: row.is_multiline,
      is_runtime: row.is_runtime,
      is_buildtime: row.is_buildtime,
      is_shown_once: row.is_shown_once,
      referencesLockedSharedVariable: referencesLocked,
    });
  }
  // redactsAllEnvValuesInLogs(): true unless switched off.
  const secrets = logRedactionSecretsFor(variables, resource.redact_all_env_values_in_logs !== false);
  return { known: secrets.known, locked: [...locked, ...secrets.locked] };
}
