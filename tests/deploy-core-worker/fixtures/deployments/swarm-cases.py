"""DP-182: writes the `swarm.*` runs of cases.json — deployments to a Docker Swarm manager (or worker): the server's
settings say Swarm, its destination is a SwarmDocker on the `coolify-overlay` network, and ApplicationDeploymentJob takes
its Swarm branches — generate_compose_file()'s `deploy` block (replicas, update and rollback order, the labels, the
resource limits and reservations, the placement constraints and "only worker nodes"; no container name, expose, restart
or memory and CPU keys), rolling_update()'s `docker stack deploy` (no health check, no old container stopped),
getCurrentApplicationContainerStatus() answering no containers, and deploy_docker_compose_buildpack()'s skipped network
step. Each run is an existing run with the Swarm server. Replaces the earlier `swarm.*` runs and leaves every other run
as it is.

    python3 swarm-cases.py cases.json
"""
import base64
import copy
import json
import sys

MANAGER = {"is_swarm_manager": True}
WORKER = {"is_swarm_worker": True}
OVERLAY = {"name": "coolify-overlay", "network": "coolify-overlay"}
REGISTRY = {"docker_registry_image_name": "ghcr.io/acme/app"}
PLACEMENT = base64.b64encode(b"placement:\n  constraints:\n    - 'node.labels.zone == eu'\n  max_replicas_per_node: 1\nendpoint_mode: vip\n").decode()

# The run each Swarm run copies, its suffix, what changes, and what it is about.
#   server: the server's Swarm settings (a manager unless said); application / settings / responses / deployment: what
#   else changes (merged into the base run's).
CASES = [
    ("run.first", "dockerimage.first", {}, "a Docker image deployed as a stack: one replica, the labels under deploy"),
    ("run.rolling", "dockerimage.rolling", {}, "a stack updated over a running service: no container is stopped, no health check"),
    ("run.first", "dockerimage.worker", {"server": WORKER}, "a Swarm worker deploys the stack as a manager does"),
    (
        "run.first",
        "dockerimage.replicas",
        {"application": {"swarm_replicas": 3, "swarm_placement_constraints": PLACEMENT}, "settings": {"is_swarm_only_worker_nodes": True}},
        "three replicas, custom placement constraints (YAML merged into deploy) and only worker nodes",
    ),
    ("run.first", "dockerimage.worker-nodes", {"settings": {"is_swarm_only_worker_nodes": True}}, "only worker nodes, without custom constraints"),
    ("run.first", "dockerimage.all-nodes", {"settings": {"is_swarm_only_worker_nodes": False}}, "any node, manager or worker: no placement block"),
    (
        "run.first",
        "dockerimage.all-nodes.constraints",
        {"application": {"swarm_placement_constraints": PLACEMENT}, "settings": {"is_swarm_only_worker_nodes": False}},
        "any node, with custom placement constraints",
    ),
    ("compose.limits", "dockerimage.limits", {}, "resource limits: the deploy block's limits and reservations, no mem_limit or cpus"),
    ("compose.healthcheck", "dockerimage.healthcheck", {}, "a healthcheck is written to the stack file, and the job does not wait for it"),
    ("compose.ports-mappings", "dockerimage.ports", {}, "ports mapped to the host are kept, and the stack is updated in place"),
    ("compose.gpu", "dockerimage.gpu", {}, "GPU devices added to the deploy block's reservations"),
    ("compose.options.caps", "dockerimage.options", {}, "custom Docker options merged into the service"),
    ("compose.consistent-name", "dockerimage.consistent-name", {}, "a consistent container name: the service is named after the application"),
    ("compose.log-drain", "dockerimage.log-drain", {}, "a log drain: the logging block next to deploy"),
    ("compose.volumes", "dockerimage.volumes", {}, "volumes and file storages"),
    ("compose.stop-grace", "dockerimage.stop-grace", {}, "a stop grace period"),
    ("run.post", "dockerimage.post", {}, "a post-deployment command: no container is found on a Swarm server"),
    ("run.pre", "dockerimage.pre", {}, "a pre-deployment command: no container is found on a Swarm server"),
    (
        "run.first",
        "dockerimage.stack-fails",
        {"responses": [{"match": "docker stack deploy", "errorOutput": "this node is not a swarm manager. Use \"docker swarm init\" or \"docker swarm join\" to connect this node to swarm and try again\n", "exitCode": 1}]},
        "`docker stack deploy` fails: the rolling update fails",
    ),
    ("run.restart", "dockerimage.restart", {}, "a restart of a Docker image application"),
    ("dockerfile.registry", "dockerfile.registry", {}, "a Dockerfile built, pushed to the registry and deployed as a stack"),
    ("dockerfile.first", "dockerfile.no-registry", {}, "a Dockerfile without an image name: nothing pushed, the stack names the local image"),
    ("dockerfile.build-fails", "dockerfile.build-fails", {"application": REGISTRY}, "a failing build: no stack deployed"),
    ("dockerfile.registry.push-fails", "dockerfile.push-fails", {}, "the registry refuses the push"),
    ("nixpacks.registry", "nixpacks.registry", {}, "a Nixpacks build deployed as a stack"),
    ("static.registry", "static.registry", {}, "a static site deployed as a stack"),
    ("simple.registry", "simple.registry", {}, "a pasted Dockerfile deployed as a stack"),
    ("railpack.first", "railpack.registry", {"application": REGISTRY}, "a Railpack build deployed as a stack"),
    ("static.restart", "static.restart", {"application": REGISTRY}, "a restart whose image is on the server"),
    ("preview.dockerfile.registry", "preview.dockerfile", {}, "a pull request's preview: one replica, whatever the application has"),
    ("preview.dockerfile.registry", "preview.dockerfile.replicas", {"application": {"swarm_replicas": 4}}, "a preview of an application with four replicas: one"),
    ("dockercompose.images", "dockercompose.images", {}, "a Docker Compose application: no network step, then `docker compose up`"),
]


def swarm(base, suffix, change, about):
    case = copy.deepcopy(base)
    case["id"] = f"swarm.{suffix}"
    case["about"] = f"Docker Swarm: {about}"
    case["serverSettings"] = {**case.get("serverSettings", {}), **change.get("server", MANAGER)}
    case["destination"] = dict(OVERLAY)
    for key in ("application", "settings", "deployment"):
        if key in change:
            case[key] = {**case.get(key, {}), **change[key]}
    case["responses"] = change.get("responses", []) + case.get("responses", [])
    return case


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith("swarm.")]
    by_id = {r["id"]: r for r in runs}
    data["runs"] = runs + [swarm(by_id[base], suffix, change, about) for base, suffix, change, about in CASES]
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
