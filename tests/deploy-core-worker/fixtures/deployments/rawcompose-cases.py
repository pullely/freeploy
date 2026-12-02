"""DP-204: writes the `rawcompose.*` runs of cases.json — "Raw Compose Deployment"
(`is_raw_compose_deployment_enabled`): deploy_docker_compose_buildpack() deploys the Compose file as written —
Application::oldRawParser() (the Coolify labels added to each service, a directory made on the server for each bind
mount), no parse for the deployment, no env files of the repository and no build fingerprint, the SERVICE_NAME_*
variables read from the raw file, and start_docker_compose_services()'s raw branch (the file written to the
application's folder, then `docker compose up -d` on the server from there). Each run is an existing run with the
setting on. Replaces the earlier `rawcompose.*` runs and leaves every other run as it is.

    python3 rawcompose-cases.py cases.json
"""
import copy
import json
import sys

BINDS = """services:
  web:
    image: nginx:1.27-alpine
    labels:
      - coolify.managed=true
      - traefik.enable=false
    environment:
      - SERVICE_FQDN_WEB_80
      - GREETING=${GREETING:-hello}
    volumes:
      - ./site:/usr/share/nginx/html
      - /srv/shared/conf:/etc/nginx/conf.d:ro
      - ~/cache:/var/cache/nginx
      - /var/run/docker.sock:/var/run/docker.sock
      - type: bind
        source: ./certs
        target: /certs
      - ${DATA_DIR:-/srv/data}:/data
      - logs:/var/log/nginx
  worker-1:
    build: ./worker
    depends_on:
      - web
volumes:
  logs:
"""
UNSAFE = """services:
  web:
    image: nginx:1.27-alpine
    volumes:
      - "/srv/a b;c:/data"
"""

# The run each run copies, its suffix, what changes, and what it is about.
CASES = [
    ("dockercompose.first", "first", {}, "a built service and an image, deployed as written"),
    ("dockercompose.images", "images", {}, "images only: the generated password is not in the file, its variable is in .env"),
    ("dockercompose.running", "running", {}, "a running application: the old containers go before `up`"),
    ("dockercompose.args", "args", {}, "build-time variables: the Dockerfiles are not changed, the env files are the file's own"),
    ("dockercompose.build-fails", "build-fails", {}, "a failing build"),
    ("dockercompose.images", "binds", {"compose": BINDS}, "bind mounts: a directory made on the server for each, the labels kept"),
    ("dockercompose.images", "unsafe-bind", {"compose": UNSAFE}, "a bind mount whose source has shell characters"),
    ("dockercompose.first", "preserve", {"settings": {"is_preserve_repository_enabled": True}}, "with the repository preserved"),
    ("preview.dockercompose.first", "preview", {}, "a preview: the base branch's file, deployed as written"),
    ("nonroot.dockercompose", "nonroot", {}, "an SSH user that is not root"),
    ("dockercompose.ghapp.first", "ghapp", {}, "a private repository through a GitHub App"),
]


def raw(base, suffix, change, about):
    case = copy.deepcopy(base)
    case["id"] = f"rawcompose.{suffix}"
    case["about"] = f"Raw Compose Deployment: {about}"
    case["settings"] = {**case.get("settings", {}), "is_raw_compose_deployment_enabled": True, **change.get("settings", {})}
    if "compose" in change:
        case["responses"] = [r for r in case["responses"] if r.get("match") != "ls-tree HEAD"] + [{"match": "ls-tree HEAD", "output": change["compose"]}]
    return case


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith("rawcompose.")]
    by_id = {r["id"]: r for r in runs}
    data["runs"] = runs + [raw(by_id[base], suffix, change, about) for base, suffix, change, about in CASES]
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
