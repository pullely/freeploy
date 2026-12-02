"""DP-154: writes the `files.*` runs of cases.json — the file storages an application's deployment writes to the
server before `docker compose up` (ApplicationDeploymentJob::write_missing_content_files(), EnsureContentFilesOnServer,
LocalFileVolume::saveStorageOnServer()). Replaces the earlier `files.*` runs and leaves every other run as it is.

    python3 files-cases.py cases.json
"""
import json
import sys

W = "/data/coolify/applications/app0000000000000000000001"
# What the processes of a content file are asked by: the state script, the confinement script, the symlink check.
STATE = "state=empty-directory"
CONFINE = "resolve() {"
LINK = "test -L "


def state(*outputs):
    return {"match": STATE, "sequence": [{"output": output} for output in outputs]}


CONF = {"fs_path": f"{W}/nginx.conf", "mount_path": "/etc/nginx/conf.d/default.conf", "content": "server {\n    listen 80;\n}\n"}


def run(id, about, files, responses, **extra):
    case = {"id": f"files.{id}", "about": f"file storages: {about}", "fileStorages": files, "responses": responses}
    case.update(extra)
    return case


def cases(runs_by_id):
    dockerfile = runs_by_id["dockerfile.first"]
    preview = runs_by_id["preview.dockerimage.first"]
    yield run("first", "a content file that is missing on the server is written before the container starts", [CONF], [state("1:missing\n", "1:missing\n"), {"match": CONFINE, "output": "OK\n"}])
    yield run("exists", "a content file that is on the server is not changed", [CONF], [state("1:file\n")])
    yield run("empty-directory", "Docker made an empty directory at the path: it is replaced by the file", [CONF], [state("1:empty-directory\n", "1:empty-directory\n"), {"match": CONFINE, "output": "OK\n"}])
    yield run("directory", "a directory that is not empty is at the path: a warning, nothing written", [CONF], [state("1:directory\n")])
    yield run("other", "a symbolic link is at the path: a warning, nothing written", [CONF], [state("1:other\n")])
    yield run("unknown", "the state of the path cannot be read: a warning", [CONF], [])
    yield run(
        "several",
        "a file with chown and chmod, an empty file, and a directory, a host file and a file from the repository, which are not written",
        [
            {"fs_path": f"{W}/config/app.ini", "mount_path": "/app/app.ini", "content": "[app]\nname=it's \"quoted\"\n", "chown": "1000:1000", "chmod": "640"},
            {"fs_path": f"{W}/empty.txt", "mount_path": "/app/empty.txt"},
            {"fs_path": f"{W}/uploads", "mount_path": "/app/uploads", "is_directory": True},
            {"fs_path": "/etc/hosts", "mount_path": "/etc/hosts.host", "is_host_file": True},
            {"fs_path": f"{W}/from-git.conf", "mount_path": "/app/from-git.conf", "is_based_on_git": True, "content": "git"},
        ],
        [state("1:missing\n2:missing\n", "1:missing\n", "1:missing\n"), {"match": CONFINE, "output": "OK\n"}],
    )
    yield run("relative", "a relative path is resolved in the application's directory", [{"fs_path": "./conf/site.conf", "mount_path": "/etc/site.conf", "content": "a=b\n"}], [state("1:missing\n", "1:missing\n"), {"match": CONFINE, "output": "OK\n"}])
    yield run("outside", "a path outside of the application's directory: written unless it is a symbolic link", [{"fs_path": "/srv/shared/app.conf", "mount_path": "/etc/app.conf", "content": "a=b\n"}], [state("1:missing\n", "1:missing\n"), {"match": LINK, "output": "OK\n"}])
    yield run("outside.link", "a symbolic link outside of the application's directory is not written through", [{"fs_path": "/srv/shared/app.conf", "mount_path": "/etc/app.conf", "content": "a=b\n"}], [state("1:missing\n"), {"match": LINK, "output": "LINK\n"}])
    yield run("escapes", "the resolved path leaves the application's directory: not written", [CONF], [state("1:missing\n"), {"match": CONFINE, "output": "NOK\n"}])
    yield run("unsafe", "a path with shell characters is refused with a warning", [{"fs_path": f"{W}/a;b.conf", "mount_path": "/etc/a.conf", "content": "x"}], [])
    yield run("write-fails", "writing the file fails: a warning, the deployment goes on", [CONF], [state("1:missing\n", "1:missing\n"), {"match": CONFINE, "output": "OK\n"}, {"match": f"tee '{W}/nginx.conf'", "errorOutput": "tee: /data/coolify/applications/app0000000000000000000001/nginx.conf: Read-only file system\n", "exitCode": 1}])
    yield run(
        "dockerfile",
        "a Dockerfile application's content file is written after the build, before the container starts",
        [CONF],
        dockerfile["responses"] + [state("1:missing\n", "1:missing\n"), {"match": CONFINE, "output": "OK\n"}],
        application=dockerfile["application"],
    )
    yield run(
        "preview",
        "a preview of a Docker image application mounts the application's own content file",
        [CONF],
        [state("1:missing\n", "1:missing\n"), {"match": CONFINE, "output": "OK\n"}],
        application=preview["application"],
        preview=preview["preview"],
        deployment=preview["deployment"],
    )


COMPOSE = """services:
  web:
    image: nginx:1.27-alpine
    environment:
      SERVICE_FQDN_WEB_80: /
    volumes:
      - type: bind
        source: ./nginx/default.conf
        target: /etc/nginx/conf.d/default.conf
        content: |
          server {
              listen 80;
          }
      - ./static:/usr/share/nginx/html
"""


def compose_cases(runs_by_id):
    base = runs_by_id["dockercompose.images"]
    application = dict(base["application"])
    ls_remote = base["responses"][0]
    compose = {"match": "ls-tree HEAD", "output": COMPOSE}
    yield run("dockercompose", "a Docker Compose application's `content:` file is written before `docker compose up`", [], [ls_remote, compose, state("1:missing\n", "1:missing\n")], application=application)
    yield run("dockercompose.exists", "a Docker Compose application's `content:` file that is on the server is not changed", [], [ls_remote, compose, state("1:file\n")], application=application)
    preview = runs_by_id["preview.dockercompose.first"]
    yield run(
        "dockercompose.preview",
        "a Docker Compose application's preview writes its own copy of the `content:` file, at its -pr- path",
        [],
        [r for r in preview.get("responses", []) if r.get("match") != "ls-tree HEAD"] + [compose, state("1:missing\n", "1:missing\n")],
        application={**preview["application"], "docker_compose_raw": COMPOSE, "docker_compose_domains": json.dumps({"web": {"domain": "https://web.example.com"}})},
        preview=preview["preview"],
        deployment=preview["deployment"],
    )


DIR = {"fs_path": f"{W}/uploads", "mount_path": "/app/uploads", "is_directory": True}


def storage(id, about, action, files, responses):
    return {"id": f"storage.{id}", "about": f"the storage page: {about}", "storageAction": action, "fileStorages": files, "responses": responses}


def storage_cases():
    ok = {"match": CONFINE, "output": "OK\n"}
    yield storage("save.file", "a file mount is written", "save", [CONF], [state("1:missing\n"), ok])
    yield storage("save.file.exists", "a file that is on the server is written again", "save", [CONF], [state("1:file\n"), ok])
    yield storage("save.file.empty-directory", "an empty directory at the path is replaced by the file", "save", [CONF], [state("1:empty-directory\n"), ok])
    yield storage("save.file.directory", "a directory that is not empty at the path: refused", "save", [CONF], [state("1:directory\n"), ok])
    yield storage("save.file.other", "a symbolic link at the path: refused", "save", [CONF], [state("1:other\n"), ok])
    yield storage("save.file.unknown", "the state of the path cannot be read: refused", "save", [CONF], [ok])
    yield storage("save.file.escapes", "the resolved path leaves the directory: refused", "save", [CONF], [state("1:missing\n"), {"match": CONFINE, "output": "NOK\n"}])
    yield storage("save.file.outside", "a file outside the directory is written unless it is a symbolic link", "save", [{"fs_path": "/srv/shared/app.conf", "mount_path": "/etc/app.conf", "content": "a=b\n", "chown": "33:33", "chmod": "600"}], [state("1:missing\n"), {"match": LINK, "output": "OK\n"}])
    yield storage("save.file.link", "a symbolic link outside the directory: refused", "save", [{"fs_path": "/srv/shared/app.conf", "mount_path": "/etc/app.conf", "content": "a=b\n"}], [{"match": LINK, "output": "LINK\n"}])
    yield storage("save.file.write-fails", "the write fails", "save", [CONF], [state("1:missing\n"), ok, {"match": f"tee '{W}/nginx.conf'", "errorOutput": "tee: Read-only file system\n", "exitCode": 1}])
    yield storage("save.directory", "a directory mount is made", "save", [DIR], [state("1:missing\n"), ok])
    yield storage("save.directory.exists", "a directory that is on the server", "save", [DIR], [state("1:directory\n"), ok])
    yield storage("save.directory.other", "a symbolic link at a directory's path is not refused", "save", [DIR], [state("1:other\n"), ok])
    yield storage("save.directory.is-file", "a file at a directory mount's path: read into the row, which becomes a file mount", "save", [DIR], [state("1:file\n"), ok, {"match": "stat -c%s", "output": "14\n"}, {"match": "head -c", "output": "hello\nworld\n\n"}])
    yield storage("save.directory.too-large", "a file over 5 MB at a directory mount's path: its placeholder", "save", [DIR], [state("1:file\n"), ok, {"match": "stat -c%s", "output": "6000000\n"}])
    yield storage("save.directory.outside", "a directory outside the directory: no symbolic link check", "save", [{"fs_path": "/srv/data", "mount_path": "/data", "is_directory": True}], [state("1:missing\n")])
    yield storage("save.host-file", "a host file is never written", "save", [{"fs_path": "/etc/hosts", "mount_path": "/etc/hosts", "is_host_file": True}], [])
    yield storage("delete.file", "a file is deleted on the server", "delete", [CONF], [ok, {"match": "test -f '", "output": "OK\n"}])
    yield storage("delete.directory", "a directory is deleted on the server", "delete", [DIR], [ok, {"match": "test -f '", "output": "NOK\n"}, {"match": "test -d '", "output": "OK\n"}])
    yield storage("delete.missing", "nothing at the path: nothing deleted", "delete", [CONF], [ok, {"match": "test -f '", "output": "NOK\n"}, {"match": "test -d '", "output": "NOK\n"}])
    yield storage("delete.escapes", "the resolved path leaves the directory: refused", "delete", [CONF], [{"match": CONFINE, "output": "NOK\n"}])
    yield storage("delete.outside", "a path outside the directory is never deleted", "delete", [{"fs_path": "/srv/shared/app.conf", "mount_path": "/etc/app.conf", "content": "a"}], [])
    yield storage("delete.host-file", "a host file is never deleted", "delete", [{"fs_path": "/etc/hosts", "mount_path": "/etc/hosts", "is_host_file": True}], [])


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith(("files.", "storage."))]
    by_id = {r["id"]: r for r in runs}
    data["runs"] = runs + list(cases(by_id)) + list(compose_cases(by_id)) + list(storage_cases())
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
