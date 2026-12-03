"""DP-230: writes the `sharedimage.*` runs of cases.json — ApplicationDeploymentJob::ensureRegistryImageIsNotShared(): a
deployment that builds and pushes a Docker image name another application of the team builds too is refused before
anything runs (Application::otherApplicationBuildingSameImage(), sharedImageNameMessage()). Each run is an existing run
with `otherApplications` (applications the emitter makes in the same environment, after the application). Replaces the
earlier `sharedimage.*` runs and leaves every other run as it is.

    python3 sharedimage-cases.py cases.json
"""
import copy
import json
import sys

IMAGE = "ghcr.io/acme/app"

# The run each run copies, its suffix, the other applications, what else changes, and what it is about.
CASES = [
    ("dockerfile.registry", "dockerfile", [{"name": "app-staging", "build_pack": "dockerfile", "docker_registry_image_name": IMAGE}], {}, "another Dockerfile application builds the same image: refused"),
    ("dockerfile.registry", "nixpacks", [{"name": "worker", "build_pack": "nixpacks", "docker_registry_image_name": IMAGE}], {}, "a Nixpacks application builds the same image: refused"),
    ("dockerfile.registry", "dockerimage", [{"name": "mirror", "build_pack": "dockerimage", "docker_registry_image_name": IMAGE, "docker_registry_image_tag": "1"}], {}, "a Docker image application that runs the same image builds nothing: deployed"),
    ("dockerfile.registry", "other-name", [{"name": "app-staging", "build_pack": "dockerfile", "docker_registry_image_name": IMAGE + "-staging"}], {}, "another image name: deployed"),
    ("run.first", "self-dockerimage", [{"name": "app-staging", "build_pack": "dockerfile", "docker_registry_image_name": "nginx"}], {}, "this application runs a Docker image: it pushes nothing, so it is not refused"),
    ("dockerfile.restart", "restart", [{"name": "app-staging", "build_pack": "dockerfile", "docker_registry_image_name": IMAGE}], {"application": {"docker_registry_image_name": IMAGE}}, "a restart builds nothing: not refused"),
]


def shared(base, suffix, others, change, about):
    case = copy.deepcopy(base)
    case["id"] = f"sharedimage.{suffix}"
    case["about"] = f"a shared Docker image name: {about}"
    case["otherApplications"] = copy.deepcopy(others)
    if "application" in change:
        case["application"] = {**case.get("application", {}), **change["application"]}
    return case


def main():
    path = sys.argv[1]
    with open(path) as f:
        data = json.load(f)
    runs = [r for r in data["runs"] if not r["id"].startswith("sharedimage.")]
    by_id = {r["id"]: r for r in runs}
    data["runs"] = runs + [shared(by_id[base], suffix, others, change, about) for base, suffix, others, change, about in CASES]
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


main()
