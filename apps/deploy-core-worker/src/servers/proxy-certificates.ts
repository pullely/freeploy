// Derived from coollabsio/coolify@91b7e3e:app/Actions/Proxy/GetTraefikCertificates.php (handle, contents),
// app/Services/TraefikAcmeService.php (certificates, decode, certificateId, expirationDate) and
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
// Not ported: whether a route still uses a certificate (`in_use`), deleting certificates and the acme.json backups.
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
