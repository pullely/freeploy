// Writes cases.json (see README.md): node cases.mjs > cases.json. The inputs only; goldens.json is Coolify's answer.
const hex = "a".repeat(40) + "0123456789abcdef01234567";
const hex2 = "b".repeat(64);
const auth = (key) => Buffer.from(JSON.stringify({ auths: { [key]: { auth: Buffer.from("u:p").toString("base64") } } })).toString("base64");
const servers = {
  default: { user: "root", settings: {}, metadata: null },
  tuned: { user: "root", settings: { image_scan_memory_mb: 2048, image_scan_syft_timeout: 3600, image_scan_grype_timeout: 300, image_scan_cpus: 2.0 }, metadata: { cpus: 8, memory_bytes: 17179869184 } },
  small: { user: "root", settings: { image_scan_memory_mb: 4096, image_scan_syft_timeout: 99999, image_scan_grype_timeout: 1, image_scan_cpus: 4.0 }, metadata: { cpus: 1, memory_bytes: 536870912 } },
  half: { user: "root", settings: { image_scan_cpus: 0.5, image_scan_syft_timeout: 1200 }, metadata: { cpus: 2, memory_bytes: 3221225472 } },
  nonroot: { user: "ubuntu", settings: { image_scan_memory_mb: 1024 }, metadata: { cpus: 4 } },
};
const run = "abcd1234efgh5678ijkl9012";
const commands = [];
const add = (id, method, args = [], server = "default", runId = run) => commands.push({ id, server, runId, method, args });
for (const s of Object.keys(servers)) {
  add(`prepare-${s}`, "prepare", [], s);
  add(`dbUpdate-${s}`, "dbUpdate", [], s);
  add(`dbStatus-${s}`, "dbStatus", [], s);
  add(`pull-${s}`, "pull", ["nginx:1.27"], s);
  add(`sbomFromLocal-${s}`, "sbomFromLocal", ["ghcr.io/acme/app:main", hex], s);
  add(`grype-${s}`, "grype", [hex], s);
  add(`packages-${s}`, "packages", [hex], s);
}
add("scannerImages", "scannerImages");
add("inspect", "inspect", ["nginx:1.27"]);
add("inspect-digest", "inspect", ["ghcr.io/acme/app@sha256:" + hex2]);
add("inspect-invalid", "inspect", ["Not An Image"]);
add("pull-registry", "pull", ["registry.example.com:5000/team/app:v1.2.3"]);
add("pull-invalid", "pull", ["nginx:bad tag"]);
add("diskFree", "diskFree");
add("diskUsage", "diskUsage");
add("sbomFromLocal-invalid-id", "sbomFromLocal", ["nginx", "xyz"]);
add("sbomFromLocal-invalid-ref", "sbomFromLocal", ["NGINX!!", hex]);
add("hostPackagesSize", "hostPackagesSize");
add("sbomFromHost", "sbomFromHost");
add("sbomFromHost-tuned", "sbomFromHost", [], "tuned");
add("sbomFromRegistry", "sbomFromRegistry", ["nginx:1.27", "linux/amd64", "candidate-1", null]);
add("sbomFromRegistry-auth", "sbomFromRegistry", ["ghcr.io/acme/app:1.0", "linux/arm64/v8", "candidate-2", auth("ghcr.io")]);
add("sbomFromRegistry-auth-hub", "sbomFromRegistry", ["acme/app:1.0", "linux/amd64", "c3", auth("https://index.docker.io/v1/")]);
add("sbomFromRegistry-auth-wrong", "sbomFromRegistry", ["ghcr.io/acme/app:1.0", "linux/amd64", "c4", auth("docker.io")]);
add("sbomFromRegistry-auth-bad", "sbomFromRegistry", ["ghcr.io/acme/app:1.0", "linux/amd64", "c5", "not base64!"]);
add("sbomFromRegistry-auth-two", "sbomFromRegistry", ["ghcr.io/acme/app:1.0", "linux/amd64", "c6", Buffer.from(JSON.stringify({ auths: { "ghcr.io": {}, "docker.io": {} } })).toString("base64")]);
add("sbomFromRegistry-auth-helpers", "sbomFromRegistry", ["ghcr.io/acme/app:1.0", "linux/amd64", "c7", Buffer.from(JSON.stringify({ auths: { "ghcr.io": {} }, credsStore: "x" })).toString("base64")]);
add("sbomFromRegistry-platform", "sbomFromRegistry", ["nginx", "Linux/AMD64", "c8", null]);
add("sbomFromRegistry-name", "sbomFromRegistry", ["nginx", "linux/amd64", "-bad", null]);
add("grype-host", "grype", ["host"]);
add("grype-host-tuned", "grype", ["host"], "tuned");
add("grype-invalid", "grype", ["../etc"]);
add("packages-host", "packages", ["host"]);
add("tags", "tags", ["nginx", null]);
add("tags-auth", "tags", ["ghcr.io/acme/app", auth("ghcr.io")]);
add("tags-auth-nonroot", "tags", ["ghcr.io/acme/app", auth("https://ghcr.io/")], "nonroot");
add("digest", "digest", ["nginx:1.27", null, null]);
add("digest-platform", "digest", ["nginx:1.27", "linux/amd64", null]);
add("digest-auth", "digest", ["ghcr.io/acme/app:1.0", "linux/arm64", auth("ghcr.io")]);
add("cleanup", "cleanup");
add("deleteScannerData", "deleteScannerData");
add("runningContainers", "runningContainers");
add("deleteSboms", "deleteSboms", [["sha256:" + hex, "sha256:" + hex2]]);
add("deleteSboms-empty", "deleteSboms", [[]]);
add("deleteSboms-invalid", "deleteSboms", [["sha256:xyz"]]);
add("runid-short", "cleanup", [], "default", "abc");
add("runid-upper", "cleanup", [], "default", "ABCDEFGH12");
add("runid-8", "cleanup", [], "default", "abcdefgh");

const M = "coolify-scan-exit";
const parseOutput = [
  { id: "empty", output: "" },
  { id: "null", output: null },
  { id: "markers", output: `${M} pull-syft 0\n${M} pull-grype 125\r\n${M} db-volume 0\nnoise\n${M} BAD 1\n${M} grype 0 1234\n${M} grype 1  99` },
  { id: "payload", output: `${M} grype 0 42\ncoolify-scan-oom grype\ncoolify-scan-oom grype\ncoolify-scan-oom sbom\ncoolify-scan-payload\n{"eol":null}\n${M} grype 137\n{"id":"CVE-1"}` },
  { id: "payload-crlf", output: `${M} inspect 0\r\ncoolify-scan-payload\r\nsha256:x|y|linux/amd64|12\r\n` },
  { id: "two-separators", output: `${M} a 0\ncoolify-scan-payload\nx\ncoolify-scan-payload\ny` },
];
const readPayload = [
  { id: "small", result: { code: 0, size: 10, payload: "a\nb\n", exit_codes: { grype: 0 }, oom: [] } },
  { id: "size-over", result: { code: 0, size: 10485761, payload: "line1\nline2\npartial", exit_codes: { grype: 0 }, oom: [] } },
  { id: "size-over-no-newline", result: { code: 0, size: 20000000, payload: "partial", exit_codes: { grype: 0 }, oom: [] } },
  { id: "null-size", result: { code: 0, size: null, payload: "x\ny", exit_codes: { grype: 0 }, oom: [] } },
];

const cvss = (source, version, score) => ({ source, version, score });
const f = (o) => ({ id: "CVE-2024-0001", rel: [], sev: "High", pkg: "openssl", ver: "3.0.1", type: "deb", art: "abc123", fix: "fixed", fixv: ["3.0.2"], kev: false, risk: 1.5, desc: "", rdesc: "", cvss: [], rcvss: [], ns: "debian:distro:debian:12", mt: "exact-direct-match", ...o });
const rows = [
  { eol: { name: "debian", version: "10" } },
  f({ desc: "A buffer overflow in OpenSSL allows remote attackers to execute code. More text here.", cvss: [cvss("nvd@nist.gov", "3.1", 9.8), cvss("security@debian.org", "3.0", 7.5)], epss: 0.25 }),
  f({ id: "GHSA-xxxx-yyyy-zzzz", rel: ["CVE-2023-12345", "GHSA-xxxx-yyyy-zzzz", "CVE-2023-12345", ""], sev: "Negligible", pkg: "lodash", ver: "4.17.20", type: "npm", fix: "fixed", fixv: [], sugg: "4.17.21", desc: "**Prototype pollution** in `lodash` via [merge](https://example.com/x). See https://nvd.nist.gov/vuln.", rdesc: "", ns: "github:language:javascript", rcvss: [cvss("nvd@nist.gov", "3.1", 7.4)], kev: true, risk: 50 }),
  f({ id: "CVE-2022-9999", sev: "Medium", fix: "not-fixed", fixv: [], desc: "[1.0.9-10.0.1] - Fix CVE-2022-9999 [Orabug: 1234]", rdesc: "Issue summary: The function frobnicate() could crash when given a crafted input. Impact summary: denial of service.", ns: "nvd:cpe", cvss: [cvss("nvd", "2.0", 5.0), cvss("vendor", "3.1", 0), cvss("nvd@nist.gov", "4.0", 6.1)], risk: 0.1 }),
  f({ id: "bad id with spaces", sev: "Critical" }),
  f({ id: "CVE-2021-1111", sev: "Weird", fix: "wont-fix", fixv: ["1"], desc: "Short", rdesc: "Also short", epss: "0.5", risk: "2" }),
  f({ id: "CVE-2021-2222", sev: "LOW", fix: "fixed", fixv: ["9.9", "10"], desc: "Description: an issue was discovered in e.g. the parser. It is bad.", cvss: [cvss("nvd@nist.gov", "3.0", 5.5), cvss("NVD", "3.0", 6.5)], risk: null }),
  "not json at all",
  "[1,2,3]",
  JSON.stringify({ id: "CVE-2020-3333", deep: [[[[[[[[[1]]]]]]]]] }),
  f({ id: "CVE-2020-4444", pkg: "linux-image-6.1", ver: "6.1.0", desc: "In the Linux kernel, the following vulnerability has been resolved: net: fix a use after free in the socket layer when closing (CVE-2020-4444)", sev: "high", cvss: "x", rcvss: [1, { score: "7", version: "3.1", source: "nvd@nist.gov" }] }),
  { eol: { name: "ubuntu\u0007", version: 20.04 }, id: "CVE-x" },
  f({ id: "CVE-2020-5555", pkg: "a‮pkg", ver: "1\u0000", desc: "## Heading line with enough words to qualify as a title here\nsecond line", sev: "critical", fix: "unknown" }),
  f({ id: "ALAS-2023-1234", rel: ["CVE-2023-1111"], desc: "- removed stuff", rdesc: "Package updates are available for Amazon Linux 2 that fix the following vulnerabilities: CVE-2023-1111: A flaw was found in curl.", sev: "Medium" }),
  f({ id: "CVE-2019-0001", desc: "x".repeat(10) + " " + "word ".repeat(40) + "end of a long sentence without a full stop that keeps going and going beyond the limit of characters", sev: "medium" }),
];
const grype = [
  { id: "mixed", rows },
  { id: "eol-last", rows: [rows[1], rows[2], { eol: null }] },
  { id: "eol-invalid", rows: [{ eol: "debian" }, { eol: { name: "" } }] },
  { id: "empty", ndjson: "" },
  { id: "blank-lines", ndjson: "\n\n  \n" },
  { id: "truncated", rows: [f({ id: "CVE-1-1", risk: 99 }), f({ id: "CVE-1-2", risk: 5, epss: 0.5, cvss: [cvss("nvd", "3.1", 8)] }), f({ id: "CVE-1-3", risk: 1, kev: true }), f({ id: "CVE-1-4", risk: 100 }), f({ id: "CVE-1-5", risk: 100 })], limit: 3 },
  { id: "at-limit", rows: [f({ id: "CVE-1-1" }), f({ id: "CVE-1-2" })], limit: 2 },
];
const pkg = (o) => ({ id: "p1", name: "openssl", version: "3.0.1", type: "deb", licenses: ["Apache-2.0"], purl: "pkg:deb/debian/openssl@3.0.1", layer: "sha256:" + hex2, ...o });
const syft = [
  { id: "mixed", rows: [pkg({}), pkg({ id: "", name: "x" }), pkg({ id: "p2", name: "" }), { layers: ["a"] }, pkg({ id: "p3", name: "musl\u0001", version: 1.2, licenses: ["MIT", "", 5, null, ...Array.from({ length: 40 }, (_, i) => `L${i}`)], purl: null, layer: null }), "garbage", pkg({ id: "p4", licenses: "MIT" })] },
  { id: "limit", rows: [pkg({ id: "a" }), pkg({ id: "b" }), pkg({ id: "c" })], limit: 2 },
  { id: "limit-exact", rows: [pkg({ id: "a" }), pkg({ id: "b" }), "bad"], limit: 2 },
  { id: "empty", ndjson: "" },
];
const titles = [
  { id: "plain", description: "A flaw was found in libfoo. An attacker could crash it.", related: null, package: "libfoo", version: "1.0", severity: "high" },
  { id: "short", description: "Too short", related: "also too", package: "", version: "", severity: "" },
  { id: "changelog-related", description: "[2.3] - fixed it", related: "The xyz component in Foo before 2.3 allows remote attackers to cause harm.", package: "foo", version: "2.2", severity: "medium" },
  { id: "eg", description: "Some parsers, e.g. the XML one, allow injection. Next sentence.", related: null, package: "p", version: "1", severity: "low" },
  { id: "markdown", description: "### Impact\n__Remote code execution__ is possible in `server` via ~~old~~ (https://x.y/z) www.example.com/path. Other.", related: null, package: "p", version: "1", severity: "critical" },
  { id: "long", description: "word ".repeat(60), related: null, package: "p", version: "1", severity: "low" },
  { id: "null", description: null, related: null, package: "p q", version: "  1  ", severity: "unknown" },
  { id: "unicode", description: "Ein Fehler in Ümlaut-Bibliothek erlaubt Angriffe! Über weitere Dinge.", related: null, package: "ü", version: "1", severity: "high" },
  { id: "ie", description: "Inputs, i.e. untrusted Ones, may crash. Done here.", related: null, package: "p", version: "1", severity: "low" },
  { id: "urls-punct", description: "See https://example.com/a), and http://b.c/d. for more details about this problem here.", related: null, package: "p", version: "1", severity: "low" },
];
console.log(JSON.stringify({ servers, commands, parseOutput, readPayload, grype, syft, titles }, null, 1));
