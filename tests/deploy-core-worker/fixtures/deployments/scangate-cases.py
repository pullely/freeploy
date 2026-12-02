"""DP-219: writes the `scangate.*` runs of cases.json — deployments with image scanning on (DeploymentImageScan inside
ApplicationDeploymentJob): the deploy gate of a Docker image, a Dockerfile build and a Docker Compose application in its
modes ("on", "strict", off), a scan that cannot run under "If the scan cannot run" (deploy or block), a scan stored before
(reused), the baseline and the problems the running image has too, a rollback, "Deploy anyway" (also of the blocked image
by its digest), the start pins of a security update, the scan queued after a start, and the Compose image overrides a
Compose file no longer names. Each run is an existing run with `imageScan` (the scan rules, stored scans, start pins and
the user of "Deploy anyway", which the emitter makes) and the answers of the scanner's commands. The emitter records
under `imageScan` the gate's result on the deployment, the application's scans and the scan jobs it queued. Replaces the
earlier `scangate.*` runs and leaves every other run as it is.

    python3 scangate-cases.py cases.json
"""
import copy
import json
import sys

HEX = "a" * 64
OTHER_HEX = "b" * 64
DIGEST = "sha256:" + "d" * 64
OLD_DIGEST = "sha256:" + "e" * 64
PIN_DIGEST = "sha256:" + "f" * 64
BUILT = "2026-11-19T10:00:00Z"
M = "coolify-scan-exit"


def finding(id, severity, pkg="openssl", version="3.0.1", fix=None, kev=False, epss=None, score=None, aliases=None):
    """One Grype row as ScannerCommands' template writes it."""
    return {
        "id": id,
        "rel": aliases or [],
        "sev": severity,
        "pkg": pkg,
        "ver": version,
        "type": "deb",
        "art": "art-" + id.lower(),
        "fix": "fixed" if fix else "not-fixed",
        "fixv": [fix] if fix else [],
        "kev": kev,
        **({"epss": epss} if epss is not None else {}),
        "risk": 90 if kev else 10,
        "desc": f"A flaw in {pkg}.",
        "rdesc": "",
        "cvss": [{"source": "nvd@nist.gov", "version": "3.1", "score": score}] if score is not None else [],
        "rcvss": [],
        "ns": "debian:distro:debian:12",
        "mt": "exact-direct-match",
    }


KEV = finding("CVE-2026-0001", "Critical", kev=True, score=9.8, fix="3.0.2")
LOW = finding("CVE-2026-0002", "Low", pkg="zlib", version="1.2")
FIXABLE = finding("CVE-2026-0003", "High", pkg="curl", version="8.0.0", fix="8.0.1", score=7.5)


def grype(rows, eol=None):
    payload = "\n".join([json.dumps({"eol": eol})] + [json.dumps(r) for r in rows])
    return f"{M} grype 0 {len(payload)}\ncoolify-scan-payload\n{payload}"


SYFT = json.dumps({"id": "p1", "name": "openssl", "version": "3.0.1", "type": "deb", "licenses": ["Apache-2.0"], "purl": "pkg:deb/debian/openssl@3.0.1", "layer": ""})


def scanner(rows, name="nginx", hex=HEX, eol=None, grype_output=None):
    """The scanner's answers: the database, the image, the disk, the SBOM, the packages and Grype's report."""
    return [
        {"match": f"{M} db-status", "output": f'{M} db-status 0 60\ncoolify-scan-payload\n{{"valid":true,"built":"{BUILT}","schemaVersion":"v6"}}'},
        {"match": "{{range .RepoDigests}}", "output": f"sha256:{hex} {name}@{DIGEST} \n"},
        {"match": f"{M} inspect", "output": f"{M} inspect 0\ncoolify-scan-payload\nsha256:{hex}|{name}@{DIGEST}|linux/amd64|1000"},
        {"match": "df -P -B1", "output": "107374182400 107374182400"},
        {"match": "docker save", "output": f"{M} save 0\n{M} sbom 0"},
        {"match": "syft.tmpl", "output": f"{M} packages 0 {len(SYFT)}\ncoolify-scan-payload\n{SYFT}"},
        {"match": "grype.tmpl", "output": grype_output if grype_output is not None else grype(rows, eol)},
    ]


def image(ref, name, hex, rows):
    """The answers for one image of several: its inspect by the gate and by the scanner, and its Grype report."""
    return [
        {"match": "{{end}}' '" + ref + "'", "output": f"sha256:{hex} {name}@{DIGEST} \n"},
        {"match": "--format '{{.Id}}' '" + ref + "'", "output": f"{M} inspect 0\ncoolify-scan-payload\nsha256:{hex}|{name}@{DIGEST}|linux/amd64|1000"},
        # The package list reads the same SBOM: answered first.
        {"match": "syft.tmpl", "output": f"{M} packages 0 {len(SYFT)}\ncoolify-scan-payload\n{SYFT}"},
        {"match": f"sboms/{hex}.json,dst=/sbom", "output": grype(rows)},
    ]


def stored(finding_row):
    """The finding as a scan row stores it (Finding::toArray() of the parsed Grype row)."""
    return {
        "id": finding_row["id"],
        "aliases": finding_row["rel"],
        "severity": finding_row["sev"].lower(),
        "package": finding_row["pkg"],
        "version": finding_row["ver"],
        "type": finding_row["type"],
        "artifactId": finding_row["art"],
        "fixedIn": finding_row["fixv"][0] if finding_row["fixv"] else None,
        "fixState": finding_row["fix"],
        "kev": finding_row["kev"],
        "epss": None,
        "risk": float(finding_row["risk"]),
        "summary": finding_row["desc"],
        "layer": "app",
        "cvssScore": finding_row["cvss"][0]["score"] if finding_row["cvss"] else None,
        "title": "",
        "displayId": finding_row["id"],
        "namespace": finding_row["ns"],
        "matchType": finding_row["mt"],
    }


def scan_row(rows, hex=OTHER_HEX, deployment=1, ref="nginx:1.27", status="completed"):
    """A scan Coolify stored before this deployment."""
    return {
        "image_id": "sha256:" + hex,
        "repo_digest": f"nginx@{OLD_DIGEST}",
        "image_ref": ref,
        "deployment_queue_id": deployment,
        "status": status,
        "summary": {"eol_distro": None, "truncated": False},
        "findings": [stored(r) for r in rows],
        "builds_image": False,
        "is_baseline": True,
        "grype_db_built_at": "2026-11-19 10:00:00",
        "scanned_at": "2026-11-19 11:00:00",
    }


EARLIER = {"deployment_uuid": "dep0000000000000000000000", "status": "finished", "commit": "HEAD", "pull_request_id": 0}
ON = {"gate_mode": "on", "on_scan_error": "deploy", "count_medium": False}
STRICT = {"gate_mode": "strict", "on_scan_error": "deploy", "count_medium": False}
BLOCK_ON_ERROR = {"gate_mode": "on", "on_scan_error": "block", "count_medium": False}
SCANNING = {"is_image_scan_enabled": True}

# The run each scangate run copies, what changes, and what it is about.
#   policies: the team's (and an application's) scan rules; scanning: the server scans (default yes); responses: the
#   scanner's answers and others; scans / earlier / startPins / bypassedBy / deployment / application: what else changes.
CASES = [
    ("run.first", "on.passed", {"policies": {"team": ON}, "responses": scanner([LOW])}, "gate on, a first deploy whose image has no problem attackers use: passed"),
    ("run.first", "on.blocked", {"policies": {"team": ON}, "responses": scanner([KEV, LOW])}, "gate on, a first deploy whose image has a problem in CISA KEV: blocked before the start"),
    (
        "run.rolling",
        "on.carried",
        {"policies": {"team": ON}, "earlier": [EARLIER], "scans": [scan_row([KEV])], "responses": scanner([KEV])},
        "gate on, the running image has the same problem: a warning, not a block",
    ),
    (
        "run.rolling",
        "on.new-problem",
        {"policies": {"team": ON}, "earlier": [EARLIER], "scans": [scan_row([LOW])], "responses": scanner([KEV, LOW])},
        "gate on, the new image has a problem in KEV that the running image does not have: blocked",
    ),
    (
        "run.rolling",
        "on.baseline-missing",
        {"policies": {"team": ON}, "earlier": [EARLIER], "responses": scanner([KEV])},
        "gate on, the app ran before but has no scan: no block, this deploy becomes the baseline",
    ),
    ("run.first", "strict.fix", {"policies": {"team": STRICT}, "responses": scanner([FIXABLE])}, "gate strict, a high problem with a package fix: blocked"),
    ("run.first", "strict.eol", {"policies": {"team": STRICT}, "responses": scanner([LOW], eol={"name": "debian", "version": "10"})}, "gate strict, an end-of-life OS: blocked"),
    ("run.first", "strict.app-rule", {"policies": {"team": STRICT, "app": {"gate_mode": "off"}}, "responses": scanner([FIXABLE])}, "the app's own rule turns the gate off: no gate, the scan after the start is queued"),
    ("run.first", "error.scanning-off", {"policies": {"team": ON}, "scanning": False}, "gate on, scanning off on the server: the scan is skipped and the deploy goes on"),
    ("run.first", "error.block", {"policies": {"team": BLOCK_ON_ERROR}, "scanning": False}, "gate on, scanning off on the server, \"Block the deploy\": blocked"),
    (
        "run.first",
        "error.grype-fails",
        {"policies": {"team": ON}, "responses": scanner([], grype_output=f"{M} grype 1 0\ncoolify-scan-payload\n")},
        "gate on, Grype fails: the scan could not run, the deploy goes on",
    ),
    (
        "run.rolling",
        "reused",
        {"policies": {"team": ON}, "earlier": [EARLIER], "scans": [scan_row([LOW], hex=HEX)], "responses": scanner([LOW])},
        "gate on, the image was scanned before: the stored scan is reused and joins this deployment",
    ),
    ("run.first", "bypass", {"policies": {"team": ON}, "bypassedBy": "Jane", "responses": scanner([KEV])}, "\"Deploy anyway\": the gate does not block, the scan after the start is queued"),
    (
        "run.first",
        "bypass.pinned",
        {"policies": {"team": ON}, "bypassedBy": "Jane", "deployment": {"scan_gate_pinned_image": f"nginx@{OLD_DIGEST}"}, "responses": scanner([KEV])},
        "\"Deploy anyway\" of a Docker image starts the image that was blocked, by its digest",
    ),
    ("run.first", "off.scan-after", {"responses": scanner([KEV])}, "scanning on, gate off: the scan of the started image is queued"),
    (
        "run.first",
        "rollback.ran-before",
        {"policies": {"team": ON}, "earlier": [{**EARLIER, "commit": "abc123"}], "deployment": {"rollback": True, "commit": "abc123"}, "responses": scanner([KEV])},
        "a rollback to a commit that ran before: not gated",
    ),
    (
        "run.first",
        "pull-fails.local",
        {"policies": {"team": ON}, "responses": [{"match": "docker pull 'nginx:1.27'", "output": "", "errorOutput": "Error response from daemon: pull access denied\n", "exitCode": 1}] + scanner([LOW])},
        "the gate cannot pull the image: it scans the image on the server",
    ),
    (
        "run.first",
        "pull-fails.missing",
        {"policies": {"team": ON}, "responses": [{"match": "docker pull 'nginx:1.27'", "output": "", "errorOutput": "Error response from daemon: manifest unknown\n", "exitCode": 1}, {"match": "{{range .RepoDigests}}", "output": ""}]},
        "the gate cannot pull the image and it is not on the server: the deployment fails",
    ),
    ("run.first", "startpin", {"policies": {"team": ON}, "startPins": [{"ref": "nginx:1.27", "digest": PIN_DIGEST}], "responses": scanner([LOW])}, "a security update's start pin: the scanned build pulled and tagged, no other pull"),
    ("run.first", "startpin.gate-off", {"startPins": [{"ref": "nginx:1.27", "digest": PIN_DIGEST}], "responses": scanner([LOW])}, "a start pin without the gate: pulled and tagged, the start does not pull"),
    (
        "dockerfile.first",
        "dockerfile.passed",
        {"policies": {"team": ON}, "responses": scanner([LOW], name="app0000000000000000000001")},
        "a Dockerfile build: the built image is scanned with the base image of its final stage",
    ),
    (
        "dockerfile.first",
        "dockerfile.blocked",
        {"policies": {"team": ON}, "responses": scanner([KEV], name="app0000000000000000000001")},
        "a Dockerfile build whose image has a problem in KEV: blocked, the new container is not started",
    ),
    (
        "dockercompose.images",
        "compose.passed",
        {
            "policies": {"team": ON},
            "application": {"docker_compose_image_overrides": {"gone": {"from": "redis:6", "to": "redis:7"}}},
            "responses": image("postgres:16-alpine", "postgres", "c" * 64, [LOW]) + scanner([LOW], name="traefik/whoami"),
        },
        "a Compose application: every image gated, pull_policy never for the checked ones, a stale image override forgotten",
    ),
    (
        "dockercompose.images",
        "compose.blocked",
        {"policies": {"team": ON}, "responses": image("postgres:16-alpine", "postgres", "c" * 64, [KEV]) + scanner([LOW], name="traefik/whoami")},
        "a Compose application whose second image has a problem in KEV: blocked before the running containers stop",
    ),
    (
        "composecmd.start",
        "compose.custom-command",
        {"policies": {"team": ON}, "responses": []},
        "a Compose application with a custom start command: the gate cannot check its images",
    ),
]


def scangate(base, suffix, change, about):
    case = copy.deepcopy(base)
    case["id"] = f"scangate.{suffix}"
    case["about"] = f"image scan gate: {about}"
    # An empty object would replace the defaults' server settings (PHP reads {} as an empty list).
    if change.get("scanning", True):
        case["serverSettings"] = {**case.get("serverSettings", {}), "is_image_scan_enabled": True}
    case["settings"] = {**case.get("settings", {}), "is_image_scan_enabled": True}
    scan = {}
    if "policies" in change:
        scan["policies"] = change["policies"]
    for key in ("scans", "startPins", "bypassedBy"):
        if key in change:
            scan[key] = copy.deepcopy(change[key])
    # The emitter records the image scan steps of a run with `imageScan`, even an empty one.
    case["imageScan"] = scan or {"policies": {}}
    if "earlier" in change:
        case["earlierDeployments"] = copy.deepcopy(change["earlier"])
    if "application" in change:
        case["application"] = {**case.get("application", {}), **change["application"]}
    if "deployment" in change:
        case["deployment"] = {**case.get("deployment", {"deployment_uuid": "dep0000000000000000000001"}), **change["deployment"]}
    case["responses"] = change.get("responses", []) + case.get("responses", [])
    return case


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith("scangate.")]
    by_id = {r["id"]: r for r in runs}
    data["runs"] = runs + [scangate(by_id[base], suffix, change, about) for base, suffix, change, about in CASES]
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
