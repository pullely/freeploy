"""DP-205: writes the `composecmd.*` runs of cases.json — the custom Docker Compose build and start commands of a Docker
Compose application (`docker_compose_custom_build_command`, `docker_compose_custom_start_command`):
deploy_docker_compose_buildpack()'s validateShellSafeCommand() and its `--project-directory` (the application's folder
for a start command with the repository preserved), build_docker_compose_images()'s custom branch (injectDockerComposeFlags()
for `-f` and `--env-file`, DOCKER_BUILDKIT=1, the build arguments and `--no-cache` after `build`
(injectDockerComposeBuildArgs()), the shell syntax error), pull_docker_compose_images()'s skip, and
start_docker_compose_services()'s custom start in each branch (raw, preserved repository — `sh -c` for a non-root user —
and the helper). Each run is an existing run with the commands set. Replaces the earlier `composecmd.*` runs and leaves
every other run as it is.

    python3 composecmd-cases.py cases.json
"""
import copy
import json
import sys

BUILD = "docker compose build"
START = "docker compose up -d"
SYNTAX = {"errorOutput": "bash: -c: line 1: unexpected EOF while looking for matching `''\n", "exitCode": 2}

# The run each run copies, its suffix, what changes, and what it is about.
#   application: columns merged into the application; settings / deployment / responses as in the other scripts.
CASES = [
    ("dockercompose.first", "build", {"application": {"docker_compose_custom_build_command": BUILD}}, "a custom build command: -f, --env-file and --project-directory added"),
    ("dockercompose.args", "build.args", {"application": {"docker_compose_custom_build_command": BUILD}}, "build arguments added after `build`"),
    (
        "dockercompose.args",
        "build.own-flags",
        {"application": {"docker_compose_custom_build_command": "docker compose --project-directory /artifacts/dep0000000000000000000001 -f /artifacts/dep0000000000000000000001/docker-compose.yaml --env-file /artifacts/build-time.env build --no-cache web"}},
        "a build command with its own flags: none added, --no-cache kept once",
    ),
    ("dockercompose.first", "build.force", {"application": {"docker_compose_custom_build_command": "docker compose build web"}, "deployment": {"force_rebuild": True}}, "a forced rebuild: --no-cache after `build`"),
    ("dockercompose.images", "build.images", {"application": {"docker_compose_custom_build_command": "docker compose build"}}, "images only: the pull before the stop is skipped"),
    (
        "dockercompose.first",
        "build.syntax",
        {"application": {"docker_compose_custom_build_command": "docker compose build"}, "responses": [{"match": "&& DOCKER_BUILDKIT=1 docker compose", **SYNTAX}]},
        "the build command fails with a shell syntax error",
    ),
    ("dockercompose.first", "build.unsafe", {"application": {"docker_compose_custom_build_command": "docker compose build; rm -rf /"}}, "a build command with shell characters is refused"),
    ("dockercompose.first", "start", {"application": {"docker_compose_custom_start_command": START}}, "a custom start command in the helper"),
    ("dockercompose.first", "start.own-flags", {"application": {"docker_compose_custom_start_command": "docker compose --project-directory /srv/app -f /srv/app/compose.yaml --env-file=/srv/app/.env up -d web"}}, "a start command with its own flags"),
    (
        "dockercompose.first",
        "start.syntax",
        {"application": {"docker_compose_custom_start_command": START}, "responses": [{"match": "--env-file /artifacts/dep0000000000000000000001/.env --project-directory /artifacts/dep0000000000000000000001 up -d", **SYNTAX}]},
        "the start command fails with a shell syntax error",
    ),
    ("dockercompose.first", "start.unsafe", {"application": {"docker_compose_custom_start_command": "docker compose up -d `id`"}}, "a start command with shell characters is refused"),
    ("dockercompose.first", "start.preserve", {"application": {"docker_compose_custom_start_command": START}, "settings": {"is_preserve_repository_enabled": True}}, "with the repository preserved: started on the server from the application's folder"),
    ("nonroot.dockercompose", "start.preserve.nonroot", {"application": {"docker_compose_custom_start_command": START}, "settings": {"is_preserve_repository_enabled": True}}, "preserved, with an SSH user that is not root: one `sh -c` script"),
    ("dockercompose.first", "start.raw", {"application": {"docker_compose_custom_start_command": START}, "settings": {"is_raw_compose_deployment_enabled": True}}, "a raw Compose deployment's start command"),
    ("dockercompose.first", "both", {"application": {"docker_compose_custom_build_command": BUILD, "docker_compose_custom_start_command": START}}, "both commands"),
    ("preview.dockercompose.first", "preview", {"application": {"docker_compose_custom_build_command": BUILD, "docker_compose_custom_start_command": START}}, "both commands in a preview"),
]


def run(base, suffix, change, about):
    case = copy.deepcopy(base)
    case["id"] = f"composecmd.{suffix}"
    case["about"] = f"custom Compose commands: {about}"
    for key in ("application", "settings", "deployment"):
        if key in change:
            case[key] = {**case.get(key, {}), **change[key]}
    case["responses"] = change.get("responses", []) + case.get("responses", [])
    return case


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith("composecmd.")]
    by_id = {r["id"]: r for r in runs}
    data["runs"] = runs + [run(by_id[base], suffix, change, about) for base, suffix, change, about in CASES]
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
