// Derived from coollabsio/coolify@91b7e3e:app/Actions/Proxy/GetTraefikCertificates.php (handle, contents,
// routingConfiguration), app/Services/TraefikAcmeService.php (certificates, decode, certificateId, expirationDate,
// deleteCertificates, hostnames, isInUse), app/Actions/Proxy/{DeleteTraefikCertificate,SaveTraefikAcmeFile,
// ListTraefikAcmeBackups,RestoreTraefikAcmeBackup,DeleteTraefikAcmeBackup}.php and
// app/Livewire/Server/Proxy/Certificates.php (loadTraefikCertificates) (Apache-2.0), modified.
//
// DP-303: the TLS certificates the proxy stores on the server, read over the SSH executor, as Server → Proxy → TLS
// Certificates lists them: Traefik's acme.json under the proxy's path (Server::proxyPath(), /data/coolify/proxy/,
// mounted as /traefik, where `--certificatesresolvers.letsencrypt.acme.storage=/traefik/acme.json` keeps it), and
// Freeploy's addition, Caddy's certificate store (the proxy's `{proxyPath}/data` is the container's /data, so
// /data/coolify/proxy/caddy/data/caddy/certificates/{issuer}/{domain}/{domain}.crt).
//
// Only the certificates' names, resolver or issuer, store and expiry leave this module: acme.json's private keys
// (each certificate's `key`, the account's `PrivateKey`) are never returned, and of Caddy's store only the `.crt`
// files are read on the server.
//
// DP-331: whether a route or a resource of the server still uses a certificate (`in_use`, GetTraefikCertificates::
// routingConfiguration() and TraefikAcmeService::hostnames()/isInUse()), deleting certificates (DeleteTraefikCertificate,
// SaveTraefikAcmeFile: the new acme.json uploaded, the old one kept as a backup), and the acme.json backups
// (ListTraefikAcmeBackups, RestoreTraefikAcmeBackup, DeleteTraefikAcmeBackup), all over the SSH executor.
import { children, readTlv } from "../keys/ssh-keys.js";
import { escapeshellarg } from "../deployments/php.js";
import { parseCertificate, readCertificatePem } from "../ssl/x509.js";

/** instant_remote_process($commands, $server, $throwError): the trimmed output, or null. */
export type CertificatesRemote = (commands: string[], throwError: boolean) => Promise<string | null>;

export interface ProxyCertificate {
  id: string;
  /** Traefik's certificate resolver, or Caddy's issuer directory. */
  resolver: string;
  main_domain: string;
  sans: string[];
  store: string | null;
  /** UTC, `Y-m-d H:i:s`; null when the certificate cannot be read. */
  expires_at: string | null;
}

/** GetTraefikCertificates::MAX_FILE_SIZE_BYTES */
export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;
const TOO_LARGE_MARKER = "__COOLIFY_ACME_FILE_TOO_LARGE__";
/** Freeploy's bound on Caddy's store: the certificates read, and each one's size. */
const CADDY_MAX_CERTIFICATES = 500;

export const PROXY_CERTIFICATES_MESSAGES = {
  tooLarge: "The Traefik ACME file exceeds the 10 MiB size limit.",
  unreadable: "The Traefik ACME file could not be read safely.",
  invalidJson: "The Traefik ACME file contains invalid JSON.",
} as const;

export class ProxyCertificatesError extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const rtrimSlash = (path: string): string => path.replace(/\/+$/, "");

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** gmdate('Y-m-d H:i:s') */
const gmdate = (d: Date): string => d.toISOString().replace("T", " ").slice(0, 19);

function base64Decode(text: string): string | null {
  const t = text.trim();
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(t) || t.length % 4 !== 0) return null;
  try {
    return atob(t);
  } catch {
    return null;
  }
}

/** subjectAltName's dNSName entries (GeneralName [2] IA5String). */
function dnsNames(extension: Uint8Array): string[] {
  try {
    const seq = readTlv(extension, 0);
    if (seq.tag !== 0x30) return [];
    return children(seq.body)
      .filter((n) => n.tag === 0x82)
      .map((n) => new TextDecoder().decode(n.body))
      .filter((n) => n !== "");
  } catch {
    return [];
  }
}

/** The first certificate of a PEM text: its expiry and DNS names; null when it is not one. */
function certificateOf(pem: string): { notAfter: Date | null; dns: string[] } | null {
  const der = readCertificatePem(pem);
  if (!der) return null;
  try {
    const c = parseCertificate(der);
    const san = c.extensions.find((e) => e.oid === "2.5.29.17");
    return { notAfter: c.notAfter, dns: san ? dnsNames(san.value) : [] };
  } catch {
    return null;
  }
}

/** TraefikAcmeService::expirationDate(): Traefik stores the PEM chain as base64; the first certificate's notAfter. */
function expirationDate(encoded: unknown): string | null {
  if (typeof encoded !== "string" || encoded === "") return null;
  const pem = base64Decode(encoded);
  const notAfter = pem === null ? null : certificateOf(pem)?.notAfter;
  return notAfter ? gmdate(notAfter) : null;
}

/** TraefikAcmeService::certificates(): every resolver's certificates with a main domain, without their keys. */
export async function traefikCertificates(contents: string): Promise<ProxyCertificate[]> {
  let data: unknown;
  try {
    data = JSON.parse(contents);
  } catch {
    throw new ProxyCertificatesError(PROXY_CERTIFICATES_MESSAGES.invalidJson);
  }
  if (data === null || typeof data !== "object") throw new ProxyCertificatesError(PROXY_CERTIFICATES_MESSAGES.invalidJson);
  const out: ProxyCertificate[] = [];
  for (const [resolver, resolverData] of Object.entries(data as Record<string, unknown>)) {
    if (!isObject(resolverData) || !Array.isArray(resolverData.Certificates)) continue;
    for (const certificate of resolverData.Certificates as unknown[]) {
      if (!isObject(certificate)) continue;
      const domain = isObject(certificate.domain) ? certificate.domain : {};
      const main = domain.main;
      if (typeof main !== "string" || main === "") continue;
      const sans = Array.isArray(domain.sans) ? (domain.sans as unknown[]).filter((d): d is string => typeof d === "string" && d !== "") : [];
      out.push({
        id: await sha256Hex(`${resolver}\0${JSON.stringify(certificate)}`),
        resolver,
        main_domain: main,
        sans,
        store: typeof certificate.Store === "string" ? certificate.Store : null,
        expires_at: expirationDate(certificate.certificate),
      });
    }
  }
  return out;
}

/** GetTraefikCertificates::contents(): acme.json under the proxy's path (base64, at most 10 MiB); null without one. */
export async function traefikAcmeContents(remote: CertificatesRemote, proxyPath: string): Promise<string | null> {
  const path = escapeshellarg(`${rtrimSlash(proxyPath)}/acme.json`);
  const script = `if [ ! -f ${path} ]; then exit 0; elif [ "$(wc -c < ${path})" -gt ${MAX_FILE_SIZE_BYTES} ]; then echo '${TOO_LARGE_MARKER}'; else head -c ${MAX_FILE_SIZE_BYTES + 1} ${path} | base64 | tr -d '\\n'; fi`;
  // Coolify reads it with throwError false; a failed read here is the page's error, not an empty list.
  const output = await remote([`sh -c ${escapeshellarg(script)}`], true);
  if (output === null || output.trim() === "") return null;
  if (output.trim() === TOO_LARGE_MARKER) throw new ProxyCertificatesError(PROXY_CERTIFICATES_MESSAGES.tooLarge);
  const contents = base64Decode(output);
  if (contents === null || contents.length > MAX_FILE_SIZE_BYTES) throw new ProxyCertificatesError(PROXY_CERTIFICATES_MESSAGES.unreadable);
  // atob() gives bytes; acme.json is UTF-8 text.
  return new TextDecoder().decode(Uint8Array.from(contents, (c) => c.charCodeAt(0)));
}

/** The shell script listing Caddy's certificates: each `.crt` file's path, a tab, its base64. Never a key file. */
export function caddyCertificatesScript(proxyPath: string): string {
  const dir = escapeshellarg(`${rtrimSlash(proxyPath)}/data/caddy/certificates`);
  return `[ -d ${dir} ] || exit 0; find ${dir} -type f -name '*.crt' -size -1024k 2>/dev/null | head -n ${CADDY_MAX_CERTIFICATES} | while IFS= read -r f; do printf '%s\\t' "$f"; base64 < "$f" | tr -d '\\n'; echo; done`;
}

/** Caddy's certificate store: one certificate a `{issuer}/{domain}/{domain}.crt` file. */
export async function caddyCertificates(remote: CertificatesRemote, proxyPath: string): Promise<ProxyCertificate[]> {
  const output = await remote([`sh -c ${escapeshellarg(caddyCertificatesScript(proxyPath))}`], true);
  const out: ProxyCertificate[] = [];
  for (const line of (output ?? "").split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const path = line.slice(0, tab);
    const parts = path.split("/");
    const domainDir = parts.at(-2) ?? "";
    const issuer = parts.at(-3) ?? "";
    const pem = base64Decode(line.slice(tab + 1));
    const cert = pem === null ? null : certificateOf(pem);
    // Caddy names a wildcard certificate's directory "wildcard_.example.com".
    const fallback = domainDir.replace(/^wildcard_\./, "*.");
    const main = cert?.dns[0] ?? fallback;
    if (main === "") continue;
    out.push({
      id: await sha256Hex(`${issuer}\0${path}`),
      resolver: issuer,
      main_domain: main,
      sans: (cert?.dns ?? []).filter((d) => d !== main),
      store: null,
      expires_at: cert?.notAfter ? gmdate(cert.notAfter) : null,
    });
  }
  return out;
}

/** GetTraefikCertificates::handle() (and Caddy's store): the proxy's certificates; none for another proxy. */
export async function proxyCertificates(remote: CertificatesRemote, proxyType: string | null, proxyPath: string): Promise<ProxyCertificate[]> {
  if (proxyType === "TRAEFIK") {
    const contents = await traefikAcmeContents(remote, proxyPath);
    return contents === null ? [] : traefikCertificates(contents);
  }
  if (proxyType === "CADDY") return caddyCertificates(remote, proxyPath);
  return [];
}

// ── DP-331: in use, deletion and the acme.json backups ──────────────────────

export const ACME_MESSAGES = {
  traefikOnly: "TLS certificates can only be managed for Traefik proxies.",
  notFound: "The Traefik ACME file could not be found.",
  certificateNotFound: "The selected certificate could not be found.",
  backupNotFound: "The selected acme.json backup could not be found.",
  /** Certificates::deleteTraefikCertificate() and deleteUnusedTraefikCertificates() */
  deleted: "TLS certificate deleted. Restart Traefik to remove it from the running proxy.",
  noUnused: "No unused TLS certificates found.",
  unusedDeleted: (n: number) => `${n} unused TLS certificates deleted. Restart Traefik to remove them from the running proxy.`,
  /** restoreTraefikAcmeBackup() and deleteTraefikAcmeBackup() */
  restoredRestarting: "acme.json restored. The proxy is restarting to load the restored certificates.",
  restored: "acme.json restored. Restart the proxy to load the restored certificates.",
  backupDeleted: "acme.json backup deleted.",
} as const;

/** TraefikAcmeService::hostnames(): every host name in the text (rules, labels, resource URLs), lower-cased. */
export function acmeHostnames(text: string): Set<string> {
  const re = /(?<![a-z0-9-])(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?![a-z0-9-])/g;
  return new Set(text.toLowerCase().match(re) ?? []);
}

/** TraefikAcmeService::isInUse(): a host in use matches the main domain or a SAN; a wildcard covers one label. */
export function certificateInUse(certificate: Pick<ProxyCertificate, "main_domain" | "sans">, hostnames: ReadonlySet<string>): boolean {
  for (const raw of [certificate.main_domain, ...certificate.sans]) {
    const domain = raw.toLowerCase();
    if (hostnames.has(domain)) return true;
    if (domain.startsWith("*.")) {
      const suffix = domain.slice(1);
      for (const hostname of hostnames) {
        const label = hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : "";
        if (label !== "" && !label.includes(".")) return true;
      }
    }
  }
  return false;
}

/** routingConfiguration()'s script: the Traefik labels of the containers and Swarm services, and the proxy's files. */
export function routingConfigurationScript(proxyPath: string): string {
  const path = escapeshellarg(rtrimSlash(proxyPath));
  return [
    "docker ps -aq --filter label=traefik.enable=true | xargs -r docker inspect --format '{{json .Config.Labels}}' 2>/dev/null",
    "docker service ls -q 2>/dev/null | xargs -r docker service inspect --format '{{json .Spec.Labels}}' 2>/dev/null",
    `cat ${path}/docker-compose.yml ${path}/dynamic/*.yaml ${path}/dynamic/*.yml 2>/dev/null`,
    "true",
  ].join("; ");
}

/**
 * routingConfiguration(): the script's output and the domains of the server's resources (stopped ones have no
 * container); null when the script fails, so `in_use` is not known.
 */
export async function routingConfiguration(remote: CertificatesRemote, proxyPath: string, domains: () => Promise<string[]>): Promise<string | null> {
  let output: string | null;
  try {
    output = await remote([`sh -c ${escapeshellarg(routingConfigurationScript(proxyPath))}`], true);
  } catch {
    return null;
  }
  return `${output ?? ""}\n${(await domains()).filter((d) => d !== "").join("\n")}`;
}

/** GetTraefikCertificates::handle()'s `in_use`: false when nothing uses a domain, null when it could not be checked. */
export function withInUse(certificates: ProxyCertificate[], routing: string | null): Array<ProxyCertificate & { in_use: boolean | null }> {
  const hostnames = routing === null ? null : acmeHostnames(routing);
  return certificates.map((c) => ({ ...c, in_use: hostnames === null ? null : certificateInUse(c, hostnames) }));
}

/** TraefikAcmeService::deleteCertificates(): acme.json without the certificates (JSON_PRETTY_PRINT, then PHP_EOL). */
export async function deleteAcmeCertificates(contents: string, ids: readonly string[]): Promise<string> {
  let data: unknown;
  try {
    data = JSON.parse(contents);
  } catch {
    throw new ProxyCertificatesError(PROXY_CERTIFICATES_MESSAGES.invalidJson);
  }
  if (data === null || typeof data !== "object") throw new ProxyCertificatesError(PROXY_CERTIFICATES_MESSAGES.invalidJson);
  const pending = new Set(ids);
  for (const [resolver, resolverData] of Object.entries(data as Record<string, unknown>)) {
    if (!isObject(resolverData) || !Array.isArray(resolverData.Certificates)) continue;
    const remaining: unknown[] = [];
    for (const certificate of resolverData.Certificates as unknown[]) {
      const id = isObject(certificate) ? await sha256Hex(`${resolver}\0${JSON.stringify(certificate)}`) : null;
      if (id !== null && pending.has(id)) {
        pending.delete(id);
        continue;
      }
      remaining.push(certificate);
    }
    resolverData.Certificates = remaining;
  }
  if (ids.length === 0 || pending.size > 0) throw new ProxyCertificatesError(ACME_MESSAGES.certificateNotFound);
  return `${JSON.stringify(data, null, 4)}\n`;
}

/** What the acme.json actions run on the server. */
export interface AcmeRemote {
  /** instant_remote_process() */
  run: CertificatesRemote;
  /** instant_scp(): the contents to a path on the server, mode 600. */
  upload(path: string, contents: string): Promise<void>;
  /** bin2hex(random_bytes(n)) */
  randomHex(bytes: number): string;
  now(): Date;
}

/** ListTraefikAcmeBackups::KEEP and its name patterns. */
export const ACME_BACKUP_KEEP = 10;
const BACKUP_NAME = /^acme\.json\.backup-(\d{8}T\d{6}Z)-[0-9a-f]{8}$/;
const SHELL_BACKUP_NAME = "^acme\\.json\\.backup-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$";

export interface AcmeBackup {
  name: string;
  /** `Y-m-d H:i:s UTC` */
  created_at: string;
  size: number;
}

/** now()->utc()->format('Ymd\THis\Z') */
const compactUtc = (d: Date): string => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

/** ListTraefikAcmeBackups::backupCommands(): the current acme.json, if any, copied to a new backup with mode 600. */
export function acmeBackupCommands(directory: string, now: Date, suffix: string): { script: string; temporaryPath: string } {
  const dir = rtrimSlash(directory);
  const acme = escapeshellarg(`${dir}/acme.json`);
  const temporaryPath = `${dir}/.acme.json.backup-${suffix}.tmp`;
  const backup = escapeshellarg(`${dir}/acme.json.backup-${compactUtc(now)}-${suffix}`);
  const temporary = escapeshellarg(temporaryPath);
  return { script: `if [ -f ${acme} ]; then cp -- ${acme} ${temporary}; chmod 600 ${temporary}; mv -- ${temporary} ${backup}; fi`, temporaryPath };
}

/** ListTraefikAcmeBackups::pruneCommands(): all but the newest ten backups deleted. */
export function acmePruneCommands(directory: string): string {
  const dir = escapeshellarg(rtrimSlash(directory));
  return `ls -1 -- ${dir} | grep -E ${escapeshellarg(SHELL_BACKUP_NAME)} | sort -r | tail -n +${ACME_BACKUP_KEEP + 1} | while IFS= read -r name; do rm -f -- ${dir}/"$name"; done`;
}

/** ListTraefikAcmeBackups::handle(): the backups next to acme.json, newest first. */
export async function listAcmeBackups(remote: CertificatesRemote, proxyPath: string): Promise<AcmeBackup[]> {
  const pattern = `${escapeshellarg(rtrimSlash(proxyPath))}/acme.json.backup-*`;
  const script = `for file in ${pattern}; do if [ -f "$file" ]; then printf '%s %s\\n' "\${file##*/}" "$(wc -c < "$file")"; fi; done`;
  const output = await remote([`sh -c ${escapeshellarg(script)}`], true);
  const out: AcmeBackup[] = [];
  for (const line of (output ?? "").split(/\r\n|\n|\r/)) {
    const m = /^(\S+) +(\d+)$/.exec(line.trim());
    const n = m ? BACKUP_NAME.exec(m[1]!) : null;
    if (!m || !n) continue;
    const t = n[1]!;
    out.push({ name: m[1]!, created_at: `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)} ${t.slice(9, 11)}:${t.slice(11, 13)}:${t.slice(13, 15)} UTC`, size: Number(m[2]) });
  }
  return out.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}

/** ListTraefikAcmeBackups::resolve(): a name the client sent, only when it is one of the server's backups. */
export async function resolveAcmeBackup(remote: CertificatesRemote, proxyPath: string, name: string): Promise<string> {
  if (!BACKUP_NAME.test(name) || !(await listAcmeBackups(remote, proxyPath)).some((b) => b.name === name)) throw new ProxyCertificatesError(ACME_MESSAGES.backupNotFound);
  return name;
}

/** SaveTraefikAcmeFile::handle(): the new acme.json uploaded, the current one backed up, then moved in place and pruned. */
export async function saveAcmeFile(r: AcmeRemote, proxyPath: string, contents: string): Promise<void> {
  const dir = rtrimSlash(proxyPath);
  const path = `${dir}/acme.json`;
  const suffix = r.randomHex(8);
  const temporaryPath = `${path}.coolify-${suffix}`;
  const uploadPath = `/tmp/coolify-acme-${suffix}.json`;
  await r.upload(uploadPath, contents);
  const backup = acmeBackupCommands(dir, r.now(), r.randomHex(4));
  const script = [
    "set -e",
    `trap ${escapeshellarg(`rm -f -- ${escapeshellarg(uploadPath)} ${escapeshellarg(temporaryPath)} ${escapeshellarg(backup.temporaryPath)}`)} EXIT`,
    "umask 077",
    `cat -- ${escapeshellarg(uploadPath)} > ${escapeshellarg(temporaryPath)}`,
    `chmod 600 ${escapeshellarg(temporaryPath)}`,
    backup.script,
    `mv -- ${escapeshellarg(temporaryPath)} ${escapeshellarg(path)}`,
    acmePruneCommands(dir),
  ].join("; ");
  await r.run([`sh -c ${escapeshellarg(script)}`], true);
}

/** DeleteTraefikCertificate::handle(): the certificates removed in one write (one backup); the deleted ones. */
export async function deleteTraefikCertificates(r: AcmeRemote, proxyPath: string, ids: readonly string[]): Promise<ProxyCertificate[]> {
  const contents = await traefikAcmeContents(r.run, proxyPath);
  if (contents === null) throw new ProxyCertificatesError(ACME_MESSAGES.notFound);
  const deleted = (await traefikCertificates(contents)).filter((c) => ids.includes(c.id));
  await saveAcmeFile(r, proxyPath, await deleteAcmeCertificates(contents, ids));
  return deleted;
}

/** RestoreTraefikAcmeBackup::handle(): the chosen backup copied first, the current acme.json backed up, then replaced. */
export async function restoreAcmeBackup(r: AcmeRemote, proxyPath: string, name: string): Promise<void> {
  const backupName = await resolveAcmeBackup(r.run, proxyPath, name);
  const dir = rtrimSlash(proxyPath);
  const backup = acmeBackupCommands(dir, r.now(), r.randomHex(4));
  const restorePath = `${dir}/.acme.json.restore-${r.randomHex(8)}.tmp`;
  const source = escapeshellarg(`${dir}/${backupName}`);
  const temporary = escapeshellarg(restorePath);
  const script = [
    "set -e",
    `trap ${escapeshellarg(`rm -f -- ${escapeshellarg(restorePath)} ${escapeshellarg(backup.temporaryPath)}`)} EXIT`,
    "umask 077",
    `[ -f ${source} ]`,
    `cp -- ${source} ${temporary}`,
    `chmod 600 ${temporary}`,
    backup.script,
    `mv -- ${temporary} ${escapeshellarg(`${dir}/acme.json`)}`,
    acmePruneCommands(dir),
  ].join("; ");
  await r.run([`sh -c ${escapeshellarg(script)}`], true);
}

/** DeleteTraefikAcmeBackup::handle() */
export async function deleteAcmeBackup(remote: CertificatesRemote, proxyPath: string, name: string): Promise<void> {
  const backupName = await resolveAcmeBackup(remote, proxyPath, name);
  await remote([`sh -c ${escapeshellarg(`rm -f -- ${escapeshellarg(`${rtrimSlash(proxyPath)}/${backupName}`)}`)}`], true);
}
