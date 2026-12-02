"""DP-206: writes the `composesecrets.*` runs of cases.json — build secrets of a Docker Compose application ("Use Docker
Build Secrets", `use_build_secrets`): the build-time variables in the helper's environment
(generate_docker_env_flags_for_secrets()), the `--secret` flags and their hash (generate_build_secrets()),
add_build_secrets_to_compose() (each built service's `build.secrets` and the hash in its `build.args`, the file's
top-level `secrets` from the environment), modify_dockerfiles_for_compose()'s secret mounts on the RUN lines, no build
arguments on `docker compose build`, the helper's build-time values unset before `pull` and `up`
(withoutHelperBuildSecretEnvironment()), and the raw Compose file's log line. Each run is an existing run with the
setting on. Replaces the earlier `composesecrets.*` runs and leaves every other run as it is.

    python3 composesecrets-cases.py cases.json
"""
import copy
import json
import sys

A = "/artifacts/dep0000000000000000000001"
SUPPORTED = {"match": "grep -q 'secret'", "output": "supported\n"}
UNSUPPORTED = {"match": "grep -q 'secret'", "output": "not-supported\n"}
DOCKERFILE = "FROM node:22-alpine AS build\nARG API_TOKEN\nRUN npm ci\nFROM node:22-alpine\nCOPY --from=build /app /app\nRUN echo done\n"
SECRETS_FILE = """services:
  api:
    build:
      context: ./api
      args:
        - MODE=production
      secrets:
        - API_TOKEN
    environment:
      - API_TOKEN=${API_TOKEN}
  web:
    build: ./web
  cache:
    image: redis:7-alpine
secrets:
  own:
    file: ./own.txt
"""
VARIABLES = [
    {"key": "API_TOKEN", "value": "secret-token", "is_runtime": True, "is_buildtime": True},
    {"key": "PUBLIC_NAME", "value": "demo", "is_runtime": True, "is_buildtime": True},
]


def dockerfile_responses(*paths):
    out = []
    for path in paths:
        out.append({"match": f"realpath '{A}/{path}/Dockerfile'", "output": f"{A}/{path}/Dockerfile"})
        out.append({"match": f"cat '{A}/{path}/Dockerfile'", "output": DOCKERFILE})
    return out


# The run each run copies, its suffix, what changes, and what it is about.
CASES = [
    ("dockercompose.first", "first", {"responses": [SUPPORTED]}, "a built service: its build gets the secrets and their hash, the helper the values"),
    ("dockercompose.args", "args", {"responses": [SUPPORTED]}, "build-time variables: ARG lines and secret mounts in the Dockerfile, the helper's values unset before `up`"),
    (
        "dockercompose.images",
        "file",
        {"compose": SECRETS_FILE, "variables": VARIABLES, "responses": [SUPPORTED, {"match": "readlink -f", "output": ""}] + dockerfile_responses("api", "web")},
        "a file with its own build secrets, args and top-level secrets: merged",
    ),
    # Sorted by name: a variable the parser creates has no order, which SQLite and Postgres sort differently (README).
    ("dockercompose.images", "images", {"variables": VARIABLES, "settings": {"is_env_sorting_enabled": True}, "responses": [SUPPORTED]}, "images only: no service to give the secrets, the top-level secrets all the same"),
    ("dockercompose.args", "unsupported", {"responses": [UNSUPPORTED]}, "Docker without build secrets: no build arguments either"),
    ("dockercompose.first", "no-variables", {"responses": [SUPPORTED]}, "no build-time variable of the user's"),
    ("dockercompose.args", "raw", {"settings": {"is_raw_compose_deployment_enabled": True}, "responses": [SUPPORTED]}, "a raw Compose file: the file is not changed, a log line says so"),
    (
        "dockercompose.args",
        "custom",
        {"application": {"docker_compose_custom_build_command": "docker compose build", "docker_compose_custom_start_command": "docker compose up -d"}, "responses": [SUPPORTED]},
        "custom build and start commands: no build arguments, the start without the helper's values",
    ),
    ("dockercompose.args", "raw.custom-start", {"settings": {"is_raw_compose_deployment_enabled": True}, "application": {"docker_compose_custom_start_command": "docker compose up -d"}, "responses": [SUPPORTED]}, "a raw file's custom start without the helper's values"),
    ("preview.dockercompose.first", "preview", {"responses": [SUPPORTED]}, "a preview's build secrets"),
]


def run(base, suffix, change, about):
    case = copy.deepcopy(base)
    case["id"] = f"composesecrets.{suffix}"
    case["about"] = f"Compose build secrets: {about}"
    case["settings"] = {**case.get("settings", {}), "use_build_secrets": True, **change.get("settings", {})}
    if "application" in change:
        case["application"] = {**case.get("application", {}), **change["application"]}
    if "variables" in change:
        case["variables"] = change["variables"]
    if suffix == "no-variables":
        case["variables"] = []
    if "compose" in change:
        case["responses"] = [r for r in case["responses"] if r.get("match") != "ls-tree HEAD"] + [{"match": "ls-tree HEAD", "output": change["compose"]}]
    case["responses"] = change.get("responses", []) + case.get("responses", [])
    return case


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith("composesecrets.")]
    by_id = {r["id"]: r for r in runs}
    data["runs"] = runs + [run(by_id[base], suffix, change, about) for base, suffix, change, about in CASES]
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
