"""DP-156: writes the `buildserver.*` runs of cases.json — deployments that build on a build server of the team
(ApplicationDeploymentJob::selectBuildServer()): the build in the helper container of the build server, the image
pushed to the application's registry, then pulled and started on the deployment's server with
`docker compose … up --pull always`. Each run is an existing run with a build server (`buildServers`: a Server with
the build role, its own SSH host; a process that ran there records its name, and a response with a `server` answers
only that server's processes) and "Use a Build Server" on, or a deployment server that is set to deployments only.
Replaces the earlier `buildserver.*` runs and leaves every other run as it is.

    python3 buildserver-cases.py cases.json
"""
import copy
import json
import sys

BUILDER = {"name": "builder", "ip": "10.0.0.9", "user": "root", "port": 22}
REGISTRY = {"docker_registry_image_name": "ghcr.io/acme/app"}

# The run each build server run copies, what changes, and what it is about.
#   builders: the team's build servers; enabled: "Use a Build Server"; role: the deployment server's role;
#   application / team / responses: what else changes.
CASES = [
    ("dockerfile.registry", "dockerfile", {}, "a Dockerfile built on the build server, pushed, pulled and started on the deployment server"),
    ("nixpacks.registry", "nixpacks", {}, "a Nixpacks build on the build server"),
    ("static.registry", "static", {}, "a static site built on the build server"),
    ("simple.registry", "simple", {}, "a pasted Dockerfile built on the build server"),
    ("dockerfile.registry.push-fails", "push-fails", {}, "the registry refuses the push from the build server"),
    ("dockerfile.build-fails", "build-fails", {"application": REGISTRY}, "the build fails on the build server"),
    ("dockerfile.image-exists.registry", "image-exists", {}, "the image of the commit is pulled on the build server: no build"),
    ("static.restart", "restart", {"application": REGISTRY}, "a restart whose image is on the deployment server"),
    ("static.restart.no-image", "restart.no-image", {"application": REGISTRY}, "a restart whose image is gone: built on the build server"),
    ("preview.dockerfile.registry", "preview", {}, "a pull request's preview built on the build server"),
    (
        "dockerfile.registry",
        "no-docker-config",
        {"responses": [{"match": "test -f /root/.docker/config.json", "output": "NOK\n", "server": "builder"}]},
        "the SSH user of the build server has no Docker config: no registry login to push with",
    ),
    ("dockerfile.registry", "deployment-only", {"enabled": False, "role": "deployment"}, "a deployment server for deployments only builds on the build server"),
    (
        "dockerfile.registry",
        "deployment-only.no-image-name",
        {"enabled": False, "role": "deployment", "application": {"docker_registry_image_name": None}},
        "a deployment server for deployments only, and no image name to pull the built image by",
    ),
    ("dockerfile.registry", "deployment-only.none", {"enabled": False, "role": "deployment", "builders": []}, "a deployment server for deployments only, and no build server"),
    ("dockerfile.registry", "none.fallback", {"builders": []}, "no usable build server: the deployment server builds"),
    ("dockerfile.registry", "none.no-fallback", {"builders": [], "team": {"is_build_server_fallback_enabled": False}}, "no usable build server, and the team allows no fallback"),
    (
        "dockerfile.registry",
        "unusable",
        {"builders": [{**BUILDER, "name": "offline", "ip": "10.0.0.8", "settings": {"is_reachable": False}}, BUILDER]},
        "a build server that is not reachable is never picked",
    ),
    ("run.first", "dockerimage", {}, "a Docker image application builds nothing: the setting does not count"),
    ("nonroot.dockerfile.registry", "nonroot", {"builders": [{**BUILDER, "user": "deploy"}], "responses": [{"match": "echo $HOME", "output": "/home/deploy\n", "server": "builder"}, {"match": "test -f /home/deploy/.docker/config.json", "output": "OK\n", "server": "builder"}]}, "a build server and a deployment server reached as an SSH user that is not root"),
]


def buildserver(base, suffix, change, about):
    case = copy.deepcopy(base)
    case["id"] = f"buildserver.{suffix}"
    case["about"] = f"a build server: {about}"
    case["buildServers"] = copy.deepcopy(change.get("builders", [BUILDER]))
    case["settings"] = {**case.get("settings", {}), "is_build_server_enabled": change.get("enabled", True)}
    if "role" in change:
        case["serverSettings"] = {**case.get("serverSettings", {}), "server_role": change["role"]}
    # An empty object would replace the defaults' application (PHP reads {} as an empty list).
    if "application" in change:
        case["application"] = {**case.get("application", {}), **change["application"]}
    if "team" in change:
        case["team"] = {**case.get("team", {}), **change["team"]}
    case["responses"] = change.get("responses", []) + case.get("responses", [])
    return case


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith("buildserver.")]
    by_id = {r["id"]: r for r in runs}
    data["runs"] = runs + [buildserver(by_id[base], suffix, change, about) for base, suffix, change, about in CASES]
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
