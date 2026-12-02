// Writes cases.json, the inputs of emit.php (see README.md): `node cases.mjs > cases.json`.
const row = (id, sev, extra = {}) => ({
  id, rel: [], sev, pkg: "openssl", ver: "3.0.1", type: "deb", art: "art1", fix: "fixed", fixv: ["3.0.2"], kev: false, risk: 20, desc: `${id} in openssl.`, rdesc: "",
  cvss: [{ source: "nvd@nist.gov", version: "3.1", score: 7.5 }], rcvss: [], ns: "debian:distro:debian:12", mt: "exact-direct-match", ...extra,
});
const ROWS = [row("CVE-2024-1000", "Critical", { rel: ["GHSA-aaaa-bbbb-cccc"], kev: true, risk: 90, cvss: [{ source: "nvd@nist.gov", version: "3.1", score: 9.8 }] }), row("CVE-2024-2000", "High")];
const ROWS_PLAIN = [row("CVE-2024-2000", "High"), row("CVE-2024-3000", "High", { risk: 10 })];
const CANDIDATE = `nginx:1.27.3@sha256:${"3".repeat(64)}`;
const checked = (fixed) => ({
  status: "ok",
  checked_at: "2026-11-20T09:11:12+00:00",
  error: null,
  tags_truncated: false,
  entries: [{ ref: "nginx:1.27.3", digest: `sha256:${"3".repeat(64)}`, kind: "line", better: true, fixed_ids: fixed, fixes: { critical: 1, high: 0, medium: 0 }, added: 0, left: { critical: 0, high: 1, medium: 0 }, eol: null, scanned_at: "2026-11-20T09:11:12+00:00" }],
});
const scan = (over = {}) => ({ rows: ROWS, candidates: checked(["CVE-2024-1000", "GHSA-aaaa-bbbb-cccc"]), scanned_minutes_ago: 60, created_minutes_ago: 60, ...over });
const named = { is_baseline: false, notified_ids: ["CVE-2024-1000"], digest_ids: ["CVE-2024-1000", "CVE-2024-2000"], notified_candidates: [CANDIDATE] };

const cases = {
  cron: [0, 1, 59, 60, 119, 120, 121, 4321],
  runs: [
    { id: "new problems", scan: scan(), state: { is_baseline: false } },
    { id: "already named", scan: scan(), state: named },
    { id: "a new fixing version", scan: scan(), state: { ...named, notified_candidates: [] } },
    { id: "baseline", scan: scan(), state: { is_baseline: true, digest_ids: [] } },
    { id: "no state", scan: scan(), state: null },
    { id: "check pending", scan: scan({ candidates: null, created_minutes_ago: 30 }), state: { is_baseline: false } },
    { id: "check needed, signal fix", scan: scan({ candidates: null, created_minutes_ago: 30 * 60, scanned_minutes_ago: 30 * 60 }), state: { is_baseline: false } },
    { id: "check needed, held", scan: scan({ rows: ROWS_PLAIN, candidates: null, created_minutes_ago: 30 * 60, scanned_minutes_ago: 30 * 60 }), state: { is_baseline: false } },
    { id: "check needed, reported", scan: scan({ rows: ROWS_PLAIN, candidates: null, created_minutes_ago: 30 * 60, scanned_minutes_ago: 30 * 60 }), state: { is_baseline: false, check_reported: true, held_digests: 1 } },
    { id: "check needed, released", scan: scan({ rows: ROWS_PLAIN, candidates: null, created_minutes_ago: 30 * 60, scanned_minutes_ago: 30 * 60 }), state: { is_baseline: false, check_reported: true, held_digests: 3 } },
    {
      id: "ignores and a failing server",
      scan: scan(),
      state: named,
      ignores: [
        { uuid: "ign1", team_wide: false, id: "CVE-2024-9000", package: "zlib", expires_in_hours: 72 },
        { uuid: "ign2", team_wide: true, id: null, package: "bash", expires_in_hours: 24 },
        { uuid: "ign3", team_wide: true, id: "CVE-2024-9001", package: null, expires_in_hours: 24 * 9 },
        { uuid: "ign4", team_wide: true, id: "CVE-2024-9002", package: null, expires_in_hours: 48, named: true },
      ],
      failures: { days: 2, last: "2026-11-20", notified: false },
    },
    { id: "named before", scan: scan(), state: named, ignores: [{ uuid: "ign4", team_wide: true, id: "CVE-2024-9002", package: null, expires_in_hours: 48, named: true }], failures: { days: 3, last: "2026-11-20", notified: true } },
    { id: "one failed day", scan: scan(), state: named, failures: { days: 1, last: "2026-11-20", notified: false } },
  ],
};
process.stdout.write(JSON.stringify(cases, null, 2) + "\n");
