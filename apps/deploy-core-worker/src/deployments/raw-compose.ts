// Derived from coollabsio/coolify@91b7e3e:app/Models/Application.php (oldRawParser) and bootstrap/helpers/shared.php
// (rawComposeBindMkdirCommand) (Apache-2.0), modified.
//
// DP-204: "Raw Compose Deployment" deploys the Compose file as written. Before the deployment writes it, the old raw
// parser adds Coolify's three labels to each service (coolify.managed, coolify.applicationUuid, coolify.type) and makes
// a directory on the server for each bind mount, so Docker does not make it as root on `up`.
import { PhpArray, phpString, type PhpValue } from "../compose/php.js";
import { dumpYaml, parseDockerComposeYaml } from "../compose/yaml.js";
import { replaceLocalSource } from "../services/compose-helpers.js";
import { validateShellSafePath } from "../applications/storage-paths.js";
import { escapeshellarg, phpTrim } from "./php.js";

/** An Exception of Coolify's raw parser: its message, and the PHP class it is thrown as. */
export class RawComposeError extends Error {
  constructor(
    message: string,
    readonly phpClass: "RuntimeException" | "Exception",
  ) {
    super(message);
  }
}

/** rawComposeBindMkdirCommand(): the `mkdir -p` of a bind mount's host path, or null for a path Compose fills in. */
export function rawComposeBindMkdirCommand(input: string): string | null {
  if (/[\x00-\x1F\x7F]/.test(input)) throw new RawComposeError("Invalid volume source: contains a control character.", "Exception");
  const source = phpTrim(input);
  if (source === "") throw new RawComposeError("Invalid volume source: path is empty.", "Exception");
  const isSimpleEnvVar = /^\$\{[a-zA-Z_][a-zA-Z0-9_]*\}$/.test(source);
  const isEnvVarWithPath = /^\$\{[a-zA-Z_][a-zA-Z0-9_]*\}(?:\/[\w.-]+)*\/?$/.test(source);
  if (isSimpleEnvVar || isEnvVarWithPath) return null;
  const withDefault = /^\$\{([a-zA-Z_][a-zA-Z0-9_]*):-([\s\S]*)\}$/.exec(source);
  try {
    if (withDefault) {
      validateShellSafePath(withDefault[2]!, "volume source");
      return null;
    }
    validateShellSafePath(source, "volume source");
  } catch (e) {
    throw new RawComposeError(e instanceof Error ? e.message : String(e), "Exception");
  }
  return `mkdir -p -- ${escapeshellarg(source)} > /dev/null 2>&1 || true`;
}

/** Collection::contains() of a scalar: loose equality with one of the values. */
const containsValue = (labels: PhpArray, value: string): boolean => labels.values().some((label) => typeof label === "string" && label === value);

/**
 * Application::oldRawParser(): the raw Compose file with the labels added (Yaml::dump($yaml, 10, 2)), and the
 * commands it runs on the server (instant_remote_process($commands, $server, false), also when there are none).
 */
export function oldRawParser(raw: string | null, workdir: string, applicationUuid: string): { yaml: string; commands: string[] } {
  let yaml: PhpValue;
  try {
    yaml = parseDockerComposeYaml(raw ?? "");
  } catch (e) {
    throw new RawComposeError(e instanceof Error ? e.message : String(e), "RuntimeException");
  }
  const commands: string[] = [];
  const given = yaml instanceof PhpArray ? yaml.get("services") : null;
  const services = new PhpArray();
  for (const [name, original] of given instanceof PhpArray ? given.entries() : []) {
    const service = original instanceof PhpArray ? original.clone() : original;
    const volumes = service instanceof PhpArray ? service.get("volumes") : undefined;
    for (const volume of volumes instanceof PhpArray ? volumes.values() : []) {
      let type: string | null = null;
      let source: string | null = null;
      if (typeof volume === "string") {
        const colon = volume.indexOf(":");
        source = colon === -1 ? volume : volume.slice(0, colon);
        if (source.startsWith("./") || source.startsWith("/") || source.startsWith("~")) type = "bind";
      } else if (volume instanceof PhpArray) {
        type = phpString(volume.get("type") ?? null);
        source = phpString(volume.get("source") ?? null);
      }
      if (type !== "bind" || source === null) continue;
      if (source === "/var/run/docker.sock" || source === "/tmp" || source === "/tmp/") continue;
      if (source.startsWith(".")) source = replaceLocalSource(source, workdir);
      const mkdir = rawComposeBindMkdirCommand(source);
      if (mkdir !== null) commands.push(mkdir);
    }
    if (service instanceof PhpArray) {
      const current = service.get("labels");
      const labels = current instanceof PhpArray ? current.clone() : current === undefined || current === null ? new PhpArray() : PhpArray.list([current]);
      if (!containsValue(labels, "coolify.managed")) labels.push("coolify.managed=true");
      if (!containsValue(labels, `coolify.applicationUuid=${applicationUuid}`)) labels.push(`coolify.applicationUuid=${applicationUuid}`);
      if (!containsValue(labels, "coolify.type")) labels.push("coolify.type=application");
      service.set("labels", labels);
    }
    services.set(name, service ?? null);
  }
  const out = yaml instanceof PhpArray ? yaml.clone() : new PhpArray();
  out.set("services", services);
  return { yaml: dumpYaml(out, 10, 2), commands };
}
