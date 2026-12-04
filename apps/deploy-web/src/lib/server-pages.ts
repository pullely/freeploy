// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Server/Resources.php (render, sortColumns),
// app/Livewire/Server/Navbar.php (showNotification) and resources/views/livewire/server/{resources,sentinel/logs,
// navbar}.blade.php (Apache-2.0), modified.
//
// What the server pages of DP-96 decide in the browser: Laravel's Str::headline() of a type or status (as the views
// call it), the resource list's sort, search and pages, the status badges' types and Sentinel's status badge; and the
// proxy's actions (DP-129): which ones the navbar offers and the toast of a status change.

/** Str::headline(): words split on -, _, spaces and capitals, each capitalized (a colon starts a word, as MB_CASE_TITLE). */
export function headline(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[-_ ]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase().replace(/(^|[^\p{L}\p{N}'])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase()))
    .join(" ");
}

/** A resource of GET /servers/{uuid}/resources. */
export interface ServerResourceRow {
  uuid: string;
  name: string;
  /** $resource->type(): application, service, standalone-postgresql, … */
  type: string;
  status: string;
  project: string | null;
  environment: string | null;
  link: string | null;
}

export type ResourceColumn = "name" | "project" | "environment" | "type" | "status";
const COLUMNS: readonly ResourceColumn[] = ["name", "project", "environment", "type", "status"];

/** SORT_NATURAL | SORT_FLAG_CASE */
const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });

/**
 * Resources::render(): sorted by name, then by the chosen column (a stable sort, descending when asked; an unknown
 * column sorts by name), filtered by name (case-insensitive), then the page — the page size clamped to 1–100 and
 * the page to the pages there are.
 */
export function shownResources(rows: readonly ServerResourceRow[], sort: string, search: string, page: number, perPage: number) {
  const [column, direction] = sort.split("_") as [string, string | undefined];
  const col: ResourceColumn = (COLUMNS as readonly string[]).includes(column) ? (column as ResourceColumn) : "name";
  const key = (r: ServerResourceRow) => String(r[col] ?? "");
  const byName = [...rows].sort((a, b) => natural(a.name, b.name));
  const sorted = byName
    .map((r, i) => ({ r, i }))
    .sort((a, b) => natural(key(a.r), key(b.r)) * (direction === "desc" ? -1 : 1) || a.i - b.i)
    .map((x) => x.r);
  const q = search.trim().toLowerCase();
  const matching = q === "" ? sorted : sorted.filter((r) => r.name.toLowerCase().includes(q));
  const size = Math.max(1, Math.min(100, perPage));
  const lastPage = Math.max(1, Math.ceil(matching.length / size));
  const current = Math.max(1, Math.min(page, lastPage));
  return {
    total: matching.length,
    page: current,
    lastPage,
    rows: matching.slice((current - 1) * size, current * size),
    from: matching.length ? (current - 1) * size + 1 : 0,
    to: Math.min(current * size, matching.length),
  };
}

/** The managed list's status badge: running is success, failed or exited an error, anything else neutral. */
export function resourceStatusType(status: string): "success" | "error" | "neutral" {
  return status.includes("running") ? "success" : status.includes("failed") || status.includes("exited") ? "error" : "neutral";
}

export type SentinelStatus = "restarting" | "waiting" | "in_sync" | "out_of_sync";

/** Sentinel logs' status badge (the view's match): waiting, in sync, anything else out of sync. */
export function sentinelBadge(status: SentinelStatus): { label: string; type: "neutral" | "success" | "warning" } {
  if (status === "waiting") return { label: "Waiting for first report", type: "neutral" };
  if (status === "in_sync") return { label: "In sync", type: "success" };
  return { label: "Out of sync", type: "warning" };
}

/**
 * A message of the validation or the connection check as a toast's plain text (DP-126): Coolify's copy carries HTML
 * (<br>, a documentation link, escaped server output), which a toast shows as text.
 */
export function plainMessage(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** The navbar's $proxyCanBeStopped: Restart and Stop while the proxy runs or is on its way; else Start. */
export function proxyCanBeStopped(status: string | null): boolean {
  return status === "running" || status === "starting" || status === "restarting";
}

/** A status the proxy's Workflow is still changing: the page asks again. */
export function proxyTransitioning(status: string | null): boolean {
  return status === "starting" || status === "restarting" || status === "stopping";
}

/** Navbar::showNotification(): the toast of a change of the proxy's status, or none. */
export function proxyStatusNotification(previous: string | null, status: string | null): { type: "success" | "info" | "error"; message: string } | null {
  const before = previous ?? "unknown";
  if (before === status) return null;
  if (status === "running") return ["exited", "stopped", "unknown"].includes(before) ? { type: "success", message: "Proxy is running." } : null;
  if (status === "exited") return before === "running" ? { type: "info", message: "Proxy has exited." } : null;
  if (status === "error") return { type: "error", message: "Proxy restart failed. Check logs." };
  return null;
}

/**
 * DP-292: the Connection section's validate button. The validation runs over SSH and can take a minute (longer when
 * it installs Docker): while the request runs the button says so and cannot be pressed again, and while an
 * installation runs (is_validating) it says that instead — Coolify's modal shows its activity the same way.
 */
export function validateButton(s: { functional: boolean; canUpdate: boolean; requesting: boolean; installing: boolean }): {
  label: string;
  icon: "refresh" | "alert-circle";
  spinning: boolean;
  disabled: boolean;
  tooltip: string | null;
} {
  if (s.requesting) return { label: "Validating…", icon: "refresh", spinning: true, disabled: true, tooltip: "Checking the server over SSH. This can take a minute." };
  if (s.installing) return { label: "Installing…", icon: "refresh", spinning: true, disabled: true, tooltip: "Installing on the server. Its output appears below as it runs." };
  return { label: s.functional ? "Revalidate connection" : "Validate connection", icon: s.functional ? "refresh" : "alert-circle", spinning: false, disabled: !s.canUpdate, tooltip: null };
}

/** DP-302: an image of POST /servers/{uuid}/images (DockerImages::summarize()). */
export interface DockerImageRow {
  id: string;
  short_id: string;
  repository: string;
  tag: string;
  dangling: boolean;
  reference: string;
  size: string | null;
  size_bytes: number;
  created: string | null;
  created_at: number;
  containers: string[];
}

/** DockerImages::render()'s search: repository:tag and the short ID, case-insensitive; `docker image ls`'s order. */
export function shownImages(images: readonly DockerImageRow[], search: string): DockerImageRow[] {
  const q = search.trim().toLowerCase();
  return q === "" ? [...images] : images.filter((i) => `${i.repository}:${i.tag} ${i.short_id}`.toLowerCase().includes(q));
}

/** DP-331: DockerImages::sortColumns(): each column's sort key. */
const IMAGE_SORT_COLUMNS: Readonly<Record<string, (i: DockerImageRow) => string | number>> = {
  repository: (i) => `${i.repository}:${i.tag}`,
  tag: (i) => i.tag,
  id: (i) => i.short_id,
  created: (i) => i.created_at ?? 0,
  size: (i) => i.size_bytes ?? 0,
  used: (i) => i.containers.join(", "),
};

/** PHP 8's `<=>` of two scalars: numbers (and numeric strings, compared together) numerically, other strings bytewise. */
function phpCompare(a: string | number, b: string | number): number {
  const numeric = (v: string | number) => typeof v === "number" || /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(v);
  if (numeric(a) && numeric(b)) return Math.sign(Number(a) - Number(b));
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * DP-331: DockerImages::setSort() and render()'s sort: `{column}_{asc|desc}` sorts by the column, then the reference
 * (Collection::sortBy() of [value, reference], the whole order reversed for desc); an unknown sort keeps
 * `docker image ls`'s order.
 */
export function sortedImages(images: readonly DockerImageRow[], sort: string): DockerImageRow[] {
  const at = sort.lastIndexOf("_");
  const column = IMAGE_SORT_COLUMNS[at > 0 ? sort.slice(0, at) : ""];
  const direction = at > 0 ? sort.slice(at + 1) : "";
  if (!column || (direction !== "asc" && direction !== "desc")) return [...images];
  const sign = direction === "desc" ? -1 : 1;
  return images
    .map((image, i) => ({ image, i }))
    .sort((a, b) => sign * (phpCompare(column(a.image), column(b.image)) || phpCompare(a.image.reference, b.image.reference)) || a.i - b.i)
    .map((x) => x.image);
}

/** DP-331: render()'s LengthAwarePaginator: the page size clamped to 1–100 and the page to the pages there are. */
export function pageOf<T>(rows: readonly T[], page: number, perPage: number) {
  const size = Math.max(1, Math.min(100, perPage));
  const lastPage = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.max(1, Math.min(page, lastPage));
  return { total: rows.length, page: current, lastPage, rows: rows.slice((current - 1) * size, current * size), from: rows.length ? (current - 1) * size + 1 : 0, to: Math.min(current * size, rows.length) };
}

/**
 * DP-302: what the Images page shows. A failed read shows its error, never "No images found": that is only for a
 * read that answered no image.
 */
export function imagesListState(s: { loaded: boolean; error: string | null; shown: number; search: string }): "loading" | "error" | "no-match" | "empty" | "list" {
  if (!s.loaded) return "loading";
  if (s.error !== null) return "error";
  if (s.shown > 0) return "list";
  return s.search.trim() !== "" ? "no-match" : "empty";
}

/** DP-303: a certificate of POST /servers/{uuid}/proxy/certificates (TraefikAcmeService::certificates(), no key). */
export interface ProxyCertificateRow {
  id: string;
  resolver: string;
  main_domain: string;
  sans: string[];
  store: string | null;
  expires_at: string | null;
  /** DP-331: false when no route and no resource on the server uses a domain of it; null when it could not be checked. */
  in_use?: boolean | null;
}

/** DP-331: an acme.json backup (ListTraefikAcmeBackups). */
export interface AcmeBackupRow {
  name: string;
  created_at: string;
  size: number;
}

/** DP-331: collect($traefikCertificates)->where('in_use', false): the certificates Delete unused removes. */
export const unusedCertificates = (rows: readonly ProxyCertificateRow[]): ProxyCertificateRow[] => rows.filter((c) => c.in_use === false);

/** DP-331: the Delete Unused TLS Certificates confirmation's actions. */
export function deleteUnusedActions(unused: readonly ProxyCertificateRow[]): string[] {
  return ["Save the current acme.json as a backup that you can restore below.", `Delete ${unused.length} certificates that no route and no resource on this server uses: ${unused.map((c) => c.main_domain).join(", ")}.`];
}

/** DP-303: the proxies whose certificates the TLS Certificates page reads (Coolify: Traefik; Freeploy adds Caddy). */
export const proxyHasCertificates = (type: string | null | undefined): boolean => type === "TRAEFIK" || type === "CADDY";

/**
 * DP-303: what the TLS Certificates page shows: a loading row, the read's error, Coolify's "No TLS certificates
 * found", or the table. Never nothing.
 */
export function certificatesListState(s: { loaded: boolean; error: string | null; count: number }): "loading" | "error" | "empty" | "list" {
  if (!s.loaded) return "loading";
  if (s.error !== null) return "error";
  return s.count > 0 ? "list" : "empty";
}

/**
 * DP-304: what the log viewer of a server container (the proxy's, Sentinel's) shows after a read: the lines, or the
 * read's error in their place (it used to be only a toast, and the viewer kept saying "No logs yet").
 */
export function logsReadState(r: { ok: true; data: { logs: string } } | { ok: false; error: { messages: string[] } }): { logs: string; error: string | null } {
  if (r.ok) return { logs: r.data.logs, error: null };
  return { logs: "", error: r.error.messages.filter((m) => m !== "").join(" ") || "Something went wrong." };
}

/**
 * DP-305: proxy.blade.php's overview of the proxy configuration: the saved configuration differs from the applied one
 * (restart the proxy), the running proxy waits for a restart for its TLS certificates, or both are in sync.
 */
export function proxyConfigurationNotice(proxy: { configurationChanged?: boolean; restartRequired?: boolean }): { type: "warning" | "synced"; title: string; text: string | null } {
  if (proxy.configurationChanged) return { type: "warning", title: "Your configuration changed, please restart the proxy.", text: null };
  if (proxy.restartRequired) return { type: "warning", title: "Restart required", text: "Restart the proxy to apply TLS certificate changes." };
  return { type: "synced", title: "", text: "Saved and running configuration are synchronized." };
}

/** DP-329: the overview's Switch proxy asks for confirmation only while the proxy is exited or being removed. */
export const proxySwitchConfirmable = (status: string | null): boolean => status === "exited" || status === "removing";

/** DP-329: the proxy choices of proxy.blade.php (Coolify's names reading Freeploy). */
export const PROXY_OPTIONS = [
  { value: "NONE", title: "Custom", description: "Manage the proxy outside Freeploy." },
  { value: "TRAEFIK", title: "Traefik", description: "Use the default Freeploy proxy." },
  { value: "CADDY", title: "Caddy", description: "Use the Freeploy Caddy integration." },
] as const;

/** DP-329: Server\Proxy's Traefik version properties, as GET …/proxy answers them. */
export interface TraefikNotices {
  versionForWarning: string | null;
  detected: boolean;
  latestVersion: string | null;
  isOutdated: boolean;
  newerBranch: string | null;
  latestNewerVersion: string | null;
}

/** DP-329: the Traefik callouts proxy.blade.php shows, in its order. */
export function traefikCallouts(t: TraefikNotices): Array<{ type: "warning" | "info"; title: string; text: string; link: boolean }> {
  const out: Array<{ type: "warning" | "info"; title: string; text: string; link: boolean }> = [];
  if (t.versionForWarning === "latest") out.push({ type: "warning", title: "Unpinned Traefik version", text: `The proxy uses the latest tag. Pin traefik:${t.latestVersion ?? ""} for predictable updates.`, link: false });
  if (t.isOutdated && t.versionForWarning) {
    out.push({
      type: "warning",
      title: "Traefik patch update available",
      text: `${t.detected ? "Running version" : "Configured image"} v${t.versionForWarning.replace(/^v+/, "")}. The latest patch for this branch is ${t.latestVersion ?? ""}. Test the update before applying it to production servers.`,
      link: true,
    });
  }
  if (t.newerBranch) out.push({ type: "info", title: "New Traefik minor version available", text: `${t.newerBranch} is available (latest patch: ${t.latestNewerVersion ?? ""}). Review the Traefik changelog for breaking changes before upgrading.`, link: true });
  return out;
}

/** DP-305: the file section's title (the view's proxyTitle), for the proxy types that have a file. */
export function proxyConfigurationTitle(type: string | null): string | null {
  return type === "TRAEFIK" ? "Traefik configuration" : type === "CADDY" ? "Caddy configuration" : null;
}

/**
 * DP-308: the hint deploy-core-worker adds to an unreachable server's message when the SSH handshake timed out (the
 * server accepted the TCP connection but never answered, DP-291) — on prod, a server out of memory.
 */
export const SILENT_SERVER_HINT = "The server accepts connections but does not answer; it may be out of memory. Reboot it from your provider.";

/** The validation's message or saved output says the server accepted the connection but did not answer. */
export const isSilentServerMessage = (text: string | null | undefined): boolean =>
  typeof text === "string" && (/SSH handshake timed out/i.test(text) || text.includes(SILENT_SERVER_HINT));

/** DP-308: what the Connection section offers a server that does not answer: the hint, and Power cycle where it can. */
export function silentServerNotice(s: { validationLogs: string | null; lastError: string | null; canPowerCycle: boolean; canUpdate: boolean; isTransferredAway: boolean }): {
  show: boolean;
  powerCycle: boolean;
} {
  const show = !s.isTransferredAway && (isSilentServerMessage(s.lastError) || isSilentServerMessage(s.validationLogs));
  return { show, powerCycle: show && s.canPowerCycle && s.canUpdate };
}

/** DP-327: CloudflareTunnel's $dnsConflict — the record already on the SSH hostname, to replace with the tunnel's. */
export interface TunnelDnsConflict {
  recordId: string;
  current: string;
  hostname: string;
  integrationTokenUuid: string;
}

/** The conflict a 409 of `…/cloudflare-tunnel/api` carries in its details, or null for any other failure. */
export function tunnelDnsConflictOf(error: { status: number; details?: Record<string, unknown> }): TunnelDnsConflict | null {
  const c = error.status === 409 ? error.details?.dnsConflict : null;
  if (!c || typeof c !== "object") return null;
  const v = c as Record<string, unknown>;
  return typeof v.recordId === "string" && typeof v.current === "string" && typeof v.hostname === "string" && typeof v.integrationTokenUuid === "string"
    ? { recordId: v.recordId, current: v.current, hostname: v.hostname, integrationTokenUuid: v.integrationTokenUuid }
    : null;
}

/** DP-327: the Disable Cloudflare Tunnel confirmation's actions (array_merge() of the view's three lists). */
export function tunnelDisableActions(managed: boolean, ipPrevious: string | null): string[] {
  return [
    "Cloudflare Tunnel will be disabled for this server.",
    ...(managed ? ["The Cloudflare tunnel and the DNS record that Freeploy created will be deleted."] : []),
    ...(ipPrevious ? ["The server IP address will be restored to its previous value."] : ["You must manually restore the direct server IP address.", "The server may become inaccessible until the IP is corrected."]),
  ];
}
