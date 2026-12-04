// The server pages' models (DP-96, src/lib/server-pages.ts): Str::headline() as the views call it, the resource
// list of Server\Resources (its sorts, search and pages) and the status badges.
import { test } from "node:test";
import assert from "node:assert/strict";
import { certificatesListState, headline, imagesListState, logsReadState, plainMessage, proxyConfigurationNotice, proxyConfigurationTitle, proxyHasCertificates, validateButton, proxyCanBeStopped, proxyStatusNotification, proxyTransitioning, resourceStatusType, sentinelBadge, shownImages, shownResources, isSilentServerMessage, SILENT_SERVER_HINT, silentServerNotice, tunnelDisableActions, tunnelDnsConflictOf, proxySwitchConfirmable, traefikCallouts, sortedImages, pageOf, unusedCertificates, deleteUnusedActions, type DockerImageRow, type ServerResourceRow } from "../src/lib/server-pages.ts";

// DP-302: the Images page over the SSH executor.
const image = (repository: string, tag: string, over: Partial<DockerImageRow> = {}): DockerImageRow => ({ id: `sha256:${repository}`, short_id: repository.slice(0, 12), repository, tag, dangling: false, reference: `${repository}:${tag}`, size: "1MB", size_bytes: 1_000_000, created: "1 day ago", created_at: 0, containers: [], ...over });

test("DockerImages::render(): the search matches repository:tag and the short ID, without case", () => {
  const rows = [image("nginx", "alpine"), image("redis", "7", { short_id: "abc123def456" })];
  assert.deepEqual(shownImages(rows, "").map((i) => i.repository), ["nginx", "redis"]);
  assert.deepEqual(shownImages(rows, "NGINX:alp").map((i) => i.repository), ["nginx"]);
  assert.deepEqual(shownImages(rows, " abc123 ").map((i) => i.repository), ["redis"]);
});

test("DP-302: a failed read shows its error, never No images found", () => {
  assert.equal(imagesListState({ loaded: false, error: null, shown: 0, search: "" }), "loading");
  assert.equal(imagesListState({ loaded: true, error: "SSH command failed with exit code: 1", shown: 0, search: "" }), "error");
  assert.equal(imagesListState({ loaded: true, error: "x", shown: 0, search: "nginx" }), "error");
  assert.equal(imagesListState({ loaded: true, error: null, shown: 0, search: "" }), "empty");
  assert.equal(imagesListState({ loaded: true, error: null, shown: 0, search: "nginx" }), "no-match");
  assert.equal(imagesListState({ loaded: true, error: null, shown: 2, search: "" }), "list");
});


test("DP-303: the TLS Certificates page always shows something: loading, the error, the empty state or the list", () => {
  assert.equal(certificatesListState({ loaded: false, error: null, count: 0 }), "loading");
  assert.equal(certificatesListState({ loaded: true, error: "SSH command failed with exit code: 1", count: 0 }), "error");
  assert.equal(certificatesListState({ loaded: true, error: null, count: 0 }), "empty");
  assert.equal(certificatesListState({ loaded: true, error: null, count: 3 }), "list");
  assert.equal(proxyHasCertificates("TRAEFIK"), true);
  assert.equal(proxyHasCertificates("CADDY"), true);
  assert.equal(proxyHasCertificates("NONE"), false);
  assert.equal(proxyHasCertificates(null), false);
});

test("Str::headline() of a resource type and of a status", () => {
  assert.equal(headline("application"), "Application");
  assert.equal(headline("standalone-postgresql"), "Standalone Postgresql");
  assert.equal(headline("service"), "Service");
  // MB_CASE_TITLE starts a word after the colon.
  assert.equal(headline("running:healthy"), "Running:Healthy");
  assert.equal(headline("exited"), "Exited");
  assert.equal(headline("degraded:unhealthy"), "Degraded:Unhealthy");
  assert.equal(headline("in_sync"), "In Sync");
  assert.equal(headline(""), "");
});

const row = (name: string, over: Partial<ServerResourceRow> = {}): ServerResourceRow => ({ uuid: name, name, type: "application", status: "exited", project: "P", environment: "production", link: null, ...over });
const names = (rows: ServerResourceRow[]) => rows.map((r) => r.name);

test("Resources::render(): by name, naturally and without case", () => {
  const rows = [row("web10"), row("Web2"), row("api")];
  assert.deepEqual(names(shownResources(rows, "name_asc", "", 1, 10).rows), ["api", "Web2", "web10"]);
  assert.deepEqual(names(shownResources(rows, "name_desc", "", 1, 10).rows), ["web10", "Web2", "api"]);
});

test("Resources::render(): another column keeps the name order within equal values", () => {
  const rows = [row("b", { type: "service" }), row("c", { type: "application" }), row("a", { type: "service" })];
  assert.deepEqual(names(shownResources(rows, "type_asc", "", 1, 10).rows), ["c", "a", "b"]);
  assert.deepEqual(names(shownResources(rows, "type_desc", "", 1, 10).rows), ["a", "b", "c"]);
  // An unknown column sorts by name.
  assert.deepEqual(names(shownResources(rows, "bogus_asc", "", 1, 10).rows), ["a", "b", "c"]);
});

test("Resources::render(): the search matches the name only, without case", () => {
  const rows = [row("Frontend", { project: "api" }), row("api-server"), row("db")];
  const shown = shownResources(rows, "name_asc", "  API ", 1, 10);
  assert.deepEqual(names(shown.rows), ["api-server"]);
  assert.equal(shown.total, 1);
});

test("Resources::render(): pages of the size asked, clamped to 1–100 and to the pages there are", () => {
  const rows = Array.from({ length: 23 }, (_, i) => row(`r${String(i + 1).padStart(2, "0")}`));
  const second = shownResources(rows, "name_asc", "", 2, 10);
  assert.deepEqual([second.from, second.to, second.total, second.lastPage, second.rows.length], [11, 20, 23, 3, 10]);
  const beyond = shownResources(rows, "name_asc", "", 9, 10);
  assert.deepEqual([beyond.page, beyond.from, beyond.to], [3, 21, 23]);
  assert.equal(shownResources(rows, "name_asc", "", 1, 0).rows.length, 1);
  assert.equal(shownResources(rows, "name_asc", "", 1, 500).rows.length, 23);
  const none = shownResources([], "name_asc", "", 1, 10);
  assert.deepEqual([none.total, none.page, none.from, none.to], [0, 1, 0, 0]);
});

test("the status badges: a resource's, and Sentinel's", () => {
  assert.equal(resourceStatusType("running:healthy"), "success");
  assert.equal(resourceStatusType("exited"), "error");
  assert.equal(resourceStatusType("failed"), "error");
  assert.equal(resourceStatusType("starting:unknown"), "neutral");
  assert.deepEqual(sentinelBadge("waiting"), { label: "Waiting for first report", type: "neutral" });
  assert.deepEqual(sentinelBadge("in_sync"), { label: "In sync", type: "success" });
  assert.deepEqual(sentinelBadge("out_of_sync"), { label: "Out of sync", type: "warning" });
  assert.deepEqual(sentinelBadge("restarting"), { label: "Out of sync", type: "warning" });
});

test("a validation message with Coolify's HTML reads as plain text in a toast (DP-126)", () => {
  assert.equal(
    plainMessage('Server is not reachable.<br><br>Check this <a target="_blank" class="underline" href="https://coolify.io/docs/knowledge-base/server/openssh">documentation</a> for further help.<br><br>Error: dial tcp: &quot;x&quot; &lt;refused&gt; &#039;y&#039;'),
    "Server is not reachable. Check this documentation for further help. Error: dial tcp: \"x\" <refused> 'y'",
  );
  assert.equal(plainMessage("Server is reachable."), "Server is reachable.");
});

test("the navbar's proxy actions (DP-129): Restart and Stop while it runs or is on its way, else Start", () => {
  assert.deepEqual(["running", "starting", "restarting", "exited", "stopping", "error", null].map(proxyCanBeStopped), [true, true, true, false, false, false, false]);
  assert.deepEqual(["starting", "restarting", "stopping", "running", "exited", null].map(proxyTransitioning), [true, true, true, false, false, false]);
});

test("Navbar::showNotification(): the toasts of a proxy status change", () => {
  assert.deepEqual(proxyStatusNotification("exited", "running"), { type: "success", message: "Proxy is running." });
  assert.deepEqual(proxyStatusNotification(null, "running"), { type: "success", message: "Proxy is running." });
  // Not during a start or restart.
  assert.equal(proxyStatusNotification("starting", "running"), null);
  assert.equal(proxyStatusNotification("restarting", "running"), null);
  assert.deepEqual(proxyStatusNotification("running", "exited"), { type: "info", message: "Proxy has exited." });
  assert.equal(proxyStatusNotification("stopping", "exited"), null);
  assert.deepEqual(proxyStatusNotification("restarting", "error"), { type: "error", message: "Proxy restart failed. Check logs." });
  assert.equal(proxyStatusNotification("running", "running"), null);
});

test("DP-292: the validate button shows a validation that runs, and an installation, and cannot be pressed twice", () => {
  const idle = validateButton({ functional: false, canUpdate: true, requesting: false, installing: false });
  assert.deepEqual(idle, { label: "Validate connection", icon: "alert-circle", spinning: false, disabled: false, tooltip: null });
  assert.equal(validateButton({ functional: true, canUpdate: true, requesting: false, installing: false }).label, "Revalidate connection");
  const running = validateButton({ functional: false, canUpdate: true, requesting: true, installing: false });
  assert.equal(running.label, "Validating…");
  assert.equal(running.disabled, true);
  assert.equal(running.spinning, true);
  const installing = validateButton({ functional: false, canUpdate: true, requesting: false, installing: true });
  assert.equal(installing.label, "Installing…");
  assert.equal(installing.disabled, true);
  // Without the right to update, the button is there but disabled.
  assert.equal(validateButton({ functional: false, canUpdate: false, requesting: false, installing: false }).disabled, true);
});

test("DP-304: a server container's log read shows its lines, or its error in their place", () => {
  assert.deepEqual(logsReadState({ ok: true, data: { logs: "a\nb" } }), { logs: "a\nb", error: null });
  assert.deepEqual(logsReadState({ ok: false, error: { messages: ["Could not read the logs from the server: connection refused"] } }), { logs: "", error: "Could not read the logs from the server: connection refused" });
  assert.deepEqual(logsReadState({ ok: false, error: { messages: [] } }), { logs: "", error: "Something went wrong." });
});

test("DP-305: the proxy configuration's overview and file section", () => {
  assert.deepEqual(proxyConfigurationNotice({ configurationChanged: true, restartRequired: false }), { type: "warning", title: "Your configuration changed, please restart the proxy.", text: null });
  assert.deepEqual(proxyConfigurationNotice({ configurationChanged: false, restartRequired: true }), { type: "warning", title: "Restart required", text: "Restart the proxy to apply TLS certificate changes." });
  assert.equal(proxyConfigurationNotice({}).type, "synced");
  assert.deepEqual(["TRAEFIK", "CADDY", "NONE", null].map(proxyConfigurationTitle), ["Traefik configuration", "Caddy configuration", null, null]);
});

test("DP-308: a server that accepts connections but does not answer gets the hint, and Power cycle where it was made at Hetzner", () => {
  const handshake = "Error: the SSH handshake timed out after 10s (the server accepted the connection but did not answer): i/o timeout";
  assert.equal(isSilentServerMessage(handshake), true);
  assert.equal(isSilentServerMessage(`Server is not reachable. ${SILENT_SERVER_HINT}`), true);
  assert.equal(isSilentServerMessage("Server is not reachable. Error: dial tcp 203.0.113.10:22: connect: connection refused"), false);
  assert.equal(isSilentServerMessage(null), false);
  const base = { validationLogs: null, lastError: null, canPowerCycle: true, canUpdate: true, isTransferredAway: false };
  assert.deepEqual(silentServerNotice(base), { show: false, powerCycle: false });
  assert.deepEqual(silentServerNotice({ ...base, lastError: handshake }), { show: true, powerCycle: true });
  // The saved output of an earlier validation says it too.
  assert.deepEqual(silentServerNotice({ ...base, validationLogs: handshake }), { show: true, powerCycle: true });
  // Not a Hetzner server, or no right to update it: the hint only.
  assert.deepEqual(silentServerNotice({ ...base, lastError: handshake, canPowerCycle: false }), { show: true, powerCycle: false });
  assert.deepEqual(silentServerNotice({ ...base, lastError: handshake, canUpdate: false }), { show: true, powerCycle: false });
  assert.deepEqual(silentServerNotice({ ...base, lastError: handshake, isTransferredAway: true }), { show: false, powerCycle: false });
  // Another failure: nothing.
  assert.deepEqual(silentServerNotice({ ...base, lastError: "Server is not reachable. Error: connection refused" }), { show: false, powerCycle: false });
});

test("DP-327: the tunnel setup's DNS conflict comes from a 409's details only", () => {
  const dnsConflict = { recordId: "rec-a", current: "198.51.100.7", hostname: "ssh.example.net", integrationTokenUuid: "tok" };
  assert.deepEqual(tunnelDnsConflictOf({ status: 409, details: { dnsConflict } }), dnsConflict);
  assert.equal(tunnelDnsConflictOf({ status: 422, details: { dnsConflict } }), null);
  assert.equal(tunnelDnsConflictOf({ status: 409, details: { dnsConflict: { recordId: "rec-a" } } }), null);
  assert.equal(tunnelDnsConflictOf({ status: 409 }), null);
});

test("DP-327: Disable Cloudflare Tunnel names the managed tunnel's deletion and the address restored or not", () => {
  assert.deepEqual(tunnelDisableActions(true, "203.0.113.10"), [
    "Cloudflare Tunnel will be disabled for this server.",
    "The Cloudflare tunnel and the DNS record that Freeploy created will be deleted.",
    "The server IP address will be restored to its previous value.",
  ]);
  assert.deepEqual(tunnelDisableActions(false, null), ["Cloudflare Tunnel will be disabled for this server.", "You must manually restore the direct server IP address.", "The server may become inaccessible until the IP is corrected."]);
});

test("DP-329: Switch proxy is confirmed only for an exited or removing proxy", () => {
  assert.equal(proxySwitchConfirmable("exited"), true);
  assert.equal(proxySwitchConfirmable("removing"), true);
  assert.equal(proxySwitchConfirmable("running"), false);
  assert.equal(proxySwitchConfirmable(null), false);
});

test("DP-329: the Traefik callouts of proxy.blade.php, in its order", () => {
  const none = { versionForWarning: null, detected: false, latestVersion: null, isOutdated: false, newerBranch: null, latestNewerVersion: null };
  assert.deepEqual(traefikCallouts(none), []);
  assert.deepEqual(
    traefikCallouts({ versionForWarning: "3.5.2", detected: true, latestVersion: "v3.5.6", isOutdated: true, newerBranch: "v3.7", latestNewerVersion: "v3.7.16" }).map((c) => [c.type, c.title, c.text]),
    [
      ["warning", "Traefik patch update available", "Running version v3.5.2. The latest patch for this branch is v3.5.6. Test the update before applying it to production servers."],
      ["info", "New Traefik minor version available", "v3.7 is available (latest patch: v3.7.16). Review the Traefik changelog for breaking changes before upgrading."],
    ],
  );
  assert.deepEqual(traefikCallouts({ ...none, versionForWarning: "latest", latestVersion: "v3.7.16" }).map((c) => c.text), ["The proxy uses the latest tag. Pin traefik:v3.7.16 for predictable updates."]);
});

test("DP-331: DockerImages' column sorts: by the column then the reference, the whole order reversed for desc", () => {
  const rows = [
    image("redis", "7", { size_bytes: 5, created_at: 30, reference: "redis:7" }),
    image("nginx", "alpine", { size_bytes: 9, created_at: 10, reference: "nginx:alpine" }),
    image("nginx", "1.27", { size_bytes: 9, created_at: 20, reference: "nginx:1.27", containers: ["web"] }),
  ];
  assert.deepEqual(sortedImages(rows, "").map((i) => i.reference), ["redis:7", "nginx:alpine", "nginx:1.27"]);
  assert.deepEqual(sortedImages(rows, "repository_asc").map((i) => i.reference), ["nginx:1.27", "nginx:alpine", "redis:7"]);
  assert.deepEqual(sortedImages(rows, "size_desc").map((i) => i.reference), ["nginx:alpine", "nginx:1.27", "redis:7"]);
  assert.deepEqual(sortedImages(rows, "created_desc").map((i) => i.reference), ["redis:7", "nginx:1.27", "nginx:alpine"]);
  assert.deepEqual(sortedImages(rows, "used_desc").map((i) => i.reference)[0], "nginx:1.27");
  // An unknown column or direction keeps docker image ls's order.
  assert.deepEqual(sortedImages(rows, "bogus_asc").map((i) => i.reference), ["redis:7", "nginx:alpine", "nginx:1.27"]);
  assert.deepEqual(sortedImages(rows, "size_up").map((i) => i.reference), ["redis:7", "nginx:alpine", "nginx:1.27"]);
});

test("DP-331: the images' pages: the size clamped to 1-100, the page to the pages there are", () => {
  const rows = Array.from({ length: 23 }, (_, i) => i);
  assert.deepEqual(pageOf(rows, 3, 10), { total: 23, page: 3, lastPage: 3, rows: [20, 21, 22], from: 21, to: 23 });
  assert.deepEqual(pageOf(rows, 9, 10).page, 3);
  assert.deepEqual(pageOf(rows, 1, 500).rows.length, 23);
  assert.deepEqual(pageOf([], 1, 10), { total: 0, page: 1, lastPage: 1, rows: [], from: 0, to: 0 });
});

test("DP-331: Delete unused takes the certificates in_use false only", () => {
  const cert = (main_domain: string, in_use: boolean | null) => ({ id: main_domain, resolver: "le", main_domain, sans: [], store: null, expires_at: null, in_use });
  const unused = unusedCertificates([cert("a.example.com", true), cert("b.example.com", false), cert("c.example.com", null)]);
  assert.deepEqual(unused.map((c) => c.main_domain), ["b.example.com"]);
  assert.deepEqual(deleteUnusedActions(unused), ["Save the current acme.json as a backup that you can restore below.", "Delete 1 certificates that no route and no resource on this server uses: b.example.com."]);
});
