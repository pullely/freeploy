// Derived from coollabsio/coolify@91b7e3e:app/Services/ProxyPortParser.php (fromConfiguration, hostAddressesByPort,
// publishesOnlyUncheckedPorts and what they call) and app/Actions/Proxy/SaveProxyConfiguration.php
// (ensureDefaultContainerName) (Apache-2.0), modified.
//
// The checks of a proxy's compose file (DP-90, moved here from api-v1/proxy-configuration.ts by DP-129 so that the
// proxy's steps in servers/proxy.ts use them without the API's modules): ProxyPortParser's checks of the traefik and
// caddy services' published ports — the Compose file read as Symfony's Yaml::parse() with PARSE_CUSTOM_TAGS reads it —
// and the proxy's container_name.
import { PhpArray, type PhpValue } from "../compose/php.js";
import { parseYamlWithCustomTags, TaggedValue, YamlParseError } from "../compose/yaml.js";
import { isIpv4, isIpv6, normalizeIpAddress } from "./ip.js";

// ── ProxyPortParser ─────────────────────────────────────────────────────────

/** InvalidArgumentException */
class InvalidPorts extends Error {}

const INVALID = "Proxy ports must use Docker Compose port syntax with ports from 1 through 65535.";
const VARIABLE = /\$(?:\{[A-Za-z_][A-Za-z0-9_]*(?::?[-?+][^${}]*)?\}|[A-Za-z_][A-Za-z0-9_]*)/;
const VARIABLE_ALL = new RegExp(VARIABLE.source, "g");
const DEFAULT_ALL = /\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^${}]*)\}/g;
const SAFE_REMAINDER = /^[0-9A-Za-z.:[\]/-]*$/;

const invalid = (): never => {
  throw new InvalidPorts(INVALID);
};
const isInt = (v: unknown): v is number | bigint => (typeof v === "number" && Number.isInteger(v)) || typeof v === "bigint";
const isArray = (v: unknown): v is PhpArray => v instanceof PhpArray;

/** withoutTags() */
function withoutTags(v: PhpValue | TaggedValue): PhpValue {
  if (v instanceof TaggedValue) return withoutTags(v.value);
  if (isArray(v)) {
    const out = new PhpArray();
    for (const [k, x] of v) out.set(k, withoutTags(x as PhpValue | TaggedValue));
    return out;
  }
  return v;
}

/** data_get($array, 'a.b.c'): null when a segment is not there. */
function dataGet(v: PhpValue | TaggedValue | undefined, path: string): PhpValue | TaggedValue | null {
  let cur: PhpValue | TaggedValue | undefined = v;
  for (const seg of path.split(".")) {
    if (!isArray(cur) || !cur.has(seg)) return null;
    cur = cur.get(seg) as PhpValue | TaggedValue;
  }
  return cur ?? null;
}

const containsVariable = (v: string): boolean => VARIABLE.test(v);

function resolveDefaults(value: string): string | null {
  if (!SAFE_REMAINDER.test(value.replace(VARIABLE_ALL, ""))) invalid();
  const resolved = value.replace(DEFAULT_ALL, (_all, d: string) => d);
  return containsVariable(resolved) ? null : resolved;
}

function portNumber(port: unknown): number {
  if (isInt(port)) {
    if (port < 1 || port > 65535) invalid();
    return Number(port);
  }
  if (typeof port !== "string" || !/^\d+$/.test(port)) return invalid();
  const n = Number(port);
  if (n < 1 || n > 65535) invalid();
  return n;
}

function portOrRange(value: unknown): number | null {
  if (typeof value === "string") {
    const range = /^(\d+)-(\d+)$/.exec(value);
    if (range) {
      if (portNumber(range[1]) > portNumber(range[2])) invalid();
      return null;
    }
  }
  return portNumber(value);
}

function hostPort(host: string, container: string): number | null {
  portOrRange(container);
  return host === "" ? null : portOrRange(host);
}

function validateProtocol(protocol: unknown): void {
  // Docker Compose accepts the protocol in any letter case.
  if (protocol !== null && protocol !== undefined && (typeof protocol !== "string" || !["tcp", "udp", "sctp"].includes(protocol.toLowerCase()))) invalid();
}

/** filter_var($hostIp, FILTER_VALIDATE_IP) */
function validateHostIp(hostIp: unknown): void {
  if (typeof hostIp !== "string" || !(isIpv4(hostIp) || isIpv6(hostIp))) invalid();
}

/** resolveLongSyntaxVariables(): whether a variable stays unresolved; the port's fields resolved in place. */
function resolveLongSyntaxVariables(port: PhpArray): boolean {
  let unresolved = false;
  const validators: Array<[string, (v: string) => void]> = [
    ["target", (v) => void portOrRange(v)],
    ["published", (v) => void portOrRange(v)],
    ["host_ip", validateHostIp],
    ["protocol", validateProtocol],
  ];
  for (const [field, validate] of validators) {
    const value = port.get(field) ?? null;
    if (typeof value !== "string" || !containsVariable(value)) continue;
    const resolved = resolveDefaults(value);
    if (resolved !== null) {
      try {
        validate(resolved);
        port.set(field, resolved);
        continue;
      } catch (e) {
        if (!(e instanceof InvalidPorts)) throw e;
        // The variable may be set to a valid value when Docker Compose starts the proxy.
      }
    }
    unresolved = true;
    if (field === "target" || field === "published") port.set(field, 1);
    else port.delete(field);
  }
  return unresolved;
}

/** publishedPort(): throws for a port Docker Compose would refuse; `out.hostIp` is the entry's host IP, or null. */
function publishedPort(configured: PhpValue, out: { hostIp: string | null } = { hostIp: null }): number | null {
  out.hostIp = null;
  if (typeof configured === "string" && containsVariable(configured)) {
    const resolved = resolveDefaults(configured);
    if (resolved === null) return null;
    try {
      return publishedPort(resolved, out);
    } catch (e) {
      if (e instanceof InvalidPorts) return null;
      throw e;
    }
  }
  if (isArray(configured)) {
    if (configured.isList() || !configured.has("target")) invalid();
    const port = configured.clone();
    const unresolved = resolveLongSyntaxVariables(port);
    validateProtocol(port.get("protocol") ?? null);
    if (port.has("host_ip")) {
      validateHostIp(port.get("host_ip"));
      out.hostIp = port.get("host_ip") as string;
    }
    const target = portNumber(port.get("target"));
    const published = port.has("published") ? portOrRange(port.get("published")) : target;
    return unresolved ? null : published;
  }
  if (!isInt(configured) && typeof configured !== "string") return invalid();
  if (isInt(configured)) return portNumber(configured);
  let definition = configured;
  const slash = definition.lastIndexOf("/");
  if (slash !== -1) {
    validateProtocol(definition.slice(slash + 1));
    definition = definition.slice(0, slash);
  }
  // [HOST_IP:][HOST_PORT:]CONTAINER_PORT, where each port may be a range and an empty HOST_PORT after a host IP means a random host port.
  if (definition.startsWith("[")) {
    const m = /^\[([^\]]+)]:([^:]*):([^:]+)$/.exec(definition);
    if (!m) return invalid();
    validateHostIp(m[1]);
    out.hostIp = m[1]!;
    return hostPort(m[2]!, m[3]!);
  }
  const parts = definition.split(":");
  if (parts.length > 3 || (parts.length > 1 && parts[0] === "")) invalid();
  if (parts.length === 3) {
    out.hostIp = parts.shift()!;
    validateHostIp(out.hostIp);
  }
  return parts.length === 1 ? portOrRange(parts[0]) : hostPort(parts[0]!, parts[1]!);
}

/** InvalidArgumentException of ProxyPortParser: its message is the one Coolify shows. */
export class ProxyPortsInvalid extends Error {}

/** configuredPorts(): the traefik and caddy services' ports. Throws ProxyPortsInvalid. */
function configuredPorts(configuration: string): PhpValue[] {
  let parsed: PhpValue;
  try {
    parsed = withoutTags(parseYamlWithCustomTags(configuration));
  } catch (e) {
    if (e instanceof YamlParseError) throw new ProxyPortsInvalid("The proxy configuration must contain valid YAML.");
    throw e;
  }
  if (!isArray(parsed)) return [];
  const ports: PhpValue[] = [];
  for (const service of ["traefik", "caddy"]) {
    const configured = dataGet(parsed, `services.${service}.ports`);
    if (configured === null) continue;
    if (!isArray(configured) || !configured.isList()) throw new ProxyPortsInvalid(INVALID);
    ports.push(...(configured as PhpArray).values());
  }
  return ports;
}

/**
 * ProxyPortParser::hostAddressesByPort(): each fixed host port with its host addresses, null when it is published on
 * all addresses (no host IP, 0.0.0.0 or ::). Throws ProxyPortsInvalid with Coolify's message.
 */
export function proxyHostAddressesByPort(configuration: string): Map<number, string[] | null> {
  const addresses = new Map<number, string[] | null>();
  try {
    for (const configured of configuredPorts(configuration)) {
      const out = { hostIp: null as string | null };
      const port = publishedPort(configured, out);
      if (port === null) continue;
      // inet_ntop(inet_pton($hostIp))
      const hostIp = out.hostIp === null ? null : normalizeIpAddress(out.hostIp);
      if (hostIp === null || hostIp === "0.0.0.0" || hostIp === "::") addresses.set(port, null);
      else if (!addresses.has(port)) addresses.set(port, [hostIp]);
      else {
        const list = addresses.get(port);
        if (list && !list.includes(hostIp)) list.push(hostIp);
      }
    }
  } catch (e) {
    if (e instanceof InvalidPorts) throw new ProxyPortsInvalid(e.message);
    throw e;
  }
  return addresses;
}

/** ProxyPortParser::publishesOnlyUncheckedPorts(): ports, none of them a fixed host port (every one a variable, say). */
export function publishesOnlyUncheckedPorts(configuration: string): boolean {
  return configuredPorts(configuration).length > 0 && proxyHostAddressesByPort(configuration).size === 0;
}

/** ProxyPortParser::fromConfiguration(): the configuration's message when Coolify refuses it, else null. */
export function proxyPortsError(configuration: string): string | null {
  try {
    proxyHostAddressesByPort(configuration);
    return null;
  } catch (e) {
    if (e instanceof ProxyPortsInvalid) return e.message;
    throw e;
  }
}

/** ensureDefaultContainerName(): the traefik or caddy service must be named coolify-proxy. */
export function containerNameError(configuration: string): string | null {
  const services = dataGet(parseYamlWithCustomTags(configuration), "services");
  for (const service of ["traefik", "caddy"]) {
    if (!isArray(services) || !services.has(service)) continue;
    let name = dataGet(services, `${service}.container_name`);
    if (name instanceof TaggedValue) name = name.value;
    if (name !== "coolify-proxy") return `The ${service} container_name must be coolify-proxy. Freeploy uses this name to manage the proxy.`;
  }
  return null;
}
