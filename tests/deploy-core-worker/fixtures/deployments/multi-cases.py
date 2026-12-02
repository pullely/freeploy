"""DP-207: writes the `multi.*` runs of cases.json — an application with additional destinations
(Application::additional_networks), deployed to its own server and then, by deploy_to_additional_destinations(), to
each additional server: a deployment of the same commit and image tag queued for that server, which pulls the image the
main server pushed instead of building it. Each run is an existing run with `additionalServers` (a Server of the team,
its own SSH host; a process that ran there records its name, and a response with a `server` answers only that server's
processes), whose deployments the emitter records under `children`. Replaces the earlier `multi.*` runs and leaves
every other run as it is.

    python3 multi-cases.py cases.json
"""
import copy
import json
import sys

SECOND = {"name": "srv2", "ip": "10.0.0.6", "user": "root", "port": 22, "proxy": {"type": "TRAEFIK", "status": "running"}}
THIRD = {"name": "srv3", "ip": "10.0.0.7", "user": "root", "port": 22, "proxy": {"type": "TRAEFIK", "status": "running"}, "destination": {"network": "edge"}}
REGISTRY = {"docker_registry_image_name": "ghcr.io/acme/app"}
DOCKERFILE = "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm ci\nCMD [\"node\", \"server.js\"]\n"


def found(server):
    """The image the main server pushed is there once the additional server pulled it."""
    return {"match": "docker images -q", "output": "sha256:0123456789ab\n", "server": server}


def dockerfile(server):
    """The repository's Dockerfile, as the additional server's clone has it."""
    return {"match": "/Dockerfile'", "output": DOCKERFILE, "server": server}


# The run each multi-server run copies, what changes, and what it is about.
#   servers: the additional servers; application / settings / deployment / storages / responses: what else changes.
CASES = [
    ("run.first", "dockerimage", {"servers": [SECOND]}, "a Docker image, deployed to the main server and then to one additional server"),
    ("run.first", "dockerimage.two", {"servers": [SECOND, THIRD]}, "a Docker image on three servers: the third one's network has another name"),
    (
        "dockerfile.registry",
        "dockerfile",
        {"servers": [SECOND], "responses": [found("srv2"), dockerfile("srv2")]},
        "a Dockerfile built and pushed on the main server; the additional server pulls the image of the commit",
    ),
    (
        "dockerfile.registry",
        "dockerfile.two",
        {"servers": [SECOND, THIRD], "responses": [found("srv2"), found("srv3"), dockerfile("srv2"), dockerfile("srv3")]},
        "a Dockerfile on three servers",
    ),
    (
        "dockerfile.registry",
        "dockerfile.missing",
        {"servers": [SECOND], "responses": [dockerfile("srv2")]},
        "the additional server cannot pull the image: its deployment fails, and so does the notification of them all",
    ),
    (
        "dockerfile.registry",
        "dockerfile.deployment-only",
        {"servers": [{**SECOND, "settings": {"server_role": "deployment"}}], "responses": [dockerfile("srv2")]},
        "an additional server for deployments only cannot pull the image either",
    ),
    (
        "dockerfile.registry",
        "dockerfile.force",
        {"servers": [SECOND], "deployment": {"force_rebuild": True}, "responses": [found("srv2"), dockerfile("srv2")]},
        "a forced rebuild builds on the main server only: the additional server pulls",
    ),
    (
        "simple.registry",
        "simple",
        {"servers": [SECOND], "responses": [found("srv2")]},
        "a pasted Dockerfile: the additional server pulls the image's latest tag",
    ),
    (
        "simple.registry",
        "simple.missing",
        {"servers": [SECOND]},
        "a pasted Dockerfile whose image the additional server cannot pull",
    ),
    (
        "nixpacks.registry",
        "nixpacks",
        {"servers": [SECOND], "responses": [found("srv2")]},
        "a Nixpacks build pulled by the additional server",
    ),
    (
        "dockerfile.registry",
        "no-image-name",
        {"servers": [SECOND], "application": {"docker_registry_image_name": None}},
        "no Docker image name to pull by: the deployment is refused before anything runs",
    ),
    (
        "run.first",
        "warnings",
        {
            "servers": [{**SECOND, "proxy": {"type": "CADDY", "status": "running"}}],
            "storages": [{"name": "app-data", "mount_path": "/data"}],
        },
        "persistent storage and another proxy on the additional server: two warnings, then the deployments",
    ),
    (
        "preserve.dockerfile",
        "preserve",
        {"servers": [SECOND], "application": REGISTRY, "responses": [found("srv2"), dockerfile("srv2")]},
        "Preserve Repository: the additional server pulls the image and copies its own checkout into the application's folder",
    ),
    (
        "rawcompose.images",
        "rawcompose",
        {"servers": [SECOND]},
        "Raw Compose Deployment: a Compose application on two servers, deployed as written on each",
    ),
    ("run.first", "only-this-server", {"servers": [SECOND], "deployment": {"only_this_server": True}}, "a deployment of this server only queues no other"),
    (
        "swarm.dockerimage.first",
        "swarm",
        {"servers": [SECOND]},
        "a Docker Swarm server: additional destinations are not supported in swarm mode",
    ),
]


def multi(base, suffix, change, about):
    case = copy.deepcopy(base)
    case["id"] = f"multi.{suffix}"
    case["about"] = f"additional destinations: {about}"
    case["additionalServers"] = copy.deepcopy(change["servers"])
    # An empty object would replace the defaults' application (PHP reads {} as an empty list).
    if "application" in change:
        case["application"] = {**case.get("application", {}), **change["application"]}
    if "deployment" in change:
        case["deployment"] = {**case.get("deployment", {"deployment_uuid": "dep0000000000000000000001"}), **change["deployment"]}
    if "storages" in change:
        case["persistentStorages"] = copy.deepcopy(change["storages"])
    case["responses"] = change.get("responses", []) + case.get("responses", [])
    return case


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith("multi.")]
    by_id = {r["id"]: r for r in runs}
    data["runs"] = runs + [multi(by_id[base], suffix, change, about) for base, suffix, change, about in CASES]
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
