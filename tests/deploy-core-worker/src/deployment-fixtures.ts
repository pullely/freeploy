// A golden run (fixtures/deployments/cases.json) as the deployment engine's world: the rows Coolify's PHP
// was given, as the plain row data the engine reads; an executor that plays the processes Coolify started,
// one by one, and refuses any other; and a store that keeps what the engine writes. For the
// deployments*.test.ts files.
import type { ApplicationHealthcheckChanges, DeployDeploymentApplicationRow, DeployDeploymentBuildRow, DeployDeploymentRow, NewDeploymentLogEntry } from "@saas/db/deploy";
import { normalizeDomainPortOverrides } from "@deploy-core-worker/applications/domains";
import { labelApplication } from "@deploy-core-worker/applications/labels-service";
import { resolveRealValue, sharedVariableReferences } from "@deploy-core-worker/environment-variables/references";
import { withoutEdgeLineBreaks } from "@deploy-core-worker/environment-variables/env-format";
import { generateLabelsApplication } from "@deploy-core-worker/labels/labels";
import { DEFAULT_ENGINE_CONFIG, type BuildServerCandidate, type DeploymentContext, type DeploymentPreview, type DeploymentEffect, type DeploymentExecutor, type DeploymentStore, type EngineDeps, type OauthGitApp, type RemoteProcess } from "@deploy-core-worker/deployments/engine";
import type { RuntimeVariable } from "@deploy-core-worker/deployments/runtime-env";
import { InstallationTokens, type SourceHttp } from "@deploy-core-worker/sources/github";
import { networkOf, refreshOauthToken } from "@deploy-core-worker/sources/oauth-git";
import { formatPrivateKey } from "@deploy-core-worker/keys/ssh-keys";
import { generateEnvValue } from "@deploy-core-worker/services/magic-values";
import { DEFAULT_APPLICATION_COMPOSE_SETTINGS, MemoryApplicationComposeStore, type ApplicationEnvironmentVariableRow } from "@deploy-core-worker/applications/compose-parser";
import { GOLDEN_NOW, goldenRun, type GoldenLog, type GoldenProcess, type GoldenRun, type Json, type RunCase } from "./deployment-goldens";

/** The APP_KEY the goldens were made with — the one of Coolify's own .env.testing, which the `testing` environment reads: the key of the build secrets hash. */
export const GOLDEN_APP_KEY = "base64:8VEfVNVkXQ9mH2L33WBWNMF4eQ0BWD5CTzB8mIxcl+k=";

/** What Coolify's rows held when the job started (goldens.json's `build`); undefined for a case without a golden run. */
const before = (run: RunCase): GoldenRun["build"] | undefined => (goldenRun(run.id) as GoldenRun | undefined)?.build;

export const ORG = "00000000-0000-4000-8000-00000000000a";

const text = (value: unknown, fallback: string | null = null): string | null => (typeof value === "string" ? value : value === null || value === undefined ? fallback : String(value));
const bool = (value: unknown, fallback: boolean): boolean => (typeof value === "boolean" ? value : value === undefined || value === null ? fallback : Boolean(value));
const int = (value: unknown, fallback: number): number => (typeof value === "number" ? value : fallback);
/** DP-182: a run on a Docker Swarm manager or worker. */
const swarmRun = (run: RunCase): boolean => run.serverSettings.is_swarm_manager === true || run.serverSettings.is_swarm_worker === true;

/**
 * The application row of a case: what the case gives, and for everything else the column's default in
 * Coolify's schema (which deploy.applications, deploy.application_settings and deploy.server_settings share).
 */
export function applicationRow(run: RunCase): DeployDeploymentApplicationRow {
  // What the user changed since the last deployment is what the job reads.
  const a = { ...run.application, ...run.changedSince?.application };
  const s = { ...run.settings, ...run.changedSince?.settings };
  const stored = before(run)?.row;
  const ss = run.serverSettings;
  // The saving hook of Coolify's model: the domains without their ports, and the ports apart.
  const domains = normalizeDomainPortOverrides(text(a.fqdn), null);
  return {
    id: 1,
    uuid: text(a.uuid)!,
    name: text(a.name)!,
    build_pack: text(a.build_pack, "nixpacks")!,
    status: "exited",
    fqdn: domains.fqdn,
    git_branch: text(a.git_branch, "main")!,
    has_dockerfile: typeof a.dockerfile === "string" && a.dockerfile !== "",
    dockerfile_target_build: text(a.dockerfile_target_build),
    docker_registry_image_name: text(a.docker_registry_image_name),
    docker_registry_image_tag: text(a.docker_registry_image_tag),
    ports_exposes: text(a.ports_exposes),
    ports_mappings: text(a.ports_mappings),
    custom_network_aliases: text(a.custom_network_aliases),
    custom_labels: text(a.custom_labels),
    custom_docker_run_options: text(a.custom_docker_run_options),
    pre_deployment_command: text(a.pre_deployment_command),
    pre_deployment_command_container: text(a.pre_deployment_command_container),
    post_deployment_command: text(a.post_deployment_command),
    post_deployment_command_container: text(a.post_deployment_command_container),
    health_check_enabled: bool(a.health_check_enabled, true),
    health_check_type: text(a.health_check_type, "http"),
    health_check_command: text(a.health_check_command),
    health_check_method: text(a.health_check_method, "GET")!,
    health_check_scheme: text(a.health_check_scheme, "http")!,
    health_check_host: text(a.health_check_host, "localhost")!,
    health_check_port: text(a.health_check_port),
    health_check_path: text(a.health_check_path, "/"),
    health_check_return_code: int(a.health_check_return_code, 200),
    health_check_response_text: text(a.health_check_response_text),
    health_check_interval: int(a.health_check_interval, 5),
    health_check_timeout: int(a.health_check_timeout, 5),
    health_check_retries: int(a.health_check_retries, 10),
    health_check_start_period: int(a.health_check_start_period, 5),
    custom_healthcheck_found: a.custom_healthcheck_found === true,
    limits_cpus: text(a.limits_cpus, "0")!,
    limits_cpuset: text(a.limits_cpuset),
    limits_cpu_shares: int(a.limits_cpu_shares, 1024),
    limits_memory: text(a.limits_memory, "0")!,
    limits_memory_swap: text(a.limits_memory_swap, "0")!,
    limits_memory_swappiness: int(a.limits_memory_swappiness, 60),
    limits_memory_reservation: text(a.limits_memory_reservation, "0")!,
    // The creating hook of Coolify's model: its current parser version.
    compose_parsing_version: "5",
    git_ssh_known_hosts: text(stored?.git_ssh_known_hosts ?? a.git_ssh_known_hosts),
    redirect: "both",
    is_http_basic_auth_enabled: false,
    http_basic_auth_username: null,
    http_basic_auth_password: null,
    http_basic_auth_hash_algorithm: "bcrypt",
    http_basic_auth_bcrypt_cost: 10,
    http_basic_auth_argon2id_memory_cost: 65536,
    http_basic_auth_argon2id_time_cost: 4,
    noindex_domains: null,
    domain_port_overrides: domains.overrides,
    is_static: bool(s.is_static, false),
    is_force_https_enabled: true,
    is_gzip_enabled: true,
    is_stripprefix_enabled: true,
    is_permanent_redirect_enabled: false,
    is_container_label_readonly_enabled: bool(s.is_container_label_readonly_enabled, true),
    is_container_label_escape_enabled: bool(s.is_container_label_escape_enabled, true),
    application_traefik_certificate_resolver: null,
    is_consistent_container_name_enabled: bool(s.is_consistent_container_name_enabled, false),
    custom_internal_name: text(s.custom_internal_name),
    custom_container_name_prefix: text(s.custom_container_name_prefix),
    stop_grace_period: typeof s.stop_grace_period === "number" ? s.stop_grace_period : null,
    rolling_update_drain_seconds: int(s.rolling_update_drain_seconds, 5),
    is_log_drain_enabled: bool(s.is_log_drain_enabled, false),
    is_gpu_enabled: bool(s.is_gpu_enabled, false),
    gpu_driver: text(s.gpu_driver, "nvidia"),
    gpu_count: text(s.gpu_count),
    gpu_device_ids: text(s.gpu_device_ids),
    gpu_options: text(s.gpu_options),
    is_env_sorting_enabled: bool(s.is_env_sorting_enabled, false),
    include_coolify_default_variables: bool(s.include_coolify_default_variables, true),
    redact_all_env_values_in_logs: bool(s.redact_all_env_values_in_logs, true),
    use_build_secrets: bool(s.use_build_secrets, false),
    include_network_hosts_in_build: bool(s.include_network_hosts_in_build, true),
    is_debug_enabled: false,
    environment_id: 1,
    environment_uuid: "env0000000000000000000001",
    environment_name: text(run.environment.name)!,
    project_id: 1,
    project_uuid: "prj0000000000000000000001",
    project_name: text(run.project.name)!,
    destination_id: 1,
    // DP-182: a Swarm server's destination is a SwarmDocker.
    destination_type: swarmRun(run) ? "App\\Models\\SwarmDocker" : "App\\Models\\StandaloneDocker",
    destination_network: text(run.destination.network)!,
    server_id: 1,
    server_uuid: "srv0000000000000000000001",
    server_name: text(run.server.name)!,
    server_ip: text(run.server.ip)!,
    server_user: text(run.server.user, "root"),
    server_port: int(run.server.port, 22),
    server_proxy: run.server.proxy ?? null,
    server_is_swarm_manager: bool(ss.is_swarm_manager, false),
    server_is_swarm_worker: bool(ss.is_swarm_worker, false),
    // DP-182: the stack file's columns, with their defaults in Coolify's schema.
    swarm_replicas: int(a.swarm_replicas, 1),
    swarm_placement_constraints: text(a.swarm_placement_constraints),
    is_swarm_only_worker_nodes: bool(s.is_swarm_only_worker_nodes, true),
    server_is_reachable: bool(ss.is_reachable, false),
    server_is_usable: bool(ss.is_usable, false),
    server_force_disabled: false,
    server_docker_version: text(ss.docker_version),
    server_timezone: "UTC",
    server_generate_exact_labels: false,
    server_wildcard_domain: null,
    server_traefik_certificate_resolver: "letsencrypt",
    server_is_traffic_analytics_enabled: false,
    is_logdrain_newrelic_enabled: bool(ss.is_logdrain_newrelic_enabled, false),
    is_logdrain_axiom_enabled: bool(ss.is_logdrain_axiom_enabled, false),
    is_logdrain_custom_enabled: bool(ss.is_logdrain_custom_enabled, false),
    is_logdrain_cloudwatch_enabled: bool(ss.is_logdrain_cloudwatch_enabled, false),
    logdrain_cloudwatch_region: text(ss.logdrain_cloudwatch_region),
    logdrain_cloudwatch_group: text(ss.logdrain_cloudwatch_group),
    logdrain_cloudwatch_stream_prefix: text(ss.logdrain_cloudwatch_stream_prefix),
  };
}

/** The shared variables a case's variables can reference: its own, and the two Coolify's Server model creates. */
function sharedFinder(run: RunCase): (type: string, key: string) => { value: string; isShownOnce: boolean } | null {
  const shared: Json[] = [
    ...run.sharedVariables,
    { key: "COOLIFY_SERVER_UUID", value: "srv0000000000000000000001", type: "server" },
    { key: "COOLIFY_SERVER_NAME", value: text(run.server.name), type: "server" },
  ];
  return (type, key) => {
    const found = shared.find((v) => v.type === type && v.key === key);
    return found ? { value: text(found.value, "")!, isShownOnce: found.is_shown_once === true } : null;
  };
}

/** DP-143: a preview case's preview variables, as Coolify had them when the job started (goldens.json's `preview`). */
export function previewVariablesOf(run: RunCase): RuntimeVariable[] {
  const find = sharedFinder(run);
  const rows = (goldenRun(run.id) as GoldenRun | undefined)?.preview?.variables ?? [];
  return rows.map((row) => {
    const value = row.value === null || row.value === "" ? null : withoutEdgeLineBreaks(row.value);
    return {
      id: row.id,
      key: row.key,
      value,
      realValue: resolveRealValue(value, { find }),
      is_literal: row.is_literal,
      is_multiline: row.is_multiline,
      is_runtime: row.is_runtime,
      is_buildtime: row.is_buildtime,
      is_shown_once: false,
      referencesLockedSharedVariable: sharedVariableReferences(value).some((r) => find(r.type, r.key)?.isShownOnce === true),
    };
  });
}

/** The variables of a case as a deployment reads them: decrypted, with their shared variable references filled in. */
export function variablesOf(run: RunCase): RuntimeVariable[] {
  const find = sharedFinder(run);
  const byCase = run.variables.map((v): RuntimeVariable => {
    // The model's accessor: nothing stored is null, and a single-line value loses its edge line breaks.
    const stored = text(v.value);
    const value = stored === null || stored === "" ? null : withoutEdgeLineBreaks(stored);
    return {
      key: text(v.stored_key ?? v.key)!,
      value,
      realValue: resolveRealValue(value, { find }),
      is_literal: v.is_literal === true,
      is_multiline: v.is_multiline === true,
      is_runtime: v.is_runtime !== false,
      is_buildtime: v.is_buildtime !== false,
      is_shown_once: v.is_shown_once === true,
      referencesLockedSharedVariable: sharedVariableReferences(value).some((r) => find(r.type, r.key)?.isShownOnce === true),
    };
  });
  const variables = [...byCase];
  // orderBy('key') of the SQLite the goldens were made with: by code unit.
  if (run.settings.is_env_sorting_enabled === true) variables.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const rows = before(run)?.variables;
  if (!rows || rows.length < run.variables.length) return variables;
  // The rows Coolify had: the case's variables in the order they were created, after the ones the model's
  // creating hook made (a Nixpacks application's NIXPACKS_NODE_VERSION), in the order the job reads them.
  const byId = [...rows].sort((x, y) => x.id - y.id);
  const made = byId.slice(0, rows.length - run.variables.length);
  const own = new Map(byId.slice(made.length).map((row, index) => [row.id, index]));
  const created = run.variables.map((_, index) => variables.find((v) => v === byCase[index])!);
  return rows.map((row): RuntimeVariable => {
    const index = own.get(row.id);
    if (index !== undefined) return { ...created[index]!, id: row.id };
    return { id: row.id, key: row.key, value: row.value, realValue: row.value, is_literal: row.is_literal, is_multiline: row.is_multiline, is_runtime: row.is_runtime, is_buildtime: row.is_buildtime, is_shown_once: false, referencesLockedSharedVariable: false };
  });
}

/** The Git and build columns of a case's application, as Coolify stored them (after its mutators and defaults). */
export function buildRow(run: RunCase): DeployDeploymentBuildRow {
  const stored = before(run)?.row ?? {};
  const flag = (name: string, fallback: boolean): boolean => (stored[name] === undefined || stored[name] === null ? fallback : Boolean(stored[name]));
  return {
    application_id: 1,
    git_repository: text(stored.git_repository, text(run.application.git_repository, "")!)!,
    git_commit_sha: text(stored.git_commit_sha, "HEAD")!,
    base_directory: text(stored.base_directory, "/"),
    publish_directory: text(stored.publish_directory),
    dockerfile: text(stored.dockerfile),
    dockerfile_location: text(stored.dockerfile_location),
    install_command: text(stored.install_command),
    build_command: text(stored.build_command),
    start_command: text(stored.start_command),
    static_image: text(stored.static_image, "nginx:alpine"),
    custom_nginx_configuration: text(stored.custom_nginx_configuration),
    source_id: stored.source_id === undefined || stored.source_id === null ? null : Number(stored.source_id),
    source_type: text(stored.source_type),
    private_key_id: stored.private_key_id === undefined || stored.private_key_id === null ? null : Number(stored.private_key_id),
    has_git_https_credentials: false,
    is_spa: flag("is_spa", false),
    is_git_submodules_enabled: flag("is_git_submodules_enabled", true),
    is_git_lfs_enabled: flag("is_git_lfs_enabled", true),
    is_git_shallow_clone_enabled: flag("is_git_shallow_clone_enabled", true),
    disable_build_cache: flag("disable_build_cache", false),
    inject_build_args_to_dockerfile: flag("inject_build_args_to_dockerfile", true),
    include_source_commit_in_build: flag("include_source_commit_in_build", false),
    is_build_server_enabled: flag("is_build_server_enabled", false),
    is_preserve_repository_enabled: flag("is_preserve_repository_enabled", false),
    // DP-156: a server for deployments only builds on a build server.
    server_role: text(run.serverSettings.server_role, "both"),
    // DP-136: what a Docker Compose application's deployment reads.
    docker_compose_location: text(run.application.docker_compose_location, "/docker-compose.yaml"),
    docker_compose_custom_start_command: text(run.application.docker_compose_custom_start_command),
    docker_compose_custom_build_command: text(run.application.docker_compose_custom_build_command),
    is_raw_compose_deployment_enabled: run.settings.is_raw_compose_deployment_enabled === true,
  };
}

export function deploymentRow(run: RunCase): DeployDeploymentRow {
  const d = run.deployment;
  return {
    id: 100,
    application_id: "1",
    deployment_uuid: d.deployment_uuid,
    pull_request_id: typeof d.pull_request_id === "number" ? d.pull_request_id : 0,
    force_rebuild: d.force_rebuild === true,
    // $commit ?: ($application->git_commit_sha ?: 'HEAD')
    commit: text(d.commit, text(run.application.git_commit_sha, "HEAD")!)!,
    status: "in_progress",
    is_webhook: false,
    is_api: false,
    is_mcp: false,
    restart_only: d.restart_only === true,
    rollback: d.rollback === true,
    only_this_server: d.only_this_server === true,
    git_type: text(d.git_type),
    server_id: 1,
    // DP-156: the build server admission reserved (next_queuable()): the one the job ended with in every golden run.
    build_server_id: (goldenRun(run.id) as GoldenRun | undefined)?.deployment?.build_server_id ?? null,
    application_name: text(run.application.name),
    server_name: text(run.server.name),
    deployment_url: `/project/prj0000000000000000000001/environment/env0000000000000000000001/application/${text(run.application.uuid)}/deployment/${d.deployment_uuid}`,
    destination_id: "1",
    commit_message: null,
    docker_registry_image_tag: text(d.docker_registry_image_tag),
    parent_deployment_uuid: null,
    created_at: GOLDEN_NOW,
    updated_at: GOLDEN_NOW,
    finished_at: null,
    deploy_started_at: null,
  };
}

export function contextOf(run: RunCase): DeploymentContext {
  const application = applicationRow(run);
  return {
    orgId: ORG,
    deployment: deploymentRow(run),
    application,
    variables: variablesOf(run),
    persistentStorages: run.persistentStorages.map((storage, index) => ({ id: index + 1, name: text(storage.name)!, mount_path: text(storage.mount_path)!, host_path: text(storage.host_path), is_preview_suffix_enabled: storage.is_preview_suffix_enabled !== false })),
    fileStorages: run.fileStorages.map((storage, index) => ({ id: index + 1, fs_path: text(storage.fs_path)!, mount_path: text(storage.mount_path), is_directory: storage.is_directory === true, has_content: typeof storage.content === "string" })),
    // DP-154: the same rows with their content, as write_missing_content_files() reads them.
    contentFiles: run.fileStorages.map((storage) => ({
      fs_path: text(storage.fs_path)!,
      mount_path: text(storage.mount_path),
      content: text(storage.content),
      is_directory: storage.is_directory === true,
      is_host_file: storage.is_host_file === true,
      is_based_on_git: storage.is_based_on_git === true,
      chown: text(storage.chown),
      chmod: text(storage.chmod),
    })),
    generateLabels: (preview) => generateLabelsApplication(labelApplication(application, null), preview ?? null),
    build: buildRow(run),
    // What Coolify's pendingDeploymentConfigurationDiff() answered for the rows of the case.
    configurationDiff: before(run)?.configurationDiff ?? { legacyFallback: true, requiresBuild: true },
    // DP-72: the GitHub App of the case, and its deploy key.
    githubApp: run.githubApp
      ? {
          source: {
            kind: "github",
            id: String(buildRow(run).source_id),
            name: String(run.githubApp.name),
            htmlUrl: String(run.githubApp.html_url),
            isPublic: false,
            account: null,
            customUser: String(run.githubApp.custom_user ?? "git"),
            customPort: Number(run.githubApp.custom_port ?? 22),
          },
          credentials: {
            name: String(run.githubApp.name),
            organization: text(run.githubApp.organization),
            api_url: String(run.githubApp.api_url),
            html_url: String(run.githubApp.html_url),
            app_id: Number(run.githubApp.app_id),
            installation_id: Number(run.githubApp.installation_id),
            is_public: false,
            privateKey: run.githubApp.privateKey,
          },
        }
      : null,
    // The stored key, as the saving hook formats it (formatPrivateKey: one line break at its end).
    deployKey: run.deployKey === undefined ? null : formatPrivateKey(run.deployKey),
    repositoryProjectId: typeof run.application.repository_project_id === "number" ? run.application.repository_project_id : null,
    // DP-176: the application's GitLab or Gitea App, as the emitter made it.
    oauthApp: run.oauthApp
      ? {
          kind: run.oauthApp.kind === "gitea" ? "gitea" : "gitlab",
          source: {
            kind: run.oauthApp.kind === "gitea" ? "gitea" : "gitlab",
            id: "1",
            name: String(run.oauthApp.name),
            htmlUrl: String(run.oauthApp.html_url),
            isPublic: false,
            account: null,
            customUser: String(run.oauthApp.custom_user ?? "git"),
            customPort: Number(run.oauthApp.custom_port ?? 22),
          },
          credentials: {
            html_url: String(run.oauthApp.html_url),
            api_url: String(run.oauthApp.api_url),
            client_id: text(run.oauthApp.client_id),
            client_secret: text(run.oauthApp.client_secret),
            access_token: text(run.oauthApp.access_token),
            refresh_token: text(run.oauthApp.refresh_token),
            expires_at: typeof run.oauthApp.expires_at === "number" ? run.oauthApp.expires_at : null,
            redirect_uri: text(run.oauthApp.redirect_uri),
          },
          privateKey: typeof run.oauthApp.privateKey === "string" ? formatPrivateKey(run.oauthApp.privateKey) : null,
        }
      : null,
    // DP-175: the application's HTTPS credential, when it has a password.
    gitHttpsCredential: typeof run.application.git_https_password === "string" && run.application.git_https_password.trim() !== "" ? { username: text(run.application.git_https_username), password: run.application.git_https_password } : null,
    // DP-143: the preview of a pull request's deployment, and its variables.
    ...(run.preview ? { preview: previewOf(run), previewVariables: previewVariablesOf(run) } : {}),
    // DP-230: what findOtherApplicationBuildingSameImage() answers for the case's other applications (tests/db holds the SQL).
    otherApplicationBuildingSameImage: otherApplicationBuildingSameImage(run, application.docker_registry_image_name),
  };
}

function otherApplicationBuildingSameImage(run: RunCase, imageName: string | null): { name: string } | null {
  const other = (run.otherApplications ?? []).find((a) => imageName !== null && a.docker_registry_image_name === imageName && a.build_pack !== "dockerimage" && a.build_pack !== "dockercompose");
  return other ? { name: other.name } : null;
}

/** DP-143: a case's preview as the job's constructor reads it (goldens.json's `preview.before`) and the application's preview settings. */
function previewOf(run: RunCase): DeploymentPreview {
  const before = (goldenRun(run.id) as GoldenRun | undefined)?.preview?.before ?? {};
  const overrides = typeof before.domain_port_overrides === "string" ? (JSON.parse(before.domain_port_overrides) as Record<string, number>) : null;
  return {
    id: 1,
    pull_request_id: Number(run.preview!.pull_request_id),
    fqdn: text(before.fqdn),
    domain_port_overrides: overrides,
    docker_registry_image_tag: text(before.docker_registry_image_tag),
    keeps_production_values: Boolean(before.keeps_production_values),
    url_template: text(run.application.preview_url_template, "{{pr_id}}.{{domain}}"),
    public_enabled: run.settings.is_pr_deployments_public_enabled === true,
    // DP-149: a Compose application's preview.
    docker_compose_domains: text(run.preview!.docker_compose_domains),
    is_same_repository: before.is_same_repository === true || before.is_same_repository === 1,
  };
}

/** The log as fixtures/deployments/goldens.json writes it: without what is the same in every entry. */
export function compactLogs(logs: NewDeploymentLogEntry[]): GoldenLog[] {
  return logs.map((entry) => ({
    ...(entry.command === null ? {} : { command: entry.command }),
    output: entry.output,
    ...(entry.type === "stdout" ? {} : { type: entry.type }),
    ...(entry.hidden ? { hidden: true } : {}),
    ...(entry.batch === 1 ? {} : { batch: entry.batch }),
  }));
}

/** What a run of the engine leaves behind. */
export interface World {
  deployment: { status: string; finishedAt: boolean; deployStartedAt: boolean; logs: NewDeploymentLogEntry[] };
  application: { status: string; custom_labels: string | null; restart_count: number; last_restart_at: string | null; last_restart_type: string | null; restart_limit_reached: boolean };
  dockerVersion: string | null;
  /** What a build writes: the commit and its message on the deployment, and on the application its health check and host keys. */
  build: { commit: string; commitMessage: string | null; healthcheck: Required<ApplicationHealthcheckChanges>; gitSshKnownHosts: string | null; createdVariables: Array<{ key: string; value: string | null; is_preview: boolean }> };
  /** The deployment uuids deploymentUuidsAmong() knows. */
  deploymentUuids: string[];
  processes: RemoteProcess[];
  /** The first process that was not the one Coolify started at that point. */
  mismatch: string | null;
  sleeps: number[];
  effects: DeploymentEffect[];
  /** The deployments startNextQueued() answers with. */
  startNext: string[];
  /** The commit messages earlier deployments stored, by commit (reuse_commit_message). */
  earlierMessages: Record<string, string>;
  /** DP-153: the earlier deployments' pull requests and commits, oldest first (resolve_bitbucket_pull_request_commit). */
  earlierPullRequestCommits: Array<{ pullRequestId: number; commit: string }>;
  nextQueuedCalls: Array<{ applicationId: string | number; serverId: string | number | null }>;
  /** DP-72: what was asked of GitHub, and the repository id stored. */
  github: Array<{ method: string; url: string }>;
  repositoryProjectId: number | null;
  /** DP-176: the tokens a GitLab or Gitea App's refresh stored. */
  oauthTokens?: { access_token: string; refresh_token: string; expires_at: number };
  /** DP-136: a Docker Compose application's rows as its parser reads and writes them. */
  compose: MemoryApplicationComposeStore | null;
  /** DP-143: what the deployment left on its preview. */
  preview: { fqdn: string | null; domain_port_overrides: Record<string, number> | null; docker_compose_domains: string | null; restartReset: boolean } | null;
  /** DP-156: the case's usable build servers (Server::buildServers()), the team's fallback, and the one the job picked. */
  buildServers: BuildServerCandidate[];
  buildServerFallback: boolean;
  buildServerId: number | null;
}

/**
 * DP-156: the build servers of a case as buildServerCandidates() finds them: the usable ones, with the ids the emitter's
 * rows got (the deployment's server is 1, the build servers follow in the case's order), none of them building.
 */
function buildServersOf(run: RunCase): BuildServerCandidate[] {
  return (run.buildServers ?? [])
    .map((server, position) => ({ server, position }))
    .filter(({ server }) => server.settings?.is_reachable !== false && server.settings?.is_usable !== false && server.settings?.force_disabled !== true)
    .map(({ server, position }) => ({
      id: position + 2,
      uuid: `srvb${String(position + 1).padStart(21, "0")}`,
      name: server.name,
      user: text(server.user, "root")!,
      concurrent_builds: 2,
      active_builds: 0,
      docker_version: text(server.settings?.docker_version),
    }));
}

export function newWorld(run: RunCase): World {
  return {
    deployment: { status: "in_progress", finishedAt: false, deployStartedAt: false, logs: [] },
    application: { status: "exited", custom_labels: text(run.application.custom_labels), restart_count: 0, last_restart_at: null, last_restart_type: null, restart_limit_reached: false },
    dockerVersion: text(run.serverSettings.docker_version),
    build: {
      commit: deploymentRow(run).commit,
      commitMessage: null,
      healthcheck: {
        health_check_enabled: applicationRow(run).health_check_enabled,
        health_check_interval: applicationRow(run).health_check_interval,
        health_check_timeout: applicationRow(run).health_check_timeout,
        health_check_retries: applicationRow(run).health_check_retries,
        health_check_start_period: applicationRow(run).health_check_start_period,
        custom_healthcheck_found: applicationRow(run).custom_healthcheck_found,
      },
      gitSshKnownHosts: applicationRow(run).git_ssh_known_hosts,
      createdVariables: [],
    },
    deploymentUuids: [run.deployment.deployment_uuid, ...(run.earlierDeployments ?? []).map((d) => String(d.deployment_uuid))],
    processes: [],
    mismatch: null,
    sleeps: [],
    effects: [],
    startNext: [],
    earlierMessages: Object.fromEntries((run.earlierDeployments ?? []).filter((d) => typeof d.commit_message === "string" && d.commit_message !== "" && d.status !== "skipped").map((d) => [String(d.commit ?? "HEAD"), String(d.commit_message)])),
    earlierPullRequestCommits: (run.earlierDeployments ?? []).map((d) => ({ pullRequestId: Number(d.pull_request_id ?? 0), commit: String(d.commit ?? "HEAD") })),
    nextQueuedCalls: [],
    github: [],
    repositoryProjectId: typeof run.application.repository_project_id === "number" ? run.application.repository_project_id : null,
    compose: text(run.application.build_pack) === "dockercompose" ? composeStoreOf(run) : null,
    preview: run.preview ? { fqdn: previewOf(run).fqdn, domain_port_overrides: previewOf(run).domain_port_overrides, docker_compose_domains: previewOf(run).docker_compose_domains ?? null, restartReset: false } : null,
    // DP-156: Application::buildServerCandidates() finds the case's build servers only where it must look for one.
    buildServers: buildServersOf(run),
    buildServerFallback: run.team.is_build_server_fallback_enabled !== false,
    buildServerId: null,
  };
}

/**
 * DP-136: the rows of a Docker Compose case as Coolify's emitter made them: the application with nothing loaded yet,
 * its settings, and the case's variables, each created with its preview copy (the created hook).
 */
function composeStoreOf(run: RunCase): MemoryApplicationComposeStore {
  const a = run.application;
  const s = run.settings;
  const domains = normalizeDomainPortOverrides(text(a.fqdn), null);
  const variables: ApplicationEnvironmentVariableRow[] = [];
  run.variables.forEach((v, index) => {
    const stored = text(v.value);
    const value = stored === null ? null : withoutEdgeLineBreaks(stored);
    for (const isPreview of [false, true]) {
      variables.push({
        id: variables.length + 1,
        key: text(v.key)!,
        value,
        is_preview: isPreview,
        is_required: false,
        is_shared: false,
        is_literal: v.is_literal === true,
        is_multiline: v.is_multiline === true,
        is_runtime: v.is_runtime !== false,
        is_buildtime: v.is_buildtime !== false,
        is_shown_once: false,
        comment: null,
        version: "4.7.6",
        preserve_compose_null: false,
        order: isPreview ? null : index + 1,
      });
    }
  });
  // DP-149: a preview case's preview variables change the copies the created hook made, or are new (order 100).
  for (const v of run.previewVariables ?? []) {
    const stored = text(v.value);
    const value = stored === null ? null : withoutEdgeLineBreaks(stored);
    const copy = variables.find((row) => row.is_preview && row.key === text(v.key));
    const flags = { is_literal: v.is_literal === true, is_multiline: v.is_multiline === true, is_runtime: v.is_runtime !== false, is_buildtime: v.is_buildtime !== false };
    if (copy) Object.assign(copy, { value }, flags);
    else variables.push({ id: variables.length + 1, key: text(v.key)!, value, is_preview: true, is_required: false, is_shared: false, ...flags, is_shown_once: false, comment: null, version: "4.7.6", preserve_compose_null: false, order: 100 });
  }
  return new MemoryApplicationComposeStore({
    application: {
      id: 1,
      uuid: text(a.uuid)!,
      name: text(a.name)!,
      build_pack: "dockercompose",
      fqdn: domains.fqdn,
      git_branch: text(a.git_branch, "main"),
      base_directory: text(a.base_directory, "/"),
      docker_compose_location: text(a.docker_compose_location, "/docker-compose.yaml"),
      // DP-149: a preview case's application has its Compose file and domains from earlier deployments.
      docker_compose_raw: text(a.docker_compose_raw),
      docker_compose: null,
      docker_compose_domains: text(a.docker_compose_domains),
      compose_parsing_version: "5",
      docker_compose_image_overrides: null,
      domain_port_overrides: domains.overrides,
      noindex_domains: null,
    },
    settings: {
      ...DEFAULT_APPLICATION_COMPOSE_SETTINGS,
      connect_to_docker_network: s.connect_to_docker_network === true,
      is_consistent_container_name_enabled: s.is_consistent_container_name_enabled === true,
      custom_internal_name: text(s.custom_internal_name),
      custom_container_name_prefix: text(s.custom_container_name_prefix),
      include_coolify_default_variables: s.include_coolify_default_variables !== false,
    },
    environmentVariables: variables,
    persistentVolumes: [],
    fileVolumes: [],
  });
}

/** loadDeploymentVariables() over the case's compose rows: the production variables in the page's order. */
function composeDeploymentVariables(store: MemoryApplicationComposeStore, sorted: boolean, isPreview = false): RuntimeVariable[] {
  const rows = store.environmentVariables().filter((row) => row.is_preview === isPreview);
  const byOrder = [...rows].sort((x, y) => (x.order === y.order ? x.id - y.id : x.order === null ? 1 : y.order === null ? -1 : x.order - y.order));
  const ordered = sorted ? [...rows].sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : x.id - y.id)) : byOrder;
  return ordered.map((row) => ({
    id: row.id,
    key: row.key,
    value: row.value,
    realValue: resolveRealValue(row.value, { find: () => null }),
    is_literal: row.is_literal,
    is_multiline: row.is_multiline,
    is_runtime: row.is_runtime,
    is_buildtime: row.is_buildtime,
    is_shown_once: row.is_shown_once,
    referencesLockedSharedVariable: false,
  }));
}

export function storeOf(world: World): DeploymentStore {
  return {
    status: async () => world.deployment.status,
    appendLog: async (_id, entry, hint) => {
      world.deployment.logs.push(entry);
      if (hint && !world.deployment.logs.some((e) => e.output === hint.output)) world.deployment.logs.push(hint);
    },
    markInProgress: async () => {
      if (world.deployment.status !== "cancelled-by-user") world.deployment.status = "in_progress";
      return world.deployment.status;
    },
    markDeployStarted: async () => {
      if (world.deployment.status === "in_progress") world.deployment.deployStartedAt = true;
    },
    setStatus: async (_id, status) => {
      world.deployment.status = status;
      world.deployment.finishedAt = true;
    },
    setFinishedAt: async () => {
      world.deployment.finishedAt = true;
    },
    updateApplication: async (_id, changes) => {
      Object.assign(world.application, changes);
    },
    rememberDockerVersion: async (id, version) => {
      if (Number(id) === 1) world.dockerVersion = version;
    },
    // DP-156: the engine asks for them only where Coolify's buildServerCandidates() looks (its own rules decide when).
    buildServerCandidates: async () => world.buildServers,
    setBuildServer: async (_id, serverId) => {
      world.buildServerId = serverId;
    },
    buildServerFallback: async () => world.buildServerFallback,
    startNextQueued: async (applicationId, serverId) => {
      world.nextQueuedCalls.push({ applicationId, serverId });
      return world.startNext;
    },
    setCommit: async (_id, commit) => {
      world.build.commit = commit;
    },
    setCommitMessage: async (_applicationId, commit, message) => {
      if (world.build.commit === commit) world.build.commitMessage = message;
    },
    pullRequestCommit: async (_applicationId, pullRequestId) => [...world.earlierPullRequestCommits].reverse().find((d) => d.pullRequestId === pullRequestId && d.commit !== "HEAD" && d.commit !== "")?.commit ?? null,
    reuseCommitMessage: async (_id, _applicationId, commit) => {
      if (world.build.commitMessage === null) world.build.commitMessage = world.earlierMessages[commit] ?? null;
    },
    updateHealthcheck: async (_id, changes) => {
      Object.assign(world.build.healthcheck, changes);
    },
    mergeGitSshKnownHosts: async (_id, merge) => {
      const merged = merge(world.build.gitSshKnownHosts);
      if (merged.changed) world.build.gitSshKnownHosts = merged.knownHosts;
      return merged;
    },
    deploymentUuidsAmong: async (names) => names.filter((name) => world.deploymentUuids.includes(name)),
    createVariable: async (_id, key, value, isPreview) => {
      world.build.createdVariables.push({ key, value, is_preview: isPreview === true });
    },
    updatePreview: async (_id, changes) => {
      if (!world.preview) return;
      if ("fqdn" in changes) world.preview.fqdn = changes.fqdn ?? null;
      if ("domain_port_overrides" in changes) world.preview.domain_port_overrides = changes.domain_port_overrides ?? null;
      if ("docker_compose_domains" in changes) world.preview.docker_compose_domains = changes.docker_compose_domains ?? null;
      if ("restart_count" in changes) world.preview.restartReset = true;
    },
    setRepositoryProjectId: async (_id, id) => {
      world.repositoryProjectId = id;
    },
    composeRows: async (_id, fn) => (world.compose ? { value: fn(world.compose) } : null),
    deploymentVariables: async (application, isPreview) => (world.compose ? composeDeploymentVariables(world.compose, application.is_env_sorting_enabled === true, isPreview === true) : []),
  };
}

/** GitHub as a case answers it (Http::fake() in the emitter), every request recorded. */
export function githubOf(world: World, run: RunCase): { http: SourceHttp; tokens: InstallationTokens } {
  const http: SourceHttp = {
    now: () => new Date(GOLDEN_NOW),
    sleep: async () => undefined,
    fetch: async (url, init) => {
      world.github.push({ method: init.method, url });
      for (const answer of run.github ?? []) {
        if (new RegExp(answer.match).test(`${init.method} ${url}`)) return new Response(JSON.stringify(answer.body ?? []), { status: answer.status ?? 200 });
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    },
  };
  return { http, tokens: new InstallationTokens(http) };
}

/**
 * A Docker Compose file without the value of its build fingerprint label (DP-136): Freeploy's fingerprint hashes other
 * inputs than Coolify's configuration snapshot, so only its place in the file is compared.
 */
export const withoutFingerprint = (text: string | null): string | null => (text === null ? null : text.replace(/coolify\.build-fingerprint=[0-9a-f]{64}/g, "coolify.build-fingerprint=<fingerprint>"));

/**
 * An executor that answers like the server of a golden run: the processes must come in Coolify's order, each
 * with Coolify's script and input, and gets the output the case scripted. `cancelOn`: the user cancels while
 * the first process with that text runs.
 */
export function replayExecutor(world: World, golden: GoldenProcess[], cancelOn?: string, server?: string): DeploymentExecutor {
  let cancelled = false;
  return {
    async run(process, onOutput) {
      const index = world.processes.length;
      const expected = golden[index];
      world.processes.push(process);
      const refuse = (message: string): never => {
        world.mismatch ??= message;
        throw new Error(message);
      };
      if (!expected) return refuse(`Process ${index + 1} is one more than Coolify ran:\n${process.script}`);
      // DP-156: on the server Coolify ran it on — the deployment's, or a build server.
      if ((expected.server ?? null) !== (server ?? null)) return refuse(`Process ${index + 1} ran on ${server ?? "the deployment server"}, Coolify ran it on ${expected.server ?? "the deployment server"}:\n${process.script}`);
      if (expected.script !== process.script) return refuse(`Process ${index + 1} is not Coolify's.\n  Coolify: ${expected.script}\n  engine:  ${process.script}`);
      if (withoutFingerprint(expected.input ?? null) !== withoutFingerprint(process.input ?? null)) return refuse(`Process ${index + 1} (${process.script}) has another stdin.\n--- Coolify\n${expected.input}\n--- engine\n${process.input}`);
      if (!cancelled && cancelOn !== undefined && process.script.includes(cancelOn)) {
        cancelled = true;
        world.deployment.status = "cancelled-by-user";
      }
      if (expected.output) await onOutput?.("out", expected.output);
      if (expected.errorOutput) await onOutput?.("err", expected.errorOutput);
      return { exitCode: expected.exitCode ?? 0, stdout: expected.output ?? "", stderr: expected.errorOutput ?? "" };
    },
  };
}

export function depsOf(world: World, executor: DeploymentExecutor, run?: RunCase): EngineDeps {
  return {
    executor,
    store: storeOf(world),
    now: () => new Date(GOLDEN_NOW),
    sleep: async (seconds) => {
      world.sleeps.push(seconds);
    },
    effect: (effect) => {
      world.effects.push(effect);
    },
    config: { ...DEFAULT_ENGINE_CONFIG, secretsHashKey: GOLDEN_APP_KEY },
    // DP-136: the generated values of the magic variables, replayed from the variables Coolify's job created.
    composeMagicValue: (command, key, signingKey, isPreview) => {
      // DP-149: a pull request parse generates a preview variable's value.
      const created = run ? (goldenRun(run.id).build?.createdVariables ?? []).find((variable) => variable.is_preview === (isPreview === true) && variable.key === key) : undefined;
      return typeof created?.value === "string" ? created.value : generateEnvValue(command, { bytes: (count) => crypto.getRandomValues(new Uint8Array(count)), now: () => Date.parse(GOLDEN_NOW) / 1000 }, signingKey);
    },
    // DP-136: the folder a Docker Compose file is read in, as the emitter's counted random strings named it.
    // DP-138: a deploy key's read that fails at ls-remote names it only in its SSH setup on the server.
    // DP-155: a non-root SSH user's commands start with sudo.
    newUuid: () =>
      (run ? goldenRun(run.id).processes : []).map((p) => /^(?:sudo )?rm -rf \/tmp\/(\S+)/m.exec(p.script)?.[1] ?? /^(?:sudo )?trap 'rm -f \/root\/\.ssh\/coolify_git_(\w+)\.config /.exec(p.script)?.[1]).find((uuid) => uuid !== undefined) ?? "tmp",
    ...(run?.githubApp ? { github: githubOf(world, run) } : {}),
    // DP-156: a build server answers as the golden run's did, from the same list of processes.
    ...(run?.buildServers ? { buildExecutor: async (server) => replayExecutor(world, goldenRun(run.id).processes, run.cancelOn, server.name) } : {}),
    // DP-176: a connected GitLab or Gitea App's clone token, refreshed against the case's answers and stored in the world.
    ...(run?.oauthApp
      ? {
          oauthCloneToken: async (app: OauthGitApp) => {
            const tokens = await refreshOauthToken(networkOf(githubOf(world, run).http), app.kind, { ...app.credentials, ...(world.oauthTokens ?? {}) });
            if (tokens) world.oauthTokens = tokens;
            return tokens?.access_token ?? world.oauthTokens?.access_token ?? app.credentials.access_token ?? "";
          },
        }
      : {}),
  };
}
