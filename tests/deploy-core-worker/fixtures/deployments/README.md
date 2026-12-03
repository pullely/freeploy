# Deployment goldens (DP-56, DP-61, DP-72, DP-136, DP-138, DP-143)

What Coolify's own PHP does when it deploys an application — a Docker image (DP-56), and the builds
on the server: a Dockerfile in a public Git repository, a pasted Dockerfile, Nixpacks and a static
site (DP-61), and a private repository cloned through a GitHub App or with a deploy key
(DP-72) — so that the TypeScript ports in `apps/deploy-core-worker/src/deployments/` can be
held to it: the compose file and the `.env` file byte for byte, and the whole deployment command
by command.

- `cases.json` — the cases. A **run** is one deployment: the application, its settings, variables,
  storages, server and destination (only the fields that differ from `defaults`), the deployment's
  own flags, and what each SSH process answers (`responses`). A **function** case is one helper of
  Coolify's and its arguments.
- `emit.php` — runs every case through Coolify's real code and prints the results. Nothing in it
  is a port. It boots the Laravel application as Coolify's own test suite does (the `testing`
  connection: SQLite in memory, `database/schema/testing-schema.sql` and every later migration),
  builds each run's team, server, destination, project, environment and application as real
  models, queues the deployment with `queue_application_deployment()` and lets the sync queue run
  the real `ApplicationDeploymentJob`. No server is contacted: `Process::fake()` answers every SSH
  process with what the case scripts and records the script (and the standard input) it was
  given. `Sleep`, notifications, the other queued jobs and the two broadcast events are Laravel's
  fakes, and time stands still at 2026-11-20 10:11:12 UTC. Each run is a database transaction that
  is rolled back. The public GitHub source (id 0) is created once, as Coolify's `GithubAppSeeder`
  creates it. A run can say what an earlier deployment stored (`earlierDeployments`, with
  `"configuration_snapshot": "current"` for the configuration the application has) and what the
  user changed since (`changedSince`).
- `goldens.json` — its output. Never edited by hand. Its head comment in `emit.php` describes the
  format (what a process or a log entry leaves out, and the `strings` table of repeated strings).

## What a run records

Every process in order (the script after Coolify's SSH wrapping is taken off, its standard input),
the deployment row at the end (status, every log entry with its command, type, hidden flag and
batch), the application's status, `custom_labels` and restart counters, the application's other
deployments, every sleep, every notification, every other job that was queued, and the exception
the job ended with. A run with `"view": true` also records what `Show` renders
(`decode_remote_command_output`) and what the two exports return.

For a build a run also records, under `build`, what the job read and what it left: the Git and
build columns of the application and its settings as Coolify stored them before the job ran (`row`:
after the models' mutators and defaults), its variables in the order the job reads them
(`variables`: with the ones a creating hook made, such as a Nixpacks application's
`NIXPACKS_NODE_VERSION`), what `pendingDeploymentConfigurationDiff()` answered (`configurationDiff`),
and afterwards the health check columns, the saved SSH host keys and the variables the job created.
The deployment row has its `commit_message`.

Out of the runs come 131 different compose files (`generate_compose_file()`) and as many `.env`
files (`generate_runtime_environment_variables()`), each compared byte for byte in
`src/deployments-compose.test.ts` for the Docker image runs. `src/deployments-engine.test.ts`
replays 475 runs through the engine — 149 of a Docker image, and 326 builds: 79 of a Dockerfile in a
repository (`dockerfile.*`), 55 of a pasted Dockerfile (`simple.*`), 85 of Nixpacks (`nixpacks.*`),
67 of a static site (`static.*`), 21 of a private repository through a GitHub App (`ghapp.*`) and 19
with a deploy key (`deploykey.*`) — with a fake executor that answers what the PHP run was
answered, and compares the processes (script and standard input, so every Dockerfile, build script,
build-time and runtime `.env` file, Nixpacks plan and compose file a build writes), the log, the
statuses, the sleeps, the notifications, the queued jobs, the exception, and for a build the commit,
its message and what it left on the application. Every build is replayed a second time one step at
a time, with only the engine's state kept as JSON between the steps. The function cases (`convertDockerRunToCompose`, the `.env` value escaping, log
redaction, `escapeshellarg`, Symfony's `Yaml::dump`, the docker stop timeout, the Git SSH setup
command, the incomplete-line buffer of a process's output) are compared in
`src/deployments-functions.test.ts`.

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e`, in a copy you can write to:

```sh
composer install --no-dev --no-scripts --ignore-platform-reqs --no-interaction
printf 'APP_ENV=testing\nAPP_KEY=base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\nAPP_DEBUG=true\nDB_CONNECTION=sqlite\nDB_DATABASE=:memory:\nCACHE_STORE=array\nCACHE_DRIVER=array\nSESSION_DRIVER=array\nQUEUE_CONNECTION=sync\n' > .env
php /path/to/freeploy/tests/deploy-core-worker/fixtures/deployments/emit.php "$PWD" \
  /path/to/freeploy/tests/deploy-core-worker/fixtures/deployments/cases.json \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/deployments/goldens.json
```

It takes about a minute and a half. A third argument keeps only the cases whose id starts with it
(`php emit.php "$PWD" cases.json compose.` — for looking at one case, not for the committed
file). The committed file was emitted with PHP 8.3.6 (cli) with the sqlite3 extension, Laravel
12.72.0 and Coolify 4.7.6. The emitter runs in Laravel's `testing` environment, so the `APP_KEY`
that counts is the one of Coolify's own `.env.testing` (the `.env` above only has to exist): it
serves the models' `encrypted` casts in memory, and it is the key of the build secrets hash
(`COOLIFY_BUILD_SECRETS_HASH`), which the tests give the engine as `GOLDEN_APP_KEY`. Two runs of
the emitter give the same file.

`cases.json` is the artifact: it was first written by a script and is edited as JSON since.
The build runs (DP-61: `dockerfile.*`, `simple.*`, `nixpacks.*`, `static.*`) are the exception:
`build-cases.py` writes them from `build-cases-body.py`, replacing the earlier build runs and
leaving every other run as it is (`python3 build-cases.py cases.json build-cases-body.py`), so they
are changed there and written again, then emitted. The private repository runs (DP-72: `ghapp.*`,
`deploykey.*`) are written the same way by `private-cases.py`
(`python3 private-cases.py cases.json ../sources/cases.json`). A GitHub App run gives the App (its
key is the RSA test key of `../sources`) and what GitHub answers (`github`, through `Http::fake()`:
the installation token, the repository); a deploy key run gives the key, a throwaway ed25519 test
key that protects nothing. The run records the requests sent to GitHub and the
`repository_project_id` the job stored.

## Docker Compose applications (DP-136)

`compose-cases.py` writes the `dockercompose.*` runs (`python3 compose-cases.py cases.json`): a Compose application
from a public repository whose file the server reads from the Git objects (`Application::loadComposeFile()`), which
is parsed (`applicationParser()`), built (`docker compose build`), pulled and started (`docker compose up -d`) by
`deploy_docker_compose_buildpack()` — a built service and an image, images only with a generated password, a
running application whose old containers go, build-time variables with ARG lines added to a Dockerfile and env files
of the repository, a failing build, a missing file, a file Coolify refuses and a repository the server cannot read.
For these runs `Str::random()` is counted (`Str::createRandomStringsUsing`), so the folder in `/tmp` the file is read
in has the same name every time. The run records the variables the parser created (`build.createdVariables`), with
the generated values the replay hands to the port. DP-138 adds `dockercompose.ghapp.*` and `dockercompose.deploykey.*`:
the same application from a private repository, its file read on the server through a GitHub App (the installation
token in the URL and in the `-c url.….insteadOf` options of the clone; a pinned commit, no submodules, a repository the
server cannot read, one that does not exist) and with a deploy key (the SSH setup and the key written on the server and
removed by the script's `trap`; a pinned commit, an `ssh://` URL with its port, a host key the application saved, a
key without access, a repository the server cannot read). `src/deployments-engine.test.ts` replays them as every other run,
with one difference: the value of the `coolify.build-fingerprint` label of a written Compose file is not compared,
as Freeploy's fingerprint hashes other inputs than Coolify's configuration snapshot (see
`apps/deploy-core-worker/src/deployments/compose-buildpack.ts`).

## Preview deployments (DP-143)

`preview-cases.py` writes the `preview.*` runs (`python3 preview-cases.py cases.json`): the deployment of pull request
#7 (`pull_request_id`, `git_type`) of a Dockerfile, a Nixpacks and a static site application (`deploy_pull_request()`)
and of a Docker image application (its preview's tag), from the public GitHub source, a repository without a source, a
GitHub App and a deploy key; over a running preview container, with preview variables (changed copies and a preview-only
one; public pull request deployments with and without `keeps_production_values`), a preview domain the preview keeps,
one from the URL template with the source's port, none, volumes with and without the `-pr-` suffix, host ports and
custom labels, consistent names, build secrets, a forced rebuild, a failing build, a pull request added by hand (no git
type: nothing fetched), and an application without ports (PHP's "Undefined array key 0"). A case's `preview` is the
`ApplicationPreview` row the emitter makes (`uuid` prv…1), its `previewVariables` change the preview copies the created
hook made, or add preview variables. A run with a preview also records, under `preview`, the row before and after the
job (`generate_preview_fqdn()` in its constructor), the preview variables in the order the job reads them, and the
status of each `ApplicationPullRequestUpdateJob` it queued.

DP-149 adds the `preview.dockercompose.*` runs (same script): a Docker Compose application (its `docker_compose_raw` and
domains from earlier deployments) deployed for pull request #7 — the preview's domains (`generate_preview_fqdn_compose()`
in the constructor), the base branch's file read on the server, or the pull request's own file read from the checkout
(`is_same_repository`; a missing one stops the deployment), preview variables, a public preview, a preview domain it
keeps, a renamed service on a named network, running preview containers, a failing build. The preview's `after` also has
its `docker_compose_domains`.

DP-153 adds `preview.{gitlab,gitea}.{other,deploykey}` and `preview.bitbucket.*` (same script): a repository on GitLab,
Gitea or Bitbucket, by its URL and with a deploy key — a merge request's `merge-requests/<id>/head`, a Gitea pull
request's `pull/<id>/head`, a Bitbucket pull request's commit (Bitbucket has no pull request refs over git), and a
Bitbucket redeploy without a commit (`resolve_bitbucket_pull_request_commit()`: the latest earlier deployment's commit,
or the deployment fails). Regenerated in full for DP-153: the random values of the Docker Compose runs
(`dockercompose.*`, `preview.dockercompose.*`) are not the same from one machine to the next, so those runs changed too;
they are replayed with whatever values the file records.

## File storages (DP-154)

`files-cases.py` writes the `files.*` runs (`python3 files-cases.py cases.json`): the content files an application's
deployment writes to the server before `docker compose up` (`write_missing_content_files()`: EnsureContentFilesOnServer
and `LocalFileVolume::saveStorageOnServer()`, over `instant_remote_process()`) — a missing file, one that is there, an
empty directory Docker made (replaced: `FileStorageChanged`), a directory that is not empty, a symbolic link, a state
the server does not answer, a file with `chown` and `chmod`, an empty file, the mounts that are never written
(directories, host files, files from the repository), a relative path, a path outside the application's directory
(the symbolic link check) and one whose resolved path leaves it, a path with shell characters, a write that fails, a
Dockerfile build, a preview (the application's own files), and a Docker Compose application's `content:` mount (the
administrator's host path; a preview's `-pr-7` copy; the parse's `ServerStorageSaveJob`s). The case's file storages are
inserted with their content encrypted as the model's `encrypted` cast stores it.

## A non-root SSH user (DP-155)

`nonroot-cases.py` writes the `nonroot.*` runs (`python3 nonroot-cases.py cases.json`): eighteen existing runs — Docker
image deployments (a first one with root's Docker config, a rolling update, post-deployment commands, a failing `up`, a
registry that refuses the pull), the builds of every build pack, a deploy key, a GitHub App, a Docker Compose
application, a preview and content files — with the server's user `deploy` and its home `/home/deploy`: every
`instant_remote_process()` list through `parseCommandsByLineForSudo()`, every `execute_remote_command()` through
`parseLineForSudo()` or as `sudo docker exec`, the ownership step after `mkdir -p` of a Coolify directory, and the
`DOCKER_CONFIG` prefix of a pull. It also writes the `sudo.lines.*` and `sudo.line.*` function cases: both rules on the
lines Coolify's helpers write and on the shapes they treat apart (comments, negations, keywords, `&&`, `||`, `$(`,
backticks, quoted and unquoted pipes, `| sh`, `sh -c`, a line that is already one `sudo sh -c`).

## Previews of a pasted Dockerfile (DP-157)

`simple-preview-cases.py` writes the `preview-simple.*` runs (`python3 simple-preview-cases.py cases.json`): five
`simple.*` runs deployed for pull request #7. `deploy_pull_request()` does not write the pasted Dockerfile: it clones the
pull request's head of the application's repository and builds the repository's Dockerfile (at the application's
`dockerfile_location`), with `build_image()`'s pure-Dockerfile build and the pasted Dockerfile's image names
(`<name>:latest`, the production image's name).

## Build servers (DP-156)

`buildserver-cases.py` writes the `buildserver.*` runs (`python3 buildserver-cases.py cases.json`): existing runs with a
build server of the team (`buildServers`: a Server with the build role and an SSH host of its own, made after the
deployment's server, so its id is 2) and "Use a Build Server" on, or a deployment server set to deployments only —
`selectBuildServer()` and the build on the build server: a Dockerfile, Nixpacks, a static site, a pasted Dockerfile, a
preview, a push the registry refuses, a failing build, the image of the commit pulled on the build server, restarts
with and without the image, a build server whose SSH user has no Docker config, a deployments-only server (with and
without an image name, with no build server), no usable build server with and without the team's fallback, a build server
that is not reachable, a Docker image application (the setting does not count) and SSH users that are not root. The
emitter records the build server a process ran on (`server`: its name; absent for the deployment's server), and a
response with a `server` answers only that server's processes. The replay gives the build server's processes to the
engine's second executor (`buildExecutor`), which must ask for each where Coolify ran it.

`merge.php` puts the runs of a partial emit (`php emit.php "$PWD" cases.json files.`) into the committed `goldens.json`
(`php merge.php goldens.json partial.json > merged.json`), with emit.php's `strings` table and encoding, so the other
runs stay byte for byte as they were: a Compose run's `coolify.build-fingerprint` label is not the same from one Coolify
checkout to the next, so a full emit changes runs no case touched.

## HTTPS credentials (DP-175)

`https-cases.py` writes the `https.*` runs (`python3 https-cases.py cases.json`, then a partial emit with the prefix
`https.` merged with `merge.php`): a repository on a custom Git host cloned by its http(s) URL with `git_https_username`
and `git_https_password` — the `git -c 'http.<origin>.extraHeader=Authorization: Basic …'` option of
`gitHttpsCredentialConfigOption()` on the ls-remote, the clone and the later git commands (a pinned commit, a short commit
of a shallow clone, submodules, Git LFS, a GitLab merge request's ref), a token without a username, an http URL with a
port, an SSH URL (no header, the password still redacted), a Nixpacks build, a clone and an ls-remote the host refuses
(the password and the header's value redacted from the log), and a Docker Compose application whose file is read on the
server with the header on the ls-remote and the clone only.

## GitLab and Gitea Apps (DP-176)

`oauth-cases.py` writes the `oauth.*` runs (`python3 oauth-cases.py cases.json`, a partial emit with the prefix `oauth.`,
then `merge.php`). A run's `oauthApp` is the GitLab or Gitea App the emitter makes (`kind`, the row with its OAuth tokens,
and `privateKey`, the App's own SSH key — the deploy key runs' throwaway test key); the token refresh goes through
`Http::fake()` with the case's `github` answers, and `SafeWebhookUrl::resolveHostsUsing()` answers a public address for
the instance's host, so no DNS is asked. A run with an App records the requests (`github`) and the App's access token
after the job (`oauthAccessToken`). The runs: a connected GitLab App (`oauth2:<token>@` in the URL, the token's `-c
url.….insteadOf` options), with a pinned commit and no submodules, an expired token refreshed (and the refreshed token
used) or refused, a connected Gitea App under a sub-path with a port, a merge request and a pull request, an App that is
not connected with its own SSH key (and its port) and with a pull request, one with neither (a public repository), a
clone that fails (the token redacted from the log), and a Docker Compose application's file read on the server through
a connected App and with an App's key.

## Railpack (DP-177)

`railpack-cases.py` writes the `railpack.*` runs (`python3 railpack-cases.py cases.json`, a partial emit with the prefix
`railpack.`, then `merge.php`): `deploy_railpack_buildpack()` and `build_railpack_image()` — a first build with
build-time, literal and runtime-only variables, a rolling update, no variables and no domain, the application's own
install, build and start commands with RAILPACK_* and NIXPACKS_* variables and apt packages (with and without Railpack's
`...`), the repository's railpack.json made into `.coolify/railpack.generated.json` (with its own `$schema`, under a base
directory, empty, no JSON, a JSON string), a forced rebuild, a dotted name and the Docker client's own variables
(DOCKER_HOST, BUILDX_BUILDER) kept out of the build, build secrets, a static site (with a publish directory, a single
page application, an unsupported web server image), buildx missing on the server or in the helper, `railpack prepare`
and the build failing, a plan that is no JSON, a remote secret reference, a pull request, an image that exists, and a
build (and a static site's) on a build server (DP-156: the `buildServers` of the build server runs).

## Docker Swarm (DP-182)

`swarm-cases.py` writes the `swarm.*` runs (`python3 swarm-cases.py cases.json`, a partial emit with the prefix `swarm.`,
then `merge.php`): existing runs on a Swarm manager (or worker) whose destination is a SwarmDocker on `coolify-overlay`.
`emit.php` makes that destination when the case's `serverSettings` say Swarm, and removes the StandaloneDocker the
server's created hook made (the job looks its destination up by id among the standalone ones first). The runs:
`generate_compose_file()`'s `deploy` block (replicas, start-first update and rollback, the labels, the CPU and memory
limits and reservations, custom placement constraints merged with `array_merge()`, "only worker nodes" on and off, a
preview's single replica, GPU devices, a log drain, custom Docker options, a consistent name, volumes),
`rolling_update()`'s `docker stack deploy` (and its failure), no containers from `getCurrentApplicationContainerStatus()`
(pre- and post-deployment commands skip), the builds of a Dockerfile, a pasted Dockerfile, Nixpacks, a static site and
Railpack pushed to the registry, a restart, a preview, and a Docker Compose application started without the network step.
`Str::random()` is counted for `swarm.dockercompose.*` as for `dockercompose.*`.

## Preserve Repository (DP-203)

`preserve-cases.py` writes the `preserve.*` runs (`python3 preserve-cases.py cases.json`, a partial emit with the prefix
`preserve.`, then `merge.php`): existing runs with "Preserve Repository During Deployment" on. write_deployment_configurations()
copies the checkout from the helper into the application's folder (`docker cp`, on the deployment server also for a build
on a build server, as Coolify does) and writes the file storages that are no host file, no file of the repository and no
directory; write_missing_content_files() writes nothing — a Dockerfile, Nixpacks, a static site, a pasted Dockerfile, a
Docker image, a failing build (the copy in the job's finally), a preview, an SSH user that is not root and a build server.
A Docker Compose application starts from its folder on the server (the file written before `up`), its storages follow the
checkout (syncPreservedStorageTypesWithRepository(): `stat -c '%F'` in the helper, a directory storage that is a file of
the repository and a file storage that is a directory, each deleted and written again on the server), and a Compose
preview copies its pull request's files into its own `-pr-7` mounts (copyRepositoryFilesToPreviewMounts()) without saving
the rows.

## Raw Compose Deployment (DP-204)

`rawcompose-cases.py` writes the `rawcompose.*` runs (`python3 rawcompose-cases.py cases.json`, a partial emit with the
prefix `rawcompose.`, then `merge.php`): existing Docker Compose runs with "Raw Compose Deployment" on. The file is deployed
as written: `Application::oldRawParser()` adds Coolify's labels to each service and runs the `mkdir -p` of each bind mount on
the server (one process, empty when there is no bind mount), there is no deployment parse, no env file of the repository and
no build fingerprint, the build is never skipped, and the services start on the server from the application's folder
(`--project-directory`, no `--project-name`) — a built service and an image, images only, a running application, build-time
variables, a failing build, bind mounts of every kind, a bind mount Coolify refuses, a preserved repository, a preview, an
SSH user that is not root and a GitHub App.

## Custom Compose commands (DP-205)

`composecmd-cases.py` writes the `composecmd.*` runs (`python3 composecmd-cases.py cases.json`, a partial emit with the
prefix `composecmd.`, then `merge.php`): existing Docker Compose runs with `docker_compose_custom_build_command` or
`docker_compose_custom_start_command`. The build command gets `--project-directory`, `-f` and `--env-file` unless it has its
own (injectDockerComposeFlags()), `DOCKER_BUILDKIT=1`, the build arguments and a forced rebuild's `--no-cache` after `build`
(injectDockerComposeBuildArgs()), and runs in the checkout; the image pull before the stop is skipped. The start command
runs in the helper, or on the server from the application's folder with the repository preserved (one `sh -c` script for
an SSH user that is not root), or in the helper with the server's paths for a raw Compose file. Also: commands with their
own flags, a failing build and start, commands Coolify refuses (validateShellSafeCommand()), both commands, and a preview.

## Compose build secrets (DP-206)

`composesecrets-cases.py` writes the `composesecrets.*` runs (`python3 composesecrets-cases.py cases.json`, a partial emit
with the prefix `composesecrets.`, then `merge.php`): existing Docker Compose runs with "Use Docker Build Secrets" on. The
helper holds the build-time values (`-e`), each built service's `build` gets them as `secrets` and their hash as a build
argument, the file's top-level `secrets` read them from the environment (add_build_secrets_to_compose()), the Dockerfiles
get secret mounts on their RUN lines, `docker compose build` gets no build arguments, and the commands in the helper that
pull or start services first unset the values (withoutHelperBuildSecretEnvironment()) — a built service, build-time
variables, a file with its own build secrets, args and top-level secrets, images only, Docker without build secrets, no
variable of the user's, a raw Compose file (only a log line), custom build and start commands, a raw file's custom start
and a preview.
## Additional destinations (DP-207)

`multi-cases.py` writes the `multi.*` runs (`python3 multi-cases.py cases.json`, a partial emit with the prefix `multi.`,
then `merge.php`): existing runs whose application also has `additionalServers` — each a Server of the team (`srva…`,
its own SSH host, with the network its created hook made, renamed by its `destination`) and a row of
`additional_destinations`. Once the main deployment finished, `deploy_to_additional_destinations()` queues one
deployment for each additional server, which Coolify's sync queue runs at once inside it; a process that ran on an
additional server records its name (`server`), and the run records those deployments under `children` (their rows and
logs) and `base_url()` (`baseUrl`). `Str::random()` is counted for these runs, so the queued deployments' uuids are the
same every time. The runs: a Docker image on two and three servers (the third server's network has its own name), a
Dockerfile, a pasted Dockerfile and Nixpacks pulled by the additional server (also after a forced rebuild), an
additional server that cannot pull the image (also one for deployments only) and the failed notification of them all,
no Docker image name (refused before anything runs), the persistent-storage and mixed-proxy warnings, a deployment of
this server only, a Swarm server ("Additional destinations are not supported in swarm mode."), a preserved repository
(each server copies its own checkout) and a raw Compose application (its file read, and its bind mounts' directories
made, on the application's own server — `Application::loadComposeFile()` and `oldRawParser()` use
`$this->destination->server` — then built and started on the additional one). The main server's processes that a
queued deployment ran inside the main one (between its first and last process on its own server) are that
deployment's, on the application's server.
`src/deployments-multi-server.test.ts` replays the main deployment against its own server's processes, then each
queued deployment as a deployment of its own against its server's. Two things of the sync queue are not replayed: the
batch numbers of the queued deployments' log entries, and of the main one's after them, which count the worker's
calls of all of them; and a queued deployment that fails, which the sync queue throws out of `dispatch()`, so that the
main deployment logs "Deployment to <server> could not be started: …" where a real queue logs the link to it.

## Image scanning in the deployment (DP-219)

`scangate-cases.py` writes the `scangate.*` runs (`python3 scangate-cases.py cases.json`, a partial emit with the prefix
`scangate.`, then `merge.php`): existing runs with image scanning on (`is_image_scan_enabled` on the server and the
application) and an `imageScan` the emitter makes — the scan rules of the team, the application or the server
(`policies`: an ImageScanPolicy row each, over the migration's instance row), the application's stored scans (`scans`:
image_scans rows, their `deployment_queue_id` an earlier deployment's id), the start pins of a security update
(`startPins`, ImageStartPin::put()) and the user of "Deploy anyway" (`bypassedBy`: a User whose id the deployment gets
as `scan_gate_bypassed_by`). The scanner's batches (ScanImage inside DeploymentImageScan::checkGate()) are answered by
the case's responses: the database status, the inspect of the gate and of the scanner, the free disk, the SBOM, the
packages and Grype's report, by image for a Compose application. `Str::random()` is counted for these runs, so the scans'
run IDs and the lock's tokens are the same every time. The run records under `imageScan` the deployment's
`scan_gate_result`, the application's scans afterwards, the deployments' ids, the scan jobs queued (ScanResourceImagesJob
with what it was given, RefreshCandidatesJob) and the Compose image overrides left. The runs: the gate "on" for a first
deploy that passes and one blocked by a problem in CISA KEV, the running image's same problem (a warning) and a new one
(blocked), the missing baseline, "strict" with a package fix and an end-of-life OS, an application's own rule, scanning
off on the server (deploy, and "Block the deploy"), Grype failing, a stored scan reused, "Deploy anyway" (and of the
blocked digest), the gate off (the scan queued after the start), a rollback to a commit that ran, a pull that fails with
and without the image on the server, start pins with and without the gate, a Dockerfile build (its base image stored)
passed and blocked, and a Compose application passed, blocked by its second image and with a custom start command.
`src/deployments-scan-gate.test.ts` replays them with a store of image scans that holds what the emitter stored; the
`ImageScanUpdated` broadcasts are left out of the jobs.

## What the port does differently, on purpose

- A log line that names Coolify in prose reads "Freeploy" (the test applies the same rule to the
  golden before comparing). Names on the server stay Coolify's: the `coolify` network,
  `coolify-proxy`, `/data/coolify`, the `COOLIFY_*` variables, the `coolify.*` labels, the helper
  image, and the links to coolify.io.
- A failed deployment's two hidden log lines that give a PHP file and line ("Location: …", "at
  …") are not written; the test leaves them out of the golden.
- A script's standard input (the compose file, the `.env` file) travels to the executor as
  base64 inside the command batch; the goldens record Coolify's script and input, and the fake
  executor in the tests receives the same two.

- The goldens were made on SQLite, Coolify runs on Postgres, and the two order a `NULL` differently.
  A variable the job creates has no `order` (Laravel's two Nixpacks variables): Postgres reads it
  after the ordered ones, SQLite before. The engine does what Postgres does, and the cases keep away
  from the difference (`nixpacks.laravel.own` sorts its variables by name).

## A shared Docker image name (DP-230)

`sharedimage-cases.py` writes the `sharedimage.*` runs (`python3 sharedimage-cases.py cases.json`, then a partial emit with
the prefix `sharedimage.` merged with `merge.php`): `ensureRegistryImageIsNotShared()` — another application of the team
(`otherApplications`, made by the emitter in the same environment after the application) that builds and pushes the same
Docker image name refuses the deployment before anything runs (a Dockerfile and a Nixpacks application); a Docker image
application with that name, another name, a Docker image application of its own, and a Dockerfile restart (which
rebuilds, so it is refused too: the job's constructor turns its restart_only off) are the other runs.

## Not covered

Only what `ApplicationDeploymentJob` does for a `dockerimage`, `dockerfile`, `nixpacks`, `static` or `railpack` (DP-177)
application on one standalone Docker server (reached as root, or as another user with sudo: DP-155) is emitted and ported, and of a Git
source only a public repository (the public GitHub source, or any host's repository by its URL), a
private one through a GitHub App, one with a deploy key, one with HTTPS credentials (DP-175), and one through a
GitLab or Gitea App (DP-176). A build server (DP-156) is emitted for the `buildserver.*` runs, a Docker Swarm server
(DP-182) for the `swarm.*` runs, image scanning (DP-219) for the `scangate.*` runs. No golden exists, and the engine refuses or does not
reach, a build server for a Swarm server, the SSH retry of a dropped connection (but for the
clone, which Coolify retries itself), and the Git host key cache. No golden covers the image scan gate of a preview or of a
build on a build server, which the engine runs as Coolify's job does. Coolify's configuration snapshot
is not ported either: the goldens say what `should_skip_build()` does for each answer of
`pendingDeploymentConfigurationDiff()` (no snapshot, nothing changed, the build changed), and the
replay gives the engine Coolify's answer for the case; Freeploy itself stores no snapshot yet, so
its own deployments get the first answer and rebuild. The notifications, `GetContainersStatus`,
`CleanupHelperContainersJob` and the events are recorded as what the job asked for; nothing
behind them is run.
