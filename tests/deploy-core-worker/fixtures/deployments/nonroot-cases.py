"""DP-155: writes the `nonroot.*` runs of cases.json — deployments to a server Coolify reaches as an SSH user that is not
root (Server::isNonRoot()): every instant_remote_process() list through parseCommandsByLineForSudo(), every
execute_remote_command() through parseLineForSudo() (`sudo docker exec` for `docker exec`), the SSH user's home and
root's Docker config. Each run is an existing run with the server's user `deploy` and its home `/home/deploy`. Replaces
the earlier `nonroot.*` runs and leaves every other run as it is.

    python3 nonroot-cases.py cases.json
"""
import copy
import json
import sys

HOME = {"match": "echo $HOME", "output": "/home/deploy\n"}

# The run each non-root run copies, and what it is about.
BASES = [
    ("run.first", "first", "a Docker image's first deployment; root's Docker config, as the SSH user has none"),
    ("run.rolling", "rolling", "a rolling update over a running container"),
    ("run.post", "post", "a post-deployment command in the container"),
    ("run.post.fails", "post.fails", "a post-deployment command that fails"),
    ("run.up-fails", "up-fails", "`docker compose up` fails: the failure names the command with sudo"),
    ("run.pull-fails.registry", "pull-fails.registry", "the registry refuses the pull: the hint names the SSH user"),
    ("dockerfile.first", "dockerfile", "a Dockerfile build"),
    ("dockerfile.build-fails", "dockerfile.build-fails", "a Dockerfile build that fails"),
    ("dockerfile.registry", "dockerfile.registry", "a Dockerfile build pushed to the registry"),
    ("simple.first", "simple", "a pasted Dockerfile"),
    ("nixpacks.first", "nixpacks", "a Nixpacks build"),
    ("static.first", "static", "a static site"),
    ("deploykey.first", "deploykey", "a private repository with a deploy key"),
    ("ghapp.first", "ghapp", "a private repository through a GitHub App"),
    ("dockercompose.first", "dockercompose", "a Docker Compose application"),
    ("preview.dockerimage.first", "preview", "a Docker image application's preview"),
    ("files.first", "files", "a content file written before the container starts"),
    ("files.empty-directory", "files.empty-directory", "Docker's empty directory replaced by a content file"),
]


def nonroot(base, suffix, about):
    case = copy.deepcopy(base)
    case["id"] = f"nonroot.{suffix}"
    case["about"] = f"a non-root SSH user: {about}"
    case["server"] = {**case.get("server", {}), "user": "deploy"}
    case["responses"] = [HOME] + case.get("responses", [])
    return case


# The sudo rules themselves, on the lines Coolify's own helpers write and on the shapes the rules treat apart.
LINES = [
    "docker ps -a",
    "  docker ps",
    "# a comment",
    "! test -f /x",
    "!  ! test -f /x",
    "if ! test -f /x; then echo no; fi",
    "if test -d /x; then",
    "ifconfig eth0",
    "cd /data/coolify",
    "command -v docker",
    "echo $HOME",
    "export A=1",
    "true",
    "done",
    "docker version >/dev/null 2>&1 && echo 'ok' || echo 'no'",
    "mkdir -p /data/coolify/applications/x",
    "mkdir -p /data/coolify/applications/x && chmod 700 /data/coolify/applications/x",
    "mkdir -p /data/coolify/a; touch /data/coolify/a/b",
    "mkdir -p /etc/coolify",
    "mkdir -p /tmp/coolify-x",
    "mkdir -p /data/coolify/a /data/coolify/b",
    "mkdir -p '/data/coolify/quoted'",
    "echo 'YQ==' | base64 -d | tee /data/coolify/x > /dev/null",
    "cat /x | grep 'a | b' | wc -l",
    "docker inspect --format '{{.State.Status}} | {{.Name}}' x | head -1",
    "printf \"%s | %s\" a b | sudo tee /x",
    "curl -fsSL https://get.docker.com | sh",
    "curl -fsSL https://x | bash -s -- --flag",
    "sh -c 'echo it'\\''s'",
    "sudo sh -c 'docker ps'",
    "sudo bash -c 'a && b'",
    "x=$(docker ps -q) && docker rm $x",
    "docker ps | grep a || echo none",
    "test -f /x && echo `date`",
    "a \\| b | c",
]


def functions():
    for index, line in enumerate(LINES, 1):
        yield {"id": f"sudo.lines.{index:02d}", "fn": "parseCommandsByLineForSudo", "args": [[line], "deploy"]}
        yield {"id": f"sudo.line.{index:02d}", "fn": "parseLineForSudo", "args": [line, "deploy"]}
    yield {"id": "sudo.lines.list", "fn": "parseCommandsByLineForSudo", "args": [LINES[:6], "ubuntu"]}


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith("nonroot.")]
    by_id = {r["id"]: r for r in runs}
    data["runs"] = runs + [nonroot(by_id[base], suffix, about) for base, suffix, about in BASES]
    data["functions"] = [f for f in data["functions"] if not f["id"].startswith("sudo.")] + list(functions())
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
