# GitLab, Gitea and Bitbucket goldens (DP-153)

What Coolify's own PHP does with a GitLab, Gitea or Bitbucket webhook, and how it clones a repository on those hosts,
so that `apps/deploy-core-worker/src/sources/git-host-webhooks.ts` and the Git import commands of
`apps/deploy-core-worker/src/deployments/build.ts` can be held to it.

- `cases.py` writes `cases.json` (`python3 cases.py > cases.json`): the deliveries, each signed here as the host signs
  it (GitLab's `X-Gitlab-Token`, Gitea's `X-Hub-Signature-256` / `X-Gitea-Signature` / `X-Forgejo-Signature`,
  Bitbucket's `X-Hub-Signature: sha256=…`), with the team, servers, applications, previews and GitLab or Gitea App they
  are for; and the Git import cases (a repository by its URL or with a deploy key, a branch, a commit, a pull request
  and its git type, the shallow clone, submodule and LFS settings). The secrets and keys are throwaway test values.
- `emit.php` runs every case through Coolify's real code — the deliveries through Laravel's HTTP kernel to
  `Gitlab::normal()`/`manual()`, `Gitea::normal()`/`manual()` and `Bitbucket::manual()`, the import cases through
  `Application::generateGitImportCommands()` — and prints `goldens.json`. Nothing in it is a port. Booted as the
  sources emitter boots (`../sources/README.md`): SQLite in memory, time standing still, every queued job
  `Queue::fake()`'s and every SSH process `Process::fake()`'s.
- `goldens.json` — its output. Never edited by hand.

`src/git-host-webhooks.test.ts` replays every delivery twice: with the SSH executor and the deployment Workflow (the
answers, the deployments queued — commit, pull request, git type —, the previews and the cleanups must be Coolify's),
and without them (a queued deployment is Freeploy's "not available yet"). Every import case's commands must be
Coolify's byte for byte. The whole deployment of a GitLab, Gitea or Bitbucket pull request is in the deployment
goldens (`../deployments`, `preview.{gitlab,gitea,bitbucket}.*`).

## Regenerating

With the Coolify copy of `../deployments/README.md`:

```sh
python3 cases.py > cases.json
php emit.php /path/to/coolify cases.json > goldens.json
```

## Not covered

The failed-authentication throttle of manual webhooks (`ThrottlesManualWebhookFailures`, not ported), the audit log,
and a GitLab or Gitea App's own clone (its OAuth token or its key): the engine refuses an application with such a
source, as before.
