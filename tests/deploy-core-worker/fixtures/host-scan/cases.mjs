// Writes cases.json, the inputs of emit.php (see README.md): `node cases.mjs > cases.json`.
const row = (id, pkg, ver, sev, extra = {}) => ({
  id, rel: [], sev, pkg, ver, type: "deb", art: `art-${id}`, fix: "not-fixed", fixv: [], kev: false, risk: 1, desc: `${id} in ${pkg}.`, rdesc: "",
  cvss: [], rcvss: [], ns: "debian:distro:debian:12", mt: "exact-direct-match", ...extra,
});
const fixed = (v) => ({ fix: "fixed", fixv: [v] });

const ROWS = [
  row("CVE-2026-0001", "openssl", "3.0.1", "High", { ...fixed("3.0.2"), risk: 20, cvss: [{ source: "nvd@nist.gov", version: "3.1", score: 7.5 }] }),
  row("CVE-2026-0002", "libc6", "2.36-9", "Critical", { kev: true, risk: 50 }),
  row("CVE-2026-0003", "curl", "7.88.1", "High", { epss: 0.5, risk: 40, cvss: [{ source: "nvd@nist.gov", version: "3.1", score: 8.1 }] }),
  row("CVE-2026-0004", "zlib1g", "1.2.13", "Low"),
  row("CVE-2026-0005", "linux-image-6.1.0-10-amd64", "6.1.38-1", "Critical", { kev: true, risk: 99 }),
  row("CVE-2026-0006", "linux-image-6.1.0-13-amd64", "6.1.55-1", "High", { ...fixed("6.1.55-2"), risk: 30 }),
  row("CVE-2026-0007", "bash", "5.2", "Medium", { ...fixed("5.2.1"), risk: 5 }),
  row("CVE-2026-0008", "dpkg", "1.21", "Critical", { ns: "nvd:cpe", mt: "cpe-match" }),
  row("CVE-2026-0009", "tar", "1.34", "Unknown", { kev: true, risk: 3 }),
  row("CVE-2026-0010", "perl", "5.36", "Critical", { ...fixed("5.36.1"), risk: 60 }),
];
const grype = (rows, eol = { name: "debian", version: "10" }) => `coolify-scan-exit grype 0 1000\ncoolify-scan-payload\n${[JSON.stringify({ eol }), ...rows.map((r) => JSON.stringify(r))].join("\n")}`;
const DB_OK = { match: ["db-status"], output: 'coolify-scan-exit db-status 0 60\ncoolify-scan-payload\n{"valid":true,"built":"2026-11-20T04:00:00Z","schemaVersion":"v6"}' };
const happy = (over = {}) => [
  DB_OK,
  { match: ["packages-size"], output: "coolify-scan-exit packages-size 0 2048" },
  { match: ["df -P -B1"], output: "100000000000 100000000000" },
  { match: ["dir:/in/host"], output: "coolify-scan-exit copy 0\ncoolify-scan-exit sbom 0" },
  { match: ["sbom:/sbom/sbom.json"], output: grype(ROWS) },
  { match: ["uname -r"], output: "6.1.0-13-amd64\n" },
].map((r) => over[r.match[0]] ?? r);

const cases = {
  runs: [
    { id: "scanned", responses: happy() },
    { id: "no running kernel", responses: happy({ "uname -r": { match: ["uname -r"], output: "" } }) },
    { id: "no package database", responses: happy({ "dir:/in/host": { match: ["dir:/in/host"], output: "coolify-scan-exit copy 1" } }) },
    { id: "no package database, sbom reported", responses: happy({ "dir:/in/host": { match: ["dir:/in/host"], output: "coolify-scan-exit copy 1\ncoolify-scan-exit sbom 0" } }) },
    { id: "copy did not run", responses: happy({ "dir:/in/host": { match: ["dir:/in/host"], output: "coolify-scan-exit sbom 0" } }) },
    { id: "database too old", responses: [{ match: ["db-status"], output: 'coolify-scan-exit db-status 0 60\ncoolify-scan-payload\n{"valid":true,"built":"2026-11-10T04:00:00Z"}' }] },
    { id: "disk full", responses: happy({ "df -P -B1": { match: ["df -P -B1"], output: "100 100" } }) },
    { id: "grype out of memory", responses: happy({ "sbom:/sbom/sbom.json": { match: ["sbom:/sbom/sbom.json"], output: "coolify-scan-oom grype\ncoolify-scan-exit grype 137" } }) },
    { id: "size unknown, the last result kept", stored: { summary: { critical: 1 }, findings: [{ id: "CVE-OLD" }] }, responses: happy({ "packages-size": { match: ["packages-size"], output: "coolify-scan-exit packages-size 1 20" } }) },
    { id: "lock held", lock_held: true, responses: [] },
    { id: "scanning off", enabled: false, responses: [] },
  ],
};
process.stdout.write(JSON.stringify(cases, null, 2) + "\n");
