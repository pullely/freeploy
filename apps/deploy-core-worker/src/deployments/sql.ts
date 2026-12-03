// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ApplicationDeploymentJob.php (__construct: what the job
// loads) and app/Models/EnvironmentVariable.php (the value accessor, get_real_environment_variables_internal,
// isLockedForLogs) (Apache-2.0), modified.
//
// The deployment engine's world, from Postgres: what a deployment reads (loadDeploymentContext, in one
// transaction of its org) and what it writes (sqlDeploymentStore: each write its own transaction, as each of
// Coolify's queries is). Encrypted columns are read with the org's key; nothing decrypted is stored anywhere.
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import {
  withOrg,
  appendDeploymentLog,
  appendDeploymentLogs,
  deploymentStatus,
  findDeploymentApplicationById,
  findDeploymentBuild,
  findDeploymentForJob,
  findDeploymentUuidsAmong,
  insertEnvironmentVariable,
  findEnvironmentVariablesByKey,
  mergeApplicationGitSshKnownHosts,
  reuseDeploymentCommitMessage,
  findPullRequestDeploymentCommit,
  setDeploymentCommit,
  setDeploymentCommitMessage,
  updateApplicationHealthcheck,
  findServerSshConnection,
  findSharedVariableForReference,
  listApplicationFileStorages,
  listApplicationPersistentStorages,
  listFileVolumes,
  APPLICATION_MORPH_CLASS,
  listEnvironmentVariables,
  markDeployStarted,
  markDeploymentInProgress,
  rememberServerDockerVersion,
  setDeploymentFinishedAt,
  startNextQueuedDeployments,
  updateApplicationDeploymentState,
  updateApplicationLabels,
  updateDeploymentStatus,
  findGithubAppById,
  findGithubAppPrivateKey,
  findPlatformGithubSource,
  findOauthSourceById,
  updateOauthSource,
  OAUTH_SOURCE_MORPH_CLASS,
  type OauthSourceKind,
  setApplicationRepositoryProjectId,
  GITHUB_APP_MORPH_CLASS,
  PUBLIC_GITHUB_SOURCE,
  findApplicationPreview,
  findApplicationPreviewSettings,
  updateApplicationPreview,
  listBuildServerCandidates,
  setDeploymentBuildServer,
  enqueueDeployment,
  findDeploymentServer,
  isAdditionalServerOf,
  findOtherApplicationBuildingImage,
  listAdditionalDestinations,
  listChildDeployments,
  multiServerDeploymentQueued,
  claimMultiServerDeploymentNotified,
  putMultiServerDeploymentQueued,
  DEPLOYMENT_STATUS,
  type DeployDeploymentApplicationRow,
  type DeployDeploymentBuildRow,
  type SharedVariableRefScope,
  type EnvironmentVariableResourceType,
} from "@saas/db/deploy";
import { labelApplication } from "../applications/labels-service.js";
import { withoutEdgeLineBreaks } from "../environment-variables/env-format.js";
import { resolveRealValue, SHARED_VARIABLE_TYPES, sharedVariableReferences, type ResolvedSharedVariable, type SharedVariableType } from "../environment-variables/references.js";
import type { ExecutorConn } from "../executor.js";
import { HTTP_BASIC_AUTH_PASSWORD_COLUMN } from "../handlers/application-labels.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { generateLabelsApplication } from "../labels/labels.js";
import { ENVIRONMENT_VARIABLE_VERSION } from "../environment-variables/service.js";
import { newPublicId } from "../helpers/names.js";
import { LEGACY_CONFIGURATION_DIFF, onDeploymentServer, type DeploymentContext, type DeploymentStore, type MultiServerNotification, type OauthGitApp } from "./engine.js";
import { networkOf, refreshOauthToken, type OauthCredentials } from "../sources/oauth-git.js";
import type { SourceHttp } from "../sources/github.js";
import type { RuntimeVariable } from "./runtime-env.js";
import type { ContentFile } from "../databases/content-files.js";
import { loadApplicationComposeRows, writeApplicationComposeRows } from "../applications/compose-rows.js";
import type { DeploymentLogSink } from "./log-buffer.js";

/**
 * The application's production variables as a deployment reads them: decrypted, with their shared variable
 * references filled in — locked ones too, as only a deployment may — in the order of the Environment
 * Variables page (by key when the application sorts them). DP-172: another resource's (`type`) too, for the
 * redaction of its runtime logs.
 */
export async function loadDeploymentVariables(
  tx: SqlExecutor,
  orgId: string,
  secret: string | undefined,
  application: Pick<DeployDeploymentApplicationRow, "id" | "project_id" | "environment_id" | "server_id" | "is_env_sorting_enabled">,
  isPreview = false,
  type: EnvironmentVariableResourceType = "application",
): Promise<RuntimeVariable[]> {
  const cipher = columnCipher(tx, orgId, secret, "environment_variables.value");
  const sharedCipher = columnCipher(tx, orgId, secret, "shared_environment_variables.value");
  const scopes: Record<SharedVariableType, SharedVariableRefScope | null> = {
    team: { type: "team" },
    project: { type: "project", id: application.project_id },
    environment: { type: "environment", id: application.environment_id },
    server: application.server_id === null ? null : { type: "server", id: application.server_id },
  };
  const found = new Map<string, ResolvedSharedVariable | null>();
  const shared = async (type: string, key: string): Promise<ResolvedSharedVariable | null> => {
    const name = `${type}.${key}`;
    if (!found.has(name)) {
      const scope = (SHARED_VARIABLE_TYPES as readonly string[]).includes(type) ? scopes[type as SharedVariableType] : null;
      const row = scope ? await findSharedVariableForReference(tx, scope, key) : null;
      found.set(name, row ? { value: await sharedCipher.decrypt(row.value), isShownOnce: row.is_shown_once } : null);
    }
    return found.get(name) ?? null;
  };
  const rows = await listEnvironmentVariables(tx, type, application.id, isPreview, application.is_env_sorting_enabled ? "key" : "order");
  const variables: RuntimeVariable[] = [];
  for (const row of rows) {
    // The value accessor: null for a stored null or '', else the decrypted value without its edge line breaks.
    const value = row.value ? withoutEdgeLineBreaks(await cipher.decrypt(row.value)) : null;
    let referencesLocked = false;
    for (const reference of sharedVariableReferences(value)) {
      if ((await shared(reference.type, reference.key))?.isShownOnce) referencesLocked = true;
    }
    variables.push({
      id: Number(row.id),
      key: row.key,
      value,
      realValue: resolveRealValue(value, { find: (type, key) => found.get(`${type}.${key}`) ?? null }),
      is_literal: row.is_literal,
      is_multiline: row.is_multiline,
      is_runtime: row.is_runtime,
      is_buildtime: row.is_buildtime,
      is_shown_once: row.is_shown_once,
      referencesLockedSharedVariable: referencesLocked,
    });
  }
  return variables;
}

const FILE_CONTENT_COLUMN = "local_file_volumes.content";

/** DP-154: $application->fileStorages()->get() with their content decrypted, oldest first (write_missing_content_files). */
async function loadApplicationContentFiles(tx: SqlExecutor, orgId: string, secret: string | undefined, applicationId: string | number): Promise<ContentFile[]> {
  const cipher = columnCipher(tx, orgId, secret, FILE_CONTENT_COLUMN);
  const files: ContentFile[] = [];
  for (const row of await listFileVolumes(tx, { type: APPLICATION_MORPH_CLASS, id: applicationId })) {
    files.push({
      fs_path: row.fs_path,
      mount_path: row.mount_path,
      content: row.content === null ? null : await cipher.decrypt(row.content),
      is_directory: row.is_directory,
      is_host_file: row.is_host_file,
      is_based_on_git: row.is_based_on_git,
      chown: row.chown,
      chmod: row.chmod,
    });
  }
  return files;
}

/** Everything the deployment of one queued row reads. Null when the row or its application is gone. */
export async function loadDeploymentContext(tx: SqlExecutor, orgId: string, secret: string | undefined, deploymentUuid: string): Promise<DeploymentContext | null> {
  const deployment = await findDeploymentForJob(tx, deploymentUuid);
  if (!deployment) return null;
  const own = await findDeploymentApplicationById(tx, deployment.application_id);
  const ownBuild = own ? await findDeploymentBuild(tx, own.id) : null;
  if (!own || !ownBuild) return null;
  // The labels are the application's own server's ("Proxy labels are generated for the primary server").
  const password = own.http_basic_auth_password ? await columnCipher(tx, orgId, secret, HTTP_BASIC_AUTH_PASSWORD_COLUMN).decrypt(own.http_basic_auth_password) : null;
  // DP-207: $this->server and $this->destination are the deployment's (an additional server's, for one queued there).
  let application = own;
  let build = ownBuild;
  let primary: DeploymentContext["primary"] = null;
  const elsewhere = deployment.server_id !== null && (String(deployment.server_id) !== String(own.server_id) || String(deployment.destination_id) !== String(own.destination_id));
  if (elsewhere) {
    const server = await findDeploymentServer(tx, deployment.server_id!, deployment.destination_id);
    if (server) ({ application, build, primary } = onDeploymentServer(own, ownBuild, server));
  }
  const additional = await listAdditionalDestinations(tx, own.id);
  return {
    orgId,
    deployment,
    application,
    primary,
    additionalDestinations: additional.map((d) => ({ destinationId: d.id, serverId: d.server_id, serverName: d.server_name, serverProxy: d.server_proxy })),
    isThisAdditionalServer: application.server_id !== null && (await isAdditionalServerOf(tx, own.id, application.server_id)),
    // DP-230: ensureRegistryImageIsNotShared()'s query, only where it can matter.
    otherApplicationBuildingSameImage:
      (own.docker_registry_image_name ?? "").trim() !== "" && own.build_pack !== "dockerimage" && own.build_pack !== "dockercompose"
        ? await findOtherApplicationBuildingImage(tx, own.id, own.docker_registry_image_name!)
        : null,
    variables: await loadDeploymentVariables(tx, orgId, secret, application),
    persistentStorages: await listApplicationPersistentStorages(tx, application.id),
    fileStorages: await listApplicationFileStorages(tx, application.id),
    contentFiles: await loadApplicationContentFiles(tx, orgId, secret, application.id),
    generateLabels: (preview) => generateLabelsApplication(labelApplication(own, password), preview ?? null),
    build,
    // No deployment stores a configuration snapshot yet: Coolify's answer after such a deployment.
    configurationDiff: LEGACY_CONFIGURATION_DIFF,
    ...(await loadPrivateGitSource(tx, orgId, secret, build)),
    ...(Number(deployment.pull_request_id) ? await loadDeploymentPreview(tx, orgId, secret, application, Number(deployment.pull_request_id)) : {}),
  };
}

/** DP-143: a preview deployment's preview, the application's preview settings, and its preview variables. */
async function loadDeploymentPreview(tx: SqlExecutor, orgId: string, secret: string | undefined, application: DeployDeploymentApplicationRow, pullRequestId: number): Promise<Pick<DeploymentContext, "preview" | "previewVariables">> {
  const row = await findApplicationPreview(tx, application.id, pullRequestId);
  const settings = await findApplicationPreviewSettings(tx, application.id);
  const overrides = row?.domain_port_overrides;
  return {
    preview: row
      ? {
          id: row.id,
          pull_request_id: row.pull_request_id,
          fqdn: row.fqdn,
          domain_port_overrides: overrides !== null && typeof overrides === "object" && !Array.isArray(overrides) ? (overrides as Record<string, number>) : null,
          docker_registry_image_tag: row.docker_registry_image_tag ?? null,
          keeps_production_values: Boolean(row.keeps_production_values),
          url_template: settings?.preview_url_template ?? null,
          public_enabled: settings?.is_pr_deployments_public_enabled ?? false,
          pull_request_issue_comment_id: row.pull_request_issue_comment_id,
          docker_compose_domains: row.docker_compose_domains,
          is_same_repository: Boolean(row.is_same_repository),
        }
      : null,
    previewVariables: await loadDeploymentVariables(tx, orgId, secret, application, true),
  };
}

/**
 * DP-72: what a private repository is cloned with — the application's GitHub App (its row and its private key,
 * decrypted; the installation token is asked of GitHub at deploy time), and its deploy key (decrypted). DP-175: and
 * the HTTPS credential of a custom Git host's repository (its password decrypted).
 */
export async function loadPrivateGitSource(tx: SqlExecutor, orgId: string, secret: string | undefined, build: DeployDeploymentBuildRow): Promise<Pick<DeploymentContext, "githubApp" | "deployKey" | "repositoryProjectId" | "gitHttpsCredential" | "oauthApp">> {
  const keyCipher = columnCipher(tx, orgId, secret, "private_keys.private_key");
  let githubApp: DeploymentContext["githubApp"] = null;
  if (build.source_type === GITHUB_APP_MORPH_CLASS && build.source_id !== null && String(build.source_id) !== String(PUBLIC_GITHUB_SOURCE.id)) {
    const row = await findGithubAppById(tx, build.source_id);
    if (row && !row.is_public) {
      // DP-246: a Freeploy GitHub App source carries its connection, not a key; the token is minted in the step that clones.
      const platform = await findPlatformGithubSource(tx, row.id);
      const key = platform ? null : await findGithubAppPrivateKey(tx, row.private_key_id);
      githubApp = {
        source: { kind: "github", id: String(row.id), name: row.name, htmlUrl: row.html_url, isPublic: false, account: row.installation_account ?? row.organization, customUser: row.custom_user, customPort: Number(row.custom_port) },
        credentials: {
          name: row.name,
          organization: row.organization,
          api_url: row.api_url,
          html_url: row.html_url,
          app_id: row.app_id,
          installation_id: row.installation_id,
          is_public: false,
          privateKey: key ? await keyCipher.decrypt(key.private_key) : null,
          ...(platform ? { platform: { orgId: platform.org_id, connectionId: platform.integration_connection_id } } : {}),
        },
        canSyncDeployments: row.deployments === "write",
      };
    }
  }
  // DP-176: a GitLab or Gitea App — its credentials (the OAuth tokens and the client secret decrypted) and its own key.
  let oauthApp: DeploymentContext["oauthApp"] = null;
  const oauthKind = (Object.keys(OAUTH_SOURCE_MORPH_CLASS) as OauthSourceKind[]).find((kind) => OAUTH_SOURCE_MORPH_CLASS[kind] === build.source_type);
  if (oauthKind !== undefined && build.source_id !== null) {
    const row = await findOauthSourceById(tx, oauthKind, build.source_id);
    if (row) {
      const decrypt = (column: string, stored: string | null): Promise<string | null> => (stored === null || stored === "" ? Promise.resolve(null) : columnCipher(tx, orgId, secret, `${oauthKind}_apps.${column}`).decrypt(stored));
      const key = row.private_key_id === null ? null : await findGithubAppPrivateKey(tx, row.private_key_id);
      oauthApp = {
        kind: oauthKind,
        source: { kind: oauthKind, id: String(row.id), name: row.name, htmlUrl: row.html_url, isPublic: Boolean(row.is_public), account: null, customUser: row.custom_user ?? "git", customPort: Number(row.custom_port ?? 22) },
        credentials: {
          html_url: row.html_url,
          api_url: row.api_url,
          client_id: row.client_id,
          client_secret: await decrypt("client_secret", row.client_secret),
          access_token: await decrypt("access_token", row.access_token),
          refresh_token: await decrypt("refresh_token", row.refresh_token),
          expires_at: row.expires_at === null ? null : Number(row.expires_at),
          redirect_uri: row.redirect_uri,
        },
        privateKey: key ? await keyCipher.decrypt(key.private_key) : null,
      };
    }
  }
  const deployKeyRow = build.private_key_id === null ? null : await findGithubAppPrivateKey(tx, build.private_key_id);
  const projectId = await tx.execute<{ repository_project_id: number | null; git_https_username: string | null; git_https_password: string | null }>(
    "SELECT repository_project_id, git_https_username, git_https_password FROM deploy.applications WHERE id = $1",
    [build.application_id],
  );
  const row = projectId.rows[0];
  // DP-175: the HTTPS credential of a custom Git host's repository, decrypted when a password is stored (filled()).
  const password = row?.git_https_password ? await columnCipher(tx, orgId, secret, "applications.git_https_password").decrypt(row.git_https_password) : null;
  return {
    githubApp,
    deployKey: deployKeyRow ? await keyCipher.decrypt(deployKeyRow.private_key) : null,
    repositoryProjectId: row?.repository_project_id ?? null,
    gitHttpsCredential: password !== null && password.trim() !== "" ? { username: row?.git_https_username ?? null, password } : null,
    oauthApp,
  };
}

/**
 * DP-176: generateGitlabCloneToken() / generateGiteaCloneToken() — refreshGitlabToken() / refreshGiteaToken() under
 * the source's lock (Coolify's cache lock: here the row's, so two deployments do not both spend the refresh token):
 * the row read again, its token kept when it is good for more than a minute, else refreshed and the new tokens
 * stored encrypted. Answers the access token; throws the refresh's RuntimeException message.
 */
export async function oauthCloneToken(db: TransactionalSqlExecutor, orgId: string, secret: string | undefined, http: SourceHttp, app: OauthGitApp): Promise<string> {
  return withOrg(db, orgId, async (tx) => {
    const cipher = (column: string) => columnCipher(tx, orgId, secret, `${app.kind}_apps.${column}`);
    await tx.execute(`SELECT id FROM deploy.${app.kind}_apps WHERE id = $1 FOR UPDATE`, [app.source.id]);
    const row = await findOauthSourceById(tx, app.kind, app.source.id);
    const decrypt = async (stored: string | null | undefined, column: string): Promise<string | null> => (stored === null || stored === undefined || stored === "" ? null : cipher(column).decrypt(stored));
    const credentials: OauthCredentials = row
      ? {
          ...app.credentials,
          access_token: await decrypt(row.access_token, "access_token"),
          refresh_token: await decrypt(row.refresh_token, "refresh_token"),
          expires_at: row.expires_at === null ? null : Number(row.expires_at),
        }
      : app.credentials;
    const tokens = await refreshOauthToken(networkOf(http), app.kind, credentials);
    if (!tokens) return credentials.access_token ?? "";
    await updateOauthSource(tx, app.kind, app.source.id, {
      access_token: await cipher("access_token").encrypt(tokens.access_token),
      refresh_token: await cipher("refresh_token").encrypt(tokens.refresh_token),
      expires_at: tokens.expires_at,
    });
    return tokens.access_token;
  });
}

/** The deployment's writes, each in a transaction of its own in the org. */
export function sqlDeploymentStore(db: TransactionalSqlExecutor, orgId: string, secret?: string): DeploymentStore & DeploymentLogSink {
  const run = <T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> => withOrg(db, orgId, fn);
  return {
    status: (id) => run((tx) => deploymentStatus(tx, id)),
    appendLog: async (id, entry, hint) => {
      await run((tx) => appendDeploymentLog(tx, id, entry, hint));
    },
    // DP-137: a batch of entries in one transaction (log-buffer.ts); with the cancellation check's read of the status.
    appendLogs: async (id, entries) => {
      await run((tx) => appendDeploymentLogs(tx, id, entries));
    },
    appendLogsAndReadStatus: (id, entries) =>
      run(async (tx) => {
        await appendDeploymentLogs(tx, id, entries);
        return deploymentStatus(tx, id);
      }),
    markInProgress: (id, worker) => run((tx) => markDeploymentInProgress(tx, id, worker)),
    markDeployStarted: (id) => run((tx) => markDeployStarted(tx, id)),
    setStatus: async (id, status) => {
      await run((tx) => updateDeploymentStatus(tx, id, status));
    },
    setFinishedAt: (id) => run((tx) => setDeploymentFinishedAt(tx, id)),
    updateApplication: async (applicationId, changes) => {
      const { custom_labels: customLabels, ...state } = changes;
      await run(async (tx) => {
        if (customLabels !== undefined) await updateApplicationLabels(tx, applicationId, { custom_labels: customLabels });
        await updateApplicationDeploymentState(tx, applicationId, state);
      });
    },
    rememberDockerVersion: (serverId, version) => run((tx) => rememberServerDockerVersion(tx, serverId, version)),
    // DP-156: Application::buildServerCandidates($server) and the job's pick, saved for the cancel.
    buildServerCandidates: async (applicationId, serverId) => (serverId === null ? [] : run((tx) => listBuildServerCandidates(tx, applicationId, serverId))),
    setBuildServer: (id, serverId) => run((tx) => setDeploymentBuildServer(tx, id, serverId)),
    startNextQueued: async (applicationId, serverId) => (await run((tx) => startNextQueuedDeployments(tx, applicationId, serverId))).map((d) => d.deployment_uuid),
    setCommit: (id, commit) => run((tx) => setDeploymentCommit(tx, id, commit)),
    setCommitMessage: (applicationId, commit, message) => run((tx) => setDeploymentCommitMessage(tx, applicationId, commit, message)),
    pullRequestCommit: (applicationId, pullRequestId, exceptId) => run((tx) => findPullRequestDeploymentCommit(tx, applicationId, pullRequestId, exceptId)),
    reuseCommitMessage: async (id, applicationId, commit) => {
      await run((tx) => reuseDeploymentCommitMessage(tx, id, applicationId, commit));
    },
    updateHealthcheck: async (applicationId, changes) => {
      await run((tx) => updateApplicationHealthcheck(tx, applicationId, changes));
    },
    mergeGitSshKnownHosts: (applicationId, merge) => run((tx) => mergeApplicationGitSshKnownHosts(tx, applicationId, merge)),
    deploymentUuidsAmong: (names) => run((tx) => findDeploymentUuidsAmong(tx, names)),
    // "new EnvironmentVariable; ->save()": the model's defaults — at build time and at runtime, without an order
    // (so after the ordered ones) — and, as its created hook does, the preview copy when the key has none.
    createVariable: async (applicationId, key, value, previewOnly) => {
      await run(async (tx) => {
        const encrypted = await columnCipher(tx, orgId, secret, "environment_variables.value").encrypt(value);
        // DP-143: a preview deployment creates a preview variable, which gets no copy.
        for (const isPreview of previewOnly ? [true] : [false, true]) {
          if (isPreview && !previewOnly && (await findEnvironmentVariablesByKey(tx, "application", applicationId, true, key)).length > 0) continue;
          await insertEnvironmentVariable(tx, "application", applicationId, {
            orgId,
            uuid: newPublicId(),
            key,
            value: encrypted,
            comment: null,
            order: null,
            isPreview,
            isMultiline: false,
            isLiteral: false,
            isRuntime: true,
            isBuildtime: true,
            isRequired: false,
            isShownOnce: false,
            isShared: false,
            version: ENVIRONMENT_VARIABLE_VERSION,
          });
        }
      });
    },
    updatePreview: async (previewId, changes) => {
      await run((tx) => updateApplicationPreview(tx, previewId, changes));
    },
    setRepositoryProjectId: async (applicationId, repositoryProjectId) => {
      await run((tx) => setApplicationRepositoryProjectId(tx, applicationId, repositoryProjectId));
    },
    // DP-136: the parser's rows, loaded, changed and written in one transaction (also when the parse throws).
    composeRows: async (applicationId, fn) => {
      const outcome = await run(async (tx) => {
        const ciphers = { variables: columnCipher(tx, orgId, secret, "environment_variables.value"), content: columnCipher(tx, orgId, secret, "local_file_volumes.content") };
        const loaded = await loadApplicationComposeRows(tx, applicationId, ciphers);
        if (!loaded) return null;
        let result: { ok: true; value: ReturnType<typeof fn> } | { ok: false; error: unknown };
        try {
          result = { ok: true, value: fn(loaded.store) };
        } catch (error) {
          result = { ok: false, error };
        }
        await writeApplicationComposeRows(tx, orgId, loaded, ciphers);
        return result;
      });
      if (outcome === null) return null;
      if (!outcome.ok) throw outcome.error;
      return { value: outcome.value };
    },
    deploymentVariables: (application, isPreview) => run((tx) => loadDeploymentVariables(tx, orgId, secret, application, Boolean(isPreview))),
    // DP-207: queue_application_deployment(no_questions_asked: true) of a deployment to an additional server.
    queueAdditionalDeployment: async (input) => {
      const result = await run((tx) =>
        enqueueDeployment(tx, {
          orgId,
          applicationId: input.applicationId,
          applicationName: input.applicationName,
          serverId: input.serverId,
          serverName: input.serverName,
          destinationId: input.destinationId,
          deploymentUuid: input.deploymentUuid,
          deploymentUrl: input.deploymentUrl,
          commit: input.commit,
          isWebhook: input.isWebhook,
          isApi: input.isApi,
          isMcp: input.isMcp,
          rollback: input.rollback,
          dockerRegistryImageTag: input.dockerRegistryImageTag,
          noQuestionsAsked: true,
          parentDeploymentUuid: input.parentDeploymentUuid,
        }),
      );
      if (result.status === "queued") return { status: "queued", started: result.started };
      if (result.status === "queue_full") return { status: "queue_full", message: "Deployment queue is full. Please wait for existing deployments to complete." };
      return { status: "skipped", message: "Deployment already queued for this commit." };
    },
    putMultiServerDeploymentQueued: (parentDeploymentUuid) => run((tx) => putMultiServerDeploymentQueued(tx, parentDeploymentUuid)),
    multiServerNotification: (parentDeploymentUuid) => run((tx) => multiServerNotification(tx, parentDeploymentUuid)),
  };
}

const ENDED: readonly string[] = [DEPLOYMENT_STATUS.finished, DEPLOYMENT_STATUS.failed, DEPLOYMENT_STATUS.cancelledByUser];

/**
 * DP-207: sendMultiServerDeploymentNotification()'s reads — nothing until the main deployment queued the others (its
 * cache entry) and every one of them ended, then only for the first one to claim it: DeploymentFailed with the first
 * deployment that did not finish, else DeploymentSuccess with the main one, and the main deployment's commit.
 */
export async function multiServerNotification(tx: SqlExecutor, parentDeploymentUuid: string): Promise<MultiServerNotification | null> {
  if (!(await multiServerDeploymentQueued(tx, parentDeploymentUuid))) return null;
  const deployments = await listChildDeployments(tx, parentDeploymentUuid);
  if (deployments.some((d) => !ENDED.includes(d.status))) return null;
  if (!(await claimMultiServerDeploymentNotified(tx, parentDeploymentUuid))) return null;
  const unsuccessful = deployments.find((d) => d.status !== DEPLOYMENT_STATUS.finished);
  // Additional servers pull the image and do not clone, so only the main deployment has the commit message.
  const parent = await findDeploymentForJob(tx, parentDeploymentUuid);
  return {
    notification: unsuccessful ? "DeploymentFailed" : "DeploymentSuccess",
    deploymentUuid: unsuccessful ? unsuccessful.deployment_uuid : parentDeploymentUuid,
    parent: parent ? { commit: parent.commit ?? null, commit_message: parent.commit_message ?? null } : null,
  };
}

/** How the SSH executor reaches a deployment's server: its address, user, decrypted key and pinned host key. */
export async function loadServerConnection(tx: SqlExecutor, orgId: string, secret: string | undefined, serverId: string | number): Promise<{ serverUuid: string; conn: ExecutorConn } | null> {
  const server = await findServerSshConnection(tx, serverId);
  if (!server || !server.private_key) return null;
  const privateKey = await columnCipher(tx, orgId, secret, "private_keys.private_key").decrypt(server.private_key);
  return { serverUuid: server.uuid, conn: { host: server.ip, port: server.port, user: server.user, privateKey, hostKey: server.ssh_host_key ?? "" } };
}
