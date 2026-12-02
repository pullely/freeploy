"""DP-203: writes the `preserve.*` runs of cases.json — "Preserve Repository During Deployment"
(`is_preserve_repository_enabled`): write_deployment_configurations() copies the checkout from the helper into the
application's folder on the server (`docker cp`), a preview's repository files into its own mounts
(copyRepositoryFilesToPreviewMounts()), and writes every file storage that is no host file, no file from the repository
and no directory (LocalFileVolume::saveStorageOnServer()); write_missing_content_files() writes nothing; a Docker Compose
application's storages follow the checkout (syncPreservedStorageTypesWithRepository()) and its services start from the
folder on the server. Each run is an existing run with the setting on. Replaces the earlier `preserve.*` runs and leaves
every other run as it is.

    python3 preserve-cases.py cases.json
"""
import copy
import json
import sys

W = "/data/coolify/applications/app0000000000000000000001"
STATE = "state=empty-directory"
CONFINE = "resolve() {"
CONF = {"fs_path": f"{W}/nginx.conf", "mount_path": "/etc/nginx/conf.d/default.conf", "content": "server {\n    listen 80;\n}\n"}
STORAGES = [
    CONF,
    {"fs_path": f"{W}/uploads", "mount_path": "/app/uploads", "is_directory": True},
    {"fs_path": "/etc/hosts", "mount_path": "/etc/hosts.host", "is_host_file": True},
    {"fs_path": f"{W}/from-git.conf", "mount_path": "/app/from-git.conf", "is_based_on_git": True, "content": "git"},
]
STAT = "stat -c '\\''%F'\\'' '\\''/artifacts/dep0000000000000000000001/"
WRITE = [{"match": STATE, "output": "1:missing\n"}, {"match": CONFINE, "output": "OK\n"}]
COMPOSE_STORAGES = """services:
  web:
    image: nginx:1.27-alpine
    environment:
      SERVICE_FQDN_WEB_80: /
    volumes:
      - ./config:/etc/nginx/conf.d
      - ./site/index.html:/usr/share/nginx/html/index.html
      - type: bind
        source: ./nginx/extra.conf
        target: /etc/nginx/extra.conf
        content: |
          gzip on;
"""

# The run each run copies, its suffix, what changes, and what it is about.
CASES = [
    ("dockerfile.first", "dockerfile", {}, "a Dockerfile build: the checkout copied into the application's folder"),
    ("dockerfile.first", "dockerfile.storages", {"fileStorages": STORAGES, "responses": WRITE}, "file storages: the content file written by write_deployment_configurations(), the others not"),
    ("dockerfile.build-fails", "dockerfile.build-fails", {}, "a failing build: the checkout is copied in the job's finally"),
    ("nixpacks.first", "nixpacks", {}, "a Nixpacks build"),
    ("static.first", "static", {}, "a static site"),
    ("simple.first", "simple", {}, "a pasted Dockerfile: no repository, the helper's folder copied all the same"),
    ("run.first", "dockerimage", {}, "a Docker image: no clone, the helper's empty folder copied"),
    ("run.server-not-functional", "not-functional", {}, "a server that is not functional: the copy in the job's finally fails, a warning"),
    ("preview.dockerfile.first", "preview", {"fileStorages": [CONF], "responses": WRITE}, "a preview: its own folder, the application's content file"),
    ("nonroot.dockerfile", "nonroot", {}, "an SSH user that is not root: the copy with sudo"),
    ("buildserver.dockerfile", "buildserver", {}, "a build on a build server: the copy runs on the deployment server"),
    ("dockercompose.first", "dockercompose", {}, "a Docker Compose application started from the application's folder on the server"),
    ("dockercompose.images", "dockercompose.images", {}, "a Compose application of images only"),
    ("dockercompose.build-fails", "dockercompose.build-fails", {}, "a Compose build fails: the checkout copied in the job's finally"),
    (
        "dockercompose.images",
        "dockercompose.storages",
        {
            "compose": COMPOSE_STORAGES,
            "responses": [
                {"match": STAT + "config'", "output": "directory\n"},
                {"match": STAT + "site/index.html'", "output": "regular file\n"},
                {"match": STAT + "nginx/extra.conf'", "output": "directory\n"},
                {"match": STATE, "output": "1:missing\n"},
                {"match": "test -f '", "output": "NOK\n"},
                {"match": "test -d '", "output": "NOK\n"},
                {"match": CONFINE, "output": "OK\n"},
            ],
        },
        "the storages of the parse follow the checkout: a directory and a file of the repository",
    ),
    ("preview.dockercompose.first", "preview.dockercompose", {}, "a Compose preview started from its own folder"),
    (
        "files.dockercompose.preview",
        "preview.dockercompose.storages",
        {
            "responses": [
                {"match": STAT + "nginx/default.conf'", "output": "regular file\n"},
                {"match": STAT + "static'", "output": "regular file\n"},
                {"match": "test -f '", "output": "NOK\n"},
                {"match": "test -d '", "output": "OK\n"},
            ],
        },
        "a Compose preview: its own copies of the repository's files, a directory of the application that is a file in the pull request",
    ),
    ("files.dockercompose", "dockercompose.content", {}, "a `content:` file written by write_deployment_configurations(), not before `up`"),
    ("nonroot.dockercompose", "nonroot.dockercompose", {}, "a Compose application with an SSH user that is not root"),
]


def preserve(base, suffix, change, about):
    case = copy.deepcopy(base)
    case["id"] = f"preserve.{suffix}"
    case["about"] = f"Preserve Repository: {about}"
    case["settings"] = {**case.get("settings", {}), "is_preserve_repository_enabled": True}
    if "fileStorages" in change:
        case["fileStorages"] = change["fileStorages"]
    if "compose" in change:
        case["responses"] = [r for r in case["responses"] if r.get("match") != "ls-tree HEAD"] + [{"match": "ls-tree HEAD", "output": change["compose"]}]
    case["responses"] = change.get("responses", []) + case.get("responses", [])
    return case


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith("preserve.")]
    by_id = {r["id"]: r for r in runs}
    data["runs"] = runs + [preserve(by_id[base], suffix, change, about) for base, suffix, change, about in CASES]
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
