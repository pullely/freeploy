"""DP-157: writes the `preview-simple.*` runs of cases.json — the deployment of pull request #7 of an application with
a pasted Dockerfile. Coolify's deploy_pull_request() does not look at the pasted Dockerfile: it clones the pull
request's head of the application's repository and builds the repository's Dockerfile, as for a Dockerfile application,
under the pasted Dockerfile's image names (generate_image_names(): `<name>:build` and `<name>:latest`). Each run is a
`simple.*` run made a preview with `preview.dockerfile.first`'s preview, deployment and pull request answer. Replaces
the earlier `preview-simple.*` runs and leaves every other run as it is.

    python3 simple-preview-cases.py cases.json
"""
import copy
import json
import sys

BASES = [
    ("simple.first", "first", "the first preview"),
    ("simple.rolling", "rolling", "over a running production container"),
    ("simple.registry", "registry", "with the application's registry image name: pushed as <name>:latest"),
    ("simple.build-fails", "build-fails", "the build fails"),
    ("simple.args", "args", "with build-time variables"),
]


def preview(base, model, suffix, about):
    case = copy.deepcopy(base)
    case["id"] = f"preview-simple.{suffix}"
    case["about"] = f"a preview of a pasted Dockerfile: {about}"
    case["preview"] = copy.deepcopy(model["preview"])
    case["deployment"] = copy.deepcopy(model["deployment"])
    ls_remote = next(r for r in model["responses"] if r["match"] == "ls-remote")
    case["responses"] = [ls_remote] + case.get("responses", [])
    return case


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith("preview-simple.")]
    by_id = {r["id"]: r for r in runs}
    model = by_id["preview.dockerfile.first"]
    data["runs"] = runs + [preview(by_id[base], model, suffix, about) for base, suffix, about in BASES if base in by_id]
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
