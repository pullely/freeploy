// Writes cases.json: the inputs of emit.php (see README.md). Run: node cases.mjs > cases.json
const D = (c) => `sha256:${c.repeat(64)}`;
const hex = (c) => c.repeat(64);

/** A Grype row of grype.tmpl. */
const g = (id, sev, o = {}) => ({
  id,
  rel: o.rel ?? [],
  sev,
  pkg: o.pkg ?? "openssl",
  ver: o.ver ?? "3.0.1",
  type: o.type ?? "deb",
  art: "art1",
  fix: o.fix ?? "fixed",
  fixv: o.fixv ?? ["3.0.2"],
  kev: o.kev ?? false,
  risk: o.risk ?? 1,
  desc: `${id} in ${o.pkg ?? "openssl"}.`,
  rdesc: "",
  cvss: o.cvss ?? [{ source: "nvd@nist.gov", version: "3.1", score: o.score ?? (sev === "Critical" ? 9.8 : sev === "High" ? 7.5 : 5.0) }],
  rcvss: [],
  ns: o.ns ?? "debian:distro:debian:12",
  mt: "exact-direct-match",
  ...(o.epss === undefined ? {} : { epss: o.epss }),
});
const grype = (rows, eol = null) => [JSON.stringify({ eol }), ...rows.map((r) => JSON.stringify(r))].join("\n");
const SYFT = JSON.stringify({ id: "p1", name: "openssl", version: "3.0.1", type: "deb", licenses: ["Apache-2.0"], purl: "pkg:deb/debian/openssl@3.0.1", layer: "" });

const KEV = g("CVE-2024-1000", "Critical", { kev: true, risk: 90, rel: ["GHSA-aaaa-bbbb-cccc"] });
const HIGH = g("CVE-2024-2000", "High", { risk: 20 });
const LOW = g("CVE-2024-3000", "Low", { risk: 0.1 });
const MEDIUM = g("CVE-2024-4000", "Medium", { risk: 2 });
const NEW_KEV = g("CVE-2025-9000", "High", { kev: true, risk: 80, pkg: "zlib", ver: "1.2.13" });

const step = (name, code, payload) => [`coolify-scan-exit ${name} ${code}`, "coolify-scan-payload", ...(payload === undefined ? [] : [payload])].join("\n");
const DF = "100000000000 100000000000";
const INSPECT_A = step("inspect", 0, `${D("a")}|docker.io/library/nginx@${D("1")}|linux/amd64|200000000`);

/** A rule answers a process whose script holds every string of `match`; `sequence` answers its nth match. */
const tags = (list) => ({ match: ["coolify-scan-oom tags"], output: step("tags", 0, list.join("\n")) });
const digest = (ref, d) => ({ match: [`'image'\\'' '\\''digest'\\'' '\\''${ref}'\\''`], output: step("digest", 0, d) });
const sbom = (c) => ({ match: ["coolify-scan-oom sbom", hex(c)], output: step("sbom", 0) });
const packages = (c) => ({ match: ["coolify-scan-oom packages", hex(c)], output: step("packages", 0, SYFT) });
const grypeOf = (c, rows, eol = null) => ({ match: ["coolify-scan-oom grype", hex(c)], output: step("grype", 0, grype(rows, eol)) });
const common = [
  { match: ["coolify-scan-exit inspect"], output: INSPECT_A },
  { match: ["df -P -B1"], output: DF },
];
const candidate = (c, rows, eol = null) => [sbom(c), packages(c), grypeOf(c, rows, eol)];

const nginx = { build_pack: "dockerimage", image: "nginx", tag: "1.27.1" };
const scan = (o = {}) => ({ image_ref: "nginx:1.27.1", image_id: D("a"), repo_digest: D("1"), rows: [KEV, HIGH], eol: null, base_image_ref: null, builds_image: false, scanned_minutes_ago: 5, candidates: null, ...o });

const runs = [
  {
    id: "update-patch",
    app: nginx,
    scan: scan(),
    state: { is_baseline: false, notified_ids: [] },
    responses: [
      tags(["1.26.0", "1.27.1", "1.27.2", "1.27.3", "1.28.0", "2.0.1", "latest", "1.27.3-alpine", "1.29.0-rc1"]),
      digest("nginx:1.27.1", D("2")),
      digest("nginx:1.27.3", D("3")),
      ...common,
      ...candidate("2", [KEV, HIGH]),
      ...candidate("3", [HIGH]),
    ],
  },
  {
    id: "no-better-major",
    app: nginx,
    scan: scan({ repo_digest: null }),
    state: null,
    responses: [tags(["1.27.1", "1.27.2", "3.0.0"]), digest("nginx:1.27.2", D("3")), digest("nginx:3.0.0", D("5")), ...common, ...candidate("3", [KEV, HIGH, MEDIUM]), ...candidate("5", [HIGH])],
  },
  {
    id: "private-no-login",
    app: { build_pack: "dockerimage", image: "ghcr.io/acme/app", tag: "1.2.3" },
    scan: scan({ image_ref: "ghcr.io/acme/app:1.2.3" }),
    state: { is_baseline: false, notified_ids: [] },
    responses: [{ match: ["coolify-scan-oom tags"], output: step("tags", 1) }, { match: [".docker/config.json"], output: "{}" }],
  },
  {
    id: "private-login",
    app: { build_pack: "dockerimage", image: "ghcr.io/acme/app", tag: "1.2.3" },
    scan: scan({ image_ref: "ghcr.io/acme/app:1.2.3" }),
    state: { is_baseline: false, notified_ids: [] },
    responses: [
      { match: ["coolify-scan-oom tags"], sequence: [{ output: step("tags", 1) }, { output: step("tags", 0, "1.2.3\n1.2.4") }] },
      { match: [".docker/config.json"], output: JSON.stringify({ auths: { "ghcr.io": { auth: Buffer.from("robot:not-a-real-token").toString("base64") } } }) },
      digest("ghcr.io/acme/app:1.2.3", D("1")),
      digest("ghcr.io/acme/app:1.2.4", D("3")),
      ...common,
      ...candidate("3", []),
    ],
  },
  {
    id: "daily-limit",
    app: nginx,
    scan: scan(),
    state: { is_baseline: false, notified_ids: ["cve-2024-1000"] },
    daily_today: 20,
    responses: [tags(["1.27.1", "1.27.3", "1.28.0"]), digest("nginx:1.27.1", D("2")), digest("nginx:1.27.3", D("3")), digest("nginx:1.28.0", D("4")), ...common],
  },
  {
    id: "lock-busy",
    app: nginx,
    scan: scan(),
    state: { is_baseline: false, notified_ids: [] },
    lock_held: true,
    responses: [tags(["1.27.1", "1.27.3"]), digest("nginx:1.27.1", D("1")), digest("nginx:1.27.3", D("3"))],
  },
  {
    id: "not-a-version",
    app: { build_pack: "dockerimage", image: "nginx", tag: "latest" },
    scan: scan({ image_ref: "nginx:latest" }),
    state: { is_baseline: true, notified_ids: [] },
    responses: [digest("nginx:latest", D("1"))],
  },
  {
    id: "sbom-reused",
    app: nginx,
    scan: scan({ repo_digest: null }),
    state: { is_baseline: false, notified_ids: [] },
    sboms: ["3"],
    responses: [tags(["1.27.1", "1.27.3"]), digest("nginx:1.27.3", D("3")), grypeOf("3", [HIGH])],
  },
  {
    id: "eol-only",
    app: nginx,
    scan: scan({ repo_digest: null, rows: [LOW], eol: { name: "debian", version: "10" } }),
    state: { is_baseline: false, notified_ids: [] },
    responses: [tags(["1.27.1", "1.28.0"]), digest("nginx:1.28.0", D("4")), ...common, ...candidate("4", [LOW])],
  },
  {
    id: "new-exploit-in-candidate",
    app: nginx,
    scan: scan({ repo_digest: null }),
    state: { is_baseline: false, notified_ids: [] },
    responses: [tags(["1.27.1", "1.27.4"]), digest("nginx:1.27.4", D("3")), ...common, ...candidate("3", [HIGH, NEW_KEV])],
  },
  {
    id: "dockerfile-base",
    app: { build_pack: "dockerfile", image: null, tag: null },
    scan: scan({ image_ref: "a1parityimageapp00000001:0123abcd", repo_digest: null, base_image_ref: "node:20.1.0", builds_image: true }),
    state: { is_baseline: false, notified_ids: [] },
    responses: [tags(["20.1.0", "20.2.0", "22.0.0"]), digest("node:20.1.0", D("6")), digest("node:20.2.0", D("7")), ...common, ...candidate("6", [KEV]), ...candidate("7", [])],
  },
  {
    id: "nothing-relevant",
    app: nginx,
    scan: scan({ rows: [LOW] }),
    state: { is_baseline: false, notified_ids: [] },
    responses: [],
  },
];

/** ScanNotifications::afterScan() alone, as ScanImage calls it after a scan (no version check runs). */
const after = [
  { id: "held", app: nginx, scan: scan({ scanned_minutes_ago: 1 }), state: { is_baseline: false, notified_ids: [] }, options: {} },
  { id: "gave-up", app: nginx, scan: scan({ scanned_minutes_ago: 1 }), state: { is_baseline: false, notified_ids: [] }, options: { candidateCheck: true, checkGaveUp: true } },
  { id: "hold-over", app: nginx, scan: scan({ scanned_minutes_ago: 90 }), state: { is_baseline: false, notified_ids: [] }, options: { candidateCheck: true } },
  { id: "baseline", app: nginx, scan: scan(), state: null, options: {} },
  { id: "already-notified", app: nginx, scan: scan({ scanned_minutes_ago: 90 }), state: { is_baseline: false, notified_ids: ["ghsa-aaaa-bbbb-cccc"] }, options: {} },
  { id: "baseline-rescan", app: nginx, scan: scan({ scanned_minutes_ago: 90, deployment: true }), state: { is_baseline: true, notified_ids: [], baseline_deployment: true, created_minutes_ago: 30 }, options: {} },
  { id: "baseline-old", app: nginx, scan: scan({ scanned_minutes_ago: 90, deployment: true }), state: { is_baseline: true, notified_ids: [], baseline_deployment: true, created_minutes_ago: 300 }, options: {} },
];

const tagCases = [
  ["1.27.1", ["1.26.0", "1.27.1", "1.27.2", "1.27.3", "1.28.0", "2.0.1", "latest", "1.27.3-alpine", "1.29.0-rc1"]],
  ["15-alpine", ["15-alpine", "15.4-alpine", "15.5-alpine", "16-alpine", "16.1-alpine", "15"]],
  ["15.4-alpine", ["15.4-alpine", "15.5-alpine", "15.10-alpine", "16.0-alpine", "16-alpine"]],
  ["v1.2", ["v1.2", "v1.3", "v1.10", "v2.0", "1.9", "v1.3-beta1", "v1.4.sig"]],
  ["8.0.40", ["8.0.40", "8.0.45", "8.0.41", "8.4.3", "9.1.0", "9.1"]],
  ["latest", ["1.0", "2.0"]],
  ["sha-3f2a1c", ["sha-3f2a1c"]],
  ["release-1.2", ["release-1.2", "release-1.3"]],
  ["1", ["1", "2", "1.5", "3", "10"]],
  ["2024.01.15", ["2024.01.15", "2024.02.01", "2025.01.01"]],
  ["1.2.3", ["1.2.3", "1.2.3", "01.2.4", "1.2.4"]],
  ["1.0.0+build1", ["1.0.0+build1", "1.0.1+build1", "1.1.0+build1"]],
  ["v1", ["v1", "v1.1", "v2", "sha256-abc"]],
  ["edge", ["edge"]],
  ["1.2.3_x", ["1.2.3_x", "1.2.4_x", "2.0.0_x"]],
];

const f = (row) => row;
const evaluator = [
  { id: "fixes-kev", current: [KEV, HIGH], candidate: [HIGH], countMedium: false },
  { id: "adds-kev", current: [KEV, HIGH], candidate: [NEW_KEV], countMedium: false },
  { id: "fewer", current: [HIGH, MEDIUM], candidate: [MEDIUM], countMedium: true },
  { id: "same", current: [HIGH], candidate: [HIGH], countMedium: false },
  { id: "eol-left", current: [HIGH], candidate: [HIGH], countMedium: false, currentEol: { name: "debian", version: "10" }, candidateEol: null },
  { id: "eol-new", current: [HIGH], candidate: [], countMedium: false, currentEol: null, candidateEol: { name: "alpine", version: "3.10" } },
  { id: "alias", current: [KEV], candidate: [g("GHSA-AAAA-BBBB-CCCC", "Critical", { kev: true })], countMedium: false },
  { id: "medium-epss", current: [g("CVE-2024-5000", "Medium", { epss: 0.5 })], candidate: [], countMedium: false },
].map((c) => ({ ...c, current: grype(c.current.map(f)), candidate: grype(c.candidate.map(f)) }));

const auth = (s) => Buffer.from(s).toString("base64");
const registry = [
  { id: "none", config: null, registry: "ghcr.io" },
  { id: "not-json", config: "nope", registry: "ghcr.io" },
  { id: "auth", config: JSON.stringify({ auths: { "ghcr.io": { auth: auth("u:p") } } }), registry: "ghcr.io" },
  { id: "hub", config: JSON.stringify({ auths: { "https://index.docker.io/v1/": { auth: auth("u:p") } } }), registry: "docker.io" },
  { id: "username-password", config: JSON.stringify({ auths: { "registry.example.com:5000": { username: "u", password: "p" } } }), registry: "registry.example.com:5000" },
  { id: "bad-auth", config: JSON.stringify({ auths: { "ghcr.io": { auth: auth("nocolon") } } }), registry: "ghcr.io" },
  { id: "store", config: JSON.stringify({ credsStore: "desktop", auths: { "ghcr.io": { auth: auth("u:p") } } }), registry: "ghcr.io" },
  { id: "helper", config: JSON.stringify({ credHelpers: { "https://GHCR.io/": "gh" }, auths: { "ghcr.io": { auth: auth("u:p") } } }), registry: "ghcr.io" },
  { id: "other", config: JSON.stringify({ auths: { "quay.io": { auth: auth("u:p") } } }), registry: "ghcr.io" },
];

process.stdout.write(JSON.stringify({ tags: tagCases.map(([current, list], i) => ({ id: `t${i + 1}`, current, tags: list })), evaluator, registry, runs, after }, null, 2) + "\n");
