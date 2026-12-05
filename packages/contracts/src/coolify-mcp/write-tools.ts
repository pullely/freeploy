// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ManageProject,CreateApplication,ManageApplication,ManagePreview,
// CreateDatabase,ManageDatabase,CreateService,ManageService,ManageEnv,ManageSharedEnv,ManageStorage,ManageScheduledTask,
// ManageBackup,ManageTags,ManageDns,ManageSecretManager,ManageServer,ManageProxy,ManageCloudflareTunnel,DockerCleanup,
// ManageDestination,ManageRegistry,ManagePrivateKey,ManageS3Storage,ManageGitSource,ManageIntegrationTokens,CloudProvider,
// ManageNotifications,ManageImageScanning}.php (Apache-2.0), modified.
//
// freeploy-mcp-server MC3: the RestActionTools that change the team's resources, their configuration and its infrastructure. Each is its class's declarations —
// name, title, description, annotations, actions(), pathParams(), dataDescription() — as Coolify's own classes give
// them (dumped from the classes, and checked against fixtures/mcp/goldens.json); api-edge runs them through the REST
// bridge (apps/api-edge/src/mcp/tools/rest-action.ts), which is RestActionTool::handle().
import type { McpToolDefinition } from "./tools.js";

/** #[IsReadOnly(false)] #[IsDestructive] */
const DESTRUCTIVE = [["readOnlyHint", false], ["destructiveHint", true]] as const;
/** #[IsReadOnly(false)] */
const WRITE = [["readOnlyHint", false]] as const;
/** #[IsReadOnly(false)] #[IsDestructive] #[IsIdempotent] */
const DESTRUCTIVE_IDEMPOTENT = [["readOnlyHint", false], ["destructiveHint", true], ["idempotentHint", true]] as const;
/** #[IsReadOnly(false)] #[IsDestructive] #[IsOpenWorld] */
const DESTRUCTIVE_OPEN_WORLD = [["readOnlyHint", false], ["destructiveHint", true], ["openWorldHint", true]] as const;

export const MANAGE_PROJECT: McpToolDefinition = {
  name: "manage_project",
  title: "Manage Project",
  description: "Create, update, or delete a project, or create, update, or delete an environment in a project of the authenticated team. Requires write ability. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      create: { method: "POST", path: "projects", ability: "write", description: "create a project (data: name, description)" },
      update: { method: "PATCH", path: "projects/{uuid}", ability: "write", description: "update a project (data: name, description)" },
      delete: { method: "DELETE", path: "projects/{uuid}", ability: "delete", confirm: true, description: "delete an empty project" },
      create_environment: { method: "POST", path: "projects/{uuid}/environments", ability: "write", description: "create an environment (data: name)" },
      update_environment: { method: "PATCH", path: "projects/{uuid}/environments/{environment_name_or_uuid}", ability: "write", description: "rename an environment (data: name)" },
      delete_environment: { method: "DELETE", path: "projects/{uuid}/environments/{environment_name_or_uuid}", ability: "delete", confirm: true, description: "delete an empty environment" },
    },
    pathParams: { uuid: "Project UUID (not needed for create).", environment_name_or_uuid: "Environment name or UUID (environment actions except create_environment)." },
    dataDescription: "Request body, same fields as the REST API: name, description.",
  },
};

export const CREATE_APPLICATION: McpToolDefinition = {
  name: "create_application",
  title: "Create Application",
  description: "Create an application in a project of the authenticated team, from a public Git repository, a private repository (GitHub App, Gitea App, or deploy key), a Dockerfile, or a Docker image. Requires write ability (instant_deploy and manual webhook secrets also need deploy). Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      public: { method: "POST", path: "applications/public", ability: "write", description: "create from a public Git repository (data: git_repository, git_branch, build_pack, ports_exposes)" },
      github_app: { method: "POST", path: "applications/private-github-app", ability: "write", description: "create from a private repository through a GitHub App (data: github_app_uuid, git_repository, git_branch, build_pack, ports_exposes)" },
      gitea_app: { method: "POST", path: "applications/private-gitea-app", ability: "write", description: "create from a private repository through a connected Gitea App (data: gitea_app_uuid, git_repository as owner/name, git_branch, build_pack, ports_exposes)" },
      deploy_key: { method: "POST", path: "applications/private-deploy-key", ability: "write", description: "create from a private repository with a deploy key (data: private_key_uuid, git_repository, git_branch, build_pack, ports_exposes)" },
      dockerfile: { method: "POST", path: "applications/dockerfile", ability: "write", description: "create from a base64 encoded Dockerfile (data: dockerfile, ports_exposes)" },
      docker_image: { method: "POST", path: "applications/dockerimage", ability: "write", description: "create from a Docker image (data: docker_registry_image_name, docker_registry_image_tag, ports_exposes)" },
    },
    pathParams: {},
    dataDescription: "Request body, same fields as the REST API. Always: project_uuid, environment_name or environment_uuid, server_uuid, destination_uuid (required when the server has several destinations). public / github_app / gitea_app / deploy_key: git_repository, git_branch, build_pack (nixpacks | railpack | static | dockerfile | dockercompose), ports_exposes (not for dockercompose); github_app also needs github_app_uuid, gitea_app needs gitea_app_uuid, deploy_key needs private_key_uuid. dockerfile: dockerfile (base64). docker_image: docker_registry_image_name, docker_registry_image_tag, ports_exposes. Optional: name, description, domains, autogenerate_domain, git_commit_sha, base_directory, publish_directory, install_command, build_command, start_command, docker_compose_location, docker_compose_domains, is_static, is_spa, health_check_*, limits_*, tags, instant_deploy (needs deploy ability).",
  },
};

export const MANAGE_APPLICATION: McpToolDefinition = {
  name: "manage_application",
  title: "Manage Application",
  description: "Update, delete, clone, or move an application of the authenticated team, or add or remove an additional server destination. Requires write ability, and delete ability for delete; instant_deploy, manual webhook secrets, and clone_volumes also need deploy. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      update: { method: "PATCH", path: "applications/{uuid}", ability: "write", description: "update application settings (data: same fields as the REST update, e.g. name, domains, git_branch, ports_exposes, build_command, is_container_label_readonly_enabled, include_coolify_default_variables, is_image_scan_enabled; instant_deploy and manual_webhook_secret_* need deploy ability)" },
      delete: { method: "DELETE", path: "applications/{uuid}", ability: "delete", confirm: true, description: "delete the application and its containers (data: delete_volumes, delete_connected_networks, delete_configurations, docker_cleanup)" },
      clone: { method: "POST", path: "applications/{uuid}/clone", ability: "write", description: "clone the application to a destination of the team (data: destination_uuid, name, clone_volumes; clone_volumes needs deploy ability)" },
      move: { method: "POST", path: "applications/{uuid}/move", ability: "write", confirm: true, description: "move the application to another environment of the team (data: environment_uuid)" },
      add_server: { method: "POST", path: "applications/{uuid}/destinations", ability: "write", description: "attach an additional destination on another server (data: destination_uuid)" },
      remove_server: { method: "DELETE", path: "applications/{uuid}/destinations/{destination_uuid}", ability: "delete", confirm: true, description: "detach an additional destination" },
    },
    pathParams: { uuid: "Application UUID.", destination_uuid: "Destination UUID to detach (remove_server only)." },
    dataDescription: "Request body, same fields as the REST API. update: application fields; delete: delete_volumes, delete_connected_networks, delete_configurations, docker_cleanup; clone: destination_uuid, name, clone_volumes; move: environment_uuid; add_server: destination_uuid.",
  },
};

export const MANAGE_PREVIEW: McpToolDefinition = {
  name: "manage_preview",
  title: "Manage Preview",
  description: "Create (and deploy), update the domains of, or delete a pull request preview deployment of an application of the authenticated team. create requires deploy ability to redeploy an existing preview, and also write ability to open a preview, change its pull request URL, git type, or docker tag, or choose a commit; update requires write, delete requires delete. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      create: { method: "POST", path: "applications/{uuid}/previews", ability: "deploy", description: "open or redeploy a preview (data: pull_request_id, pull_request_html_url, git_type, commit, docker_tag, force, instant_deploy)" },
      update: { method: "PATCH", path: "applications/{uuid}/previews/{pull_request_id}", ability: "write", description: "replace preview domains (data: domains, or docker_compose_domains for compose apps, force_domain_override)" },
      delete: { method: "DELETE", path: "applications/{uuid}/previews/{pull_request_id}", ability: "delete", confirm: true, description: "delete the preview and its containers" },
    },
    pathParams: { uuid: "Application UUID.", pull_request_id: "Pull request ID of the preview (update and delete)." },
    dataDescription: "Request body, same fields as the REST API. create: pull_request_id (required), pull_request_html_url, git_type (github | gitlab | gitea | bitbucket), commit, docker_tag (Docker image apps), force, instant_deploy; update: domains or docker_compose_domains, force_domain_override.",
  },
};

export const CREATE_DATABASE: McpToolDefinition = {
  name: "create_database",
  title: "Create Database",
  description: "Create a standalone database (postgresql, mysql, mariadb, mongodb, redis, keydb, dragonfly, clickhouse, sqlite) in a project of the authenticated team. Requires write ability (instant_deploy also needs deploy). Connection URLs are not returned. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      postgresql: { method: "POST", path: "databases/postgresql", ability: "write", description: "create a postgresql database" },
      mysql: { method: "POST", path: "databases/mysql", ability: "write", description: "create a mysql database" },
      mariadb: { method: "POST", path: "databases/mariadb", ability: "write", description: "create a mariadb database" },
      mongodb: { method: "POST", path: "databases/mongodb", ability: "write", description: "create a mongodb database" },
      redis: { method: "POST", path: "databases/redis", ability: "write", description: "create a redis database" },
      keydb: { method: "POST", path: "databases/keydb", ability: "write", description: "create a keydb database" },
      dragonfly: { method: "POST", path: "databases/dragonfly", ability: "write", description: "create a dragonfly database" },
      clickhouse: { method: "POST", path: "databases/clickhouse", ability: "write", description: "create a clickhouse database" },
      sqlite: { method: "POST", path: "databases/sqlite", ability: "write", description: "create a sqlite database" },
    },
    pathParams: {},
    dataDescription: "Request body, same fields as the REST API. Required: project_uuid, environment_name or environment_uuid, server_uuid; destination_uuid when the server has several destinations. Optional: name, description, image, is_public, public_port (1024-65535), public_port_timeout, limits_memory, limits_memory_swap, limits_memory_swappiness, limits_memory_reservation, limits_cpus, limits_cpuset, limits_cpu_shares, tags, instant_deploy (needs deploy ability). Type fields: postgresql: postgres_user, postgres_password, postgres_db, postgres_initdb_args, postgres_host_auth_method, postgres_conf (base64). mysql: mysql_root_password, mysql_user, mysql_password, mysql_database, mysql_conf (base64). mariadb: mariadb_root_password, mariadb_user, mariadb_password, mariadb_database, mariadb_conf (base64). mongodb: mongo_initdb_root_username, mongo_initdb_root_password, mongo_initdb_database, mongo_conf (base64). redis: redis_password, redis_conf (base64). keydb: keydb_password, keydb_conf (base64). dragonfly: dragonfly_password. clickhouse: clickhouse_admin_user, clickhouse_admin_password. sqlite: sqlite_databases.",
  },
};

export const MANAGE_DATABASE: McpToolDefinition = {
  name: "manage_database",
  title: "Manage Database",
  description: "Update, delete, clone, move, or import a backup into a standalone database of the authenticated team. Requires write ability, and delete ability for delete; import also needs deploy, and so do instant_deploy, changing is_public, and clone_volumes. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      update: { method: "PATCH", path: "databases/{uuid}", ability: "write", description: "update database settings (data: name, description, image, is_public, public_port, public_port_timeout, limits_*, type credentials and *_conf fields, redact_all_env_values_in_logs, is_log_drain_enabled, include_coolify_default_variables, instant_deploy; instant_deploy and changing is_public need deploy ability)" },
      delete: { method: "DELETE", path: "databases/{uuid}", ability: "delete", confirm: true, description: "delete the database (data: delete_volumes, delete_connected_networks, delete_configurations, docker_cleanup; all default true)" },
      clone: { method: "POST", path: "databases/{uuid}/clone", ability: "write", confirm: true, description: "clone the database to a destination of the team (data: destination_uuid, name, clone_volumes; clone_volumes stops the source database while volumes are copied and needs deploy ability)" },
      move: { method: "POST", path: "databases/{uuid}/move", ability: "write", confirm: true, description: "move the database to another environment of the team (data: environment_uuid)" },
      import: { method: "POST", path: "databases/{uuid}/imports", ability: "deploy", confirm: true, description: "import a backup into the database, can overwrite data (data: source s3 | server, s3_storage_uuid, path, dump_all, replace_existing, keep_owners, restore_mysql_users, sqlite_database); check progress with get_database_import" },
    },
    pathParams: { uuid: "Database UUID." },
    dataDescription: "Request body, same fields as the REST API (see the action descriptions). File uploads are not supported: import only from an S3 storage of the team (source=s3, s3_storage_uuid, path) or a server path (source=server, path).",
  },
};

export const CREATE_SERVICE: McpToolDefinition = {
  name: "create_service",
  title: "Create Service",
  description: "Create a service in a project of the authenticated team, from a one-click template (see list_service_templates) or a base64 encoded Docker Compose file. Requires write ability (instant_deploy also needs deploy). Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      template: { method: "POST", path: "services", ability: "write", description: "create from a one-click template (data: type)" },
      compose: { method: "POST", path: "services", ability: "write", description: "create from a Docker Compose file (data: docker_compose_raw base64, connect_to_docker_network)" },
    },
    pathParams: {},
    dataDescription: "Request body, same fields as the REST API. Required: project_uuid, environment_name or environment_uuid, server_uuid; destination_uuid when the server has several destinations; type (template) or docker_compose_raw (compose, base64). Optional: name, description, urls (list of {name, url}), force_domain_override, is_container_label_escape_enabled, redact_all_env_values_in_logs, tags, instant_deploy (needs deploy ability).",
  },
};

export const MANAGE_SERVICE: McpToolDefinition = {
  name: "manage_service",
  title: "Manage Service",
  description: "Update, delete, clone, or move a service of the authenticated team, update one of its applications or databases, or import a backup into a service database. Requires write ability, and delete ability for delete; import_database also needs deploy, and so do instant_deploy, changing is_public of a service database, and clone_volumes. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      update: { method: "PATCH", path: "services/{uuid}", ability: "write", description: "update the service (data: name, description, docker_compose_raw base64, connect_to_docker_network, urls, force_domain_override, is_container_label_escape_enabled, include_coolify_default_variables, redact_all_env_values_in_logs, instant_deploy; instant_deploy needs deploy ability)" },
      delete: { method: "DELETE", path: "services/{uuid}", ability: "delete", confirm: true, description: "delete the service (data: delete_volumes, delete_connected_networks, delete_configurations, docker_cleanup)" },
      clone: { method: "POST", path: "services/{uuid}/clone", ability: "write", confirm: true, description: "clone the service to a destination of the team (data: destination_uuid, name, clone_volumes; clone_volumes stops the source service while volumes are copied and needs deploy ability)" },
      move: { method: "POST", path: "services/{uuid}/move", ability: "write", confirm: true, description: "move the service to another environment of the team (data: environment_uuid)" },
      update_application: { method: "PATCH", path: "services/{uuid}/applications/{app_uuid}", ability: "write", description: "update a service application (data: url, redirect, noindex_domains, human_name, description, image, exclude_from_status, is_log_drain_enabled, is_gzip_enabled, traefik_certificate_resolver, is_stripprefix_enabled, is_force_https_enabled, max_restart_count)" },
      update_database: { method: "PATCH", path: "services/{uuid}/databases/{database_uuid}", ability: "write", description: "update a service database (data: human_name, description, image, exclude_from_status, is_log_drain_enabled, is_public, public_port, public_port_timeout; changing is_public needs deploy ability)" },
      import_database: { method: "POST", path: "services/{uuid}/databases/{database_uuid}/imports", ability: "deploy", confirm: true, description: "import a backup into a service database, can overwrite data (data: source s3 | server, s3_storage_uuid, path, dump_all, replace_existing, keep_owners, restore_mysql_users); check progress with get_database_import" },
    },
    pathParams: { uuid: "Service UUID.", app_uuid: "Service application UUID (update_application).", database_uuid: "Service database UUID (update_database, import_database)." },
    dataDescription: "Request body, same fields as the REST API (see the action descriptions). File uploads are not supported: import only from an S3 storage of the team (source=s3, s3_storage_uuid, path) or a server path (source=server, path).",
  },
};

export const RESOURCE_WRITE_TOOLS: readonly McpToolDefinition[] = [MANAGE_PROJECT, CREATE_APPLICATION, MANAGE_APPLICATION, MANAGE_PREVIEW, CREATE_DATABASE, MANAGE_DATABASE, CREATE_SERVICE, MANAGE_SERVICE];

export const MANAGE_ENV: McpToolDefinition = {
  name: "manage_env",
  title: "Manage Env",
  description: "Create, update, bulk update, or delete environment variables of an application, database, or service of the authenticated team. Requires write ability. Values are only returned when the token also has read:sensitive. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      create: { method: "POST", paths: { application: "applications/{uuid}/envs", database: "databases/{uuid}/envs", service: "services/{uuid}/envs" }, ability: "write", description: "create a variable (data: key, value, is_literal, is_multiline, is_shown_once, comment; applications also is_preview, is_runtime, is_buildtime)" },
      update: { method: "PATCH", paths: { application: "applications/{uuid}/envs", database: "databases/{uuid}/envs", service: "services/{uuid}/envs" }, ability: "write", description: "update the variable with this key (data: key, value and the create flags)" },
      bulk_update: { method: "PATCH", paths: { application: "applications/{uuid}/envs/bulk", database: "databases/{uuid}/envs/bulk", service: "services/{uuid}/envs/bulk" }, ability: "write", description: "create or update several variables (data: {\"data\": [{key, value, ...}]})" },
      delete: { method: "DELETE", paths: { application: "applications/{uuid}/envs/{env_uuid}", database: "databases/{uuid}/envs/{env_uuid}", service: "services/{uuid}/envs/{env_uuid}" }, ability: "delete", confirm: true, description: "delete a variable by UUID" },
    },
    pathParams: { uuid: "Application, database, or service UUID.", env_uuid: "Environment variable UUID (delete). See list_env_keys." },
    dataDescription: "Request body, same fields as the REST API: key, value, is_literal, is_multiline, is_shown_once, comment; applications also is_preview, is_runtime, is_buildtime. bulk_update: {\"data\": [ ...variables ]}.",
  },
};

export const MANAGE_SHARED_ENV: McpToolDefinition = {
  name: "manage_shared_env",
  title: "Manage Shared Env",
  description: "Create, update, or delete shared environment variables of the authenticated team, or of one of its projects, environments, or servers. Requires write ability. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      create: { method: "POST", paths: { team: "team/envs", project: "projects/{uuid}/envs", environment: "projects/{uuid}/environments/{environment_name_or_uuid}/envs", server: "servers/{uuid}/envs" }, ability: "write", description: "create a shared variable (data: key, value, is_literal, is_multiline, is_shown_once, comment); returns its id" },
      update: { method: "PATCH", paths: { team: "team/envs/{env_id}", project: "projects/{uuid}/envs/{env_id}", environment: "projects/{uuid}/environments/{environment_name_or_uuid}/envs/{env_id}", server: "servers/{uuid}/envs/{env_id}" }, ability: "write", description: "update a shared variable (data: key, value, is_literal, is_multiline, is_shown_once, comment)" },
      delete: { method: "DELETE", paths: { team: "team/envs/{env_id}", project: "projects/{uuid}/envs/{env_id}", environment: "projects/{uuid}/environments/{environment_name_or_uuid}/envs/{env_id}", server: "servers/{uuid}/envs/{env_id}" }, ability: "delete", confirm: true, description: "delete a shared variable" },
    },
    pathParams: { uuid: "Project UUID (resource project or environment) or server UUID (resource server). Not used for team.", environment_name_or_uuid: "Environment name or UUID (resource environment).", env_id: "Shared variable id (update, delete)." },
    dataDescription: "Request body, same fields as the REST API: key, value, is_literal, is_multiline, is_shown_once, comment.",
  },
};

export const MANAGE_STORAGE: McpToolDefinition = {
  name: "manage_storage",
  title: "Manage Storage",
  description: "Create, update, or delete a persistent volume or file storage of an application, database, or service of the authenticated team, and set, remove, or run its volume backup schedule. Requires write ability; run_backup also requires deploy, and so do file content, mounts outside the resource directory, and stop_during_backup. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      create: { method: "POST", paths: { application: "applications/{uuid}/storages", database: "databases/{uuid}/storages", service: "services/{uuid}/storages" }, ability: "write", description: "create a storage (data: type persistent|file, name, mount_path, content, is_directory, is_host_file, fs_path; services also resource_uuid; file content and an fs_path outside the resource directory need deploy ability)" },
      update: { method: "PATCH", paths: { application: "applications/{uuid}/storages", database: "databases/{uuid}/storages", service: "services/{uuid}/storages" }, ability: "write", description: "update a storage (data: uuid of the storage, type, name, mount_path, content, is_preview_suffix_enabled; a content change needs deploy ability; the content is saved right away and written to the server in the background, so a failed write does not change the response)" },
      delete: { method: "DELETE", paths: { application: "applications/{uuid}/storages/{storage_uuid}", database: "databases/{uuid}/storages/{storage_uuid}", service: "services/{uuid}/storages/{storage_uuid}" }, ability: "delete", confirm: true, description: "delete a storage" },
      set_backup: { method: "PUT", paths: { application: "applications/{uuid}/storages/{storage_uuid}/backups", database: "databases/{uuid}/storages/{storage_uuid}/backups", service: "services/{uuid}/storages/{storage_uuid}/backups" }, ability: "write", description: "create or replace the volume backup schedule (data: frequency, enabled, save_s3, s3_storage_uuid(s), stop_during_backup, retention fields ...; stop_during_backup needs deploy ability)" },
      remove_backup: { method: "DELETE", paths: { application: "applications/{uuid}/storages/{storage_uuid}/backups", database: "databases/{uuid}/storages/{storage_uuid}/backups", service: "services/{uuid}/storages/{storage_uuid}/backups" }, ability: "delete", confirm: true, description: "delete the volume backup schedule and its local and S3 archives" },
      run_backup: { method: "POST", paths: { application: "applications/{uuid}/storages/{storage_uuid}/backups/run", database: "databases/{uuid}/storages/{storage_uuid}/backups/run", service: "services/{uuid}/storages/{storage_uuid}/backups/run" }, ability: "deploy", confirm: true, description: "run the volume backup now (can stop the resource when stop_during_backup is set)" },
    },
    pathParams: { uuid: "Application, database, or service UUID.", storage_uuid: "Storage UUID (delete and backup actions)." },
    dataDescription: "Request body, same fields as the REST API. Storage: type, name, mount_path, content, is_directory, is_host_file, fs_path, resource_uuid (service), uuid (update). Backup: frequency, enabled, save_s3, disable_local_backup, stop_during_backup, s3_storage_uuid, s3_storage_uuids, retention_amount_locally, retention_days_locally, retention_max_storage_locally, retention_amount_s3, retention_days_s3, retention_max_storage_s3, timeout, missing_backup_notification_days.",
  },
};

export const MANAGE_SCHEDULED_TASK: McpToolDefinition = {
  name: "manage_scheduled_task",
  title: "Manage Scheduled Task",
  description: "Create, update, delete, or run now a scheduled task of an application or service of the authenticated team. Requires write ability; run now and an enabled task also require deploy. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      create: { method: "POST", paths: { application: "applications/{uuid}/scheduled-tasks", service: "services/{uuid}/scheduled-tasks" }, ability: "write", description: "create a scheduled task (data: name, command, frequency, container, timeout, use_shell, enabled; an enabled task needs deploy ability)" },
      update: { method: "PATCH", paths: { application: "applications/{uuid}/scheduled-tasks/{task_uuid}", service: "services/{uuid}/scheduled-tasks/{task_uuid}" }, ability: "write", description: "update a scheduled task (data: any of name, command, frequency, container, timeout, use_shell, enabled; an enabled task needs deploy ability)" },
      delete: { method: "DELETE", paths: { application: "applications/{uuid}/scheduled-tasks/{task_uuid}", service: "services/{uuid}/scheduled-tasks/{task_uuid}" }, ability: "delete", confirm: true, description: "delete a scheduled task" },
      execute: { method: "POST", paths: { application: "applications/{uuid}/scheduled-tasks/{task_uuid}/execute", service: "services/{uuid}/scheduled-tasks/{task_uuid}/execute" }, ability: "deploy", confirm: true, description: "run the task command now" },
    },
    pathParams: { uuid: "Application or service UUID.", task_uuid: "Scheduled task UUID (not needed for create)." },
    dataDescription: "Request body, same fields as the REST API: name, command, frequency (cron or every_minute, hourly, daily, weekly, monthly, yearly), container, timeout (seconds), use_shell (false runs the command without sh -c, for containers without a shell), enabled.",
  },
};

export const MANAGE_BACKUP: McpToolDefinition = {
  name: "manage_backup",
  title: "Manage Backup",
  description: "Create, update, or delete a backup schedule of a database of the authenticated team, or delete one backup execution. Set data.backup_now=true on create or update to run a backup now (requires deploy ability). Requires write ability. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      create: { method: "POST", path: "databases/{uuid}/backups", ability: "write", description: "create a backup schedule (data: frequency, enabled, save_s3, s3_storage_uuid(s), retention fields, backup_now ...; backup_now needs deploy ability)" },
      update: { method: "PATCH", path: "databases/{uuid}/backups/{scheduled_backup_uuid}", ability: "write", description: "update a backup schedule; data.backup_now=true runs a backup now and needs deploy ability" },
      delete: { method: "DELETE", path: "databases/{uuid}/backups/{scheduled_backup_uuid}", ability: "delete", confirm: true, description: "delete a backup schedule and all its backup files (data.delete_s3=true also deletes S3 copies)" },
      delete_execution: { method: "DELETE", path: "databases/{uuid}/backups/{scheduled_backup_uuid}/executions/{execution_uuid}", ability: "delete", confirm: true, description: "delete one backup execution and its file (data.delete_s3=true also deletes the S3 copy)" },
    },
    pathParams: { uuid: "Database UUID.", scheduled_backup_uuid: "Backup schedule UUID (not needed for create).", execution_uuid: "Backup execution UUID (delete_execution only)." },
    dataDescription: "Request body, same fields as the REST API: frequency, enabled, save_s3, dump_all, backup_now, s3_storage_uuid, s3_storage_uuids, databases_to_backup, database_backup_retention_amount_locally, database_backup_retention_days_locally, database_backup_retention_max_storage_locally, database_backup_retention_amount_s3, database_backup_retention_days_s3, database_backup_retention_max_storage_s3, timeout, missing_backup_notification_days; delete_s3 for deletes.",
  },
};

export const MANAGE_TAGS: McpToolDefinition = {
  name: "manage_tags",
  title: "Manage Tags",
  description: "Create, rename, or delete a tag of the authenticated team, or attach tags to and detach a tag from an application, database, or service. Requires write ability. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      create: { method: "POST", path: "tags", ability: "write", description: "create a team tag (data: name)" },
      update: { method: "PATCH", path: "tags/{tag_uuid}", ability: "write", description: "rename a team tag (data: name)" },
      delete: { method: "DELETE", path: "tags/{tag_uuid}", ability: "delete", confirm: true, description: "delete a team tag and detach it from all resources" },
      attach: { method: "POST", paths: { application: "applications/{uuid}/tags", database: "databases/{uuid}/tags", service: "services/{uuid}/tags" }, ability: "write", description: "attach tags by name, missing team tags are created (data: tag_name or tag_names)" },
      detach: { method: "DELETE", paths: { application: "applications/{uuid}/tags/{tag_uuid}", database: "databases/{uuid}/tags/{tag_uuid}", service: "services/{uuid}/tags/{tag_uuid}" }, ability: "delete", description: "detach a tag from the resource" },
    },
    pathParams: { uuid: "Application, database, or service UUID (attach and detach).", tag_uuid: "Tag UUID (update, delete, detach)." },
    dataDescription: "Request body, same fields as the REST API: name (create, update), tag_name or tag_names (attach).",
  },
};

export const MANAGE_DNS: McpToolDefinition = {
  name: "manage_dns",
  title: "Manage Dns",
  description: "Show, create, replace, or release Cloudflare DNS records for the domains of an application or a service. Records point only to the public addresses of the resource server, and only zones of the team are used. Requires read ability for status, write ability for create/replace, delete ability for release. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      status: { method: "GET", paths: { application: "applications/{uuid}/dns", service: "services/{uuid}/dns" }, ability: "read", description: "DNS providers, managed records, and the default record address for each domain of the resource" },
      create: { method: "POST", paths: { application: "applications/{uuid}/dns", service: "services/{uuid}/dns" }, ability: "write", description: "create the DNS record for a domain (data: hostname, integration_token_uuid when several providers match, address). A conflict returns the record_id and current value: ask the user before replace" },
      replace: { method: "POST", paths: { application: "applications/{uuid}/dns/replace", service: "services/{uuid}/dns/replace" }, ability: "write", confirm: true, description: "overwrite the conflicting record (data: hostname, record_id, current, integration_token_uuid, address)" },
      release: { method: "DELETE", paths: { application: "applications/{uuid}/dns/{hostname}", service: "services/{uuid}/dns/{hostname}" }, ability: "delete", confirm: true, description: "release the record of a hostname the resource no longer uses; Coolify deletes it at Cloudflare only when it created it and nothing else uses it (data: delete_record=false keeps it)" },
    },
    pathParams: { uuid: "Application or service UUID.", hostname: "Hostname of the record (release)." },
    dataDescription: "Request body, same fields as the REST API: hostname, integration_token_uuid, address (create); plus record_id, current (replace); delete_record (release).",
  },
};

export const MANAGE_SECRET_MANAGER: McpToolDefinition = {
  name: "manage_secret_manager",
  title: "Manage Secret Manager",
  description: "Show, set, or remove the secret manager source (Doppler, Infisical, Vault) of an application, service, or database, list the key names of its secrets, and add {{vault.KEY}} reference variables. Secret values are never returned. Requires read ability for get, write ability for changes and keys. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      get: { method: "GET", paths: { application: "applications/{uuid}/secret-manager", service: "services/{uuid}/secret-manager", database: "databases/{uuid}/secret-manager" }, ability: "read", description: "the source and the secret manager tokens of the team that can be linked" },
      set: { method: "PATCH", paths: { application: "applications/{uuid}/secret-manager", service: "services/{uuid}/secret-manager", database: "databases/{uuid}/secret-manager" }, ability: "write", description: "link a token or change the settings (data: integration_token_uuid, settings)" },
      remove: { method: "DELETE", paths: { application: "applications/{uuid}/secret-manager", service: "services/{uuid}/secret-manager", database: "databases/{uuid}/secret-manager" }, ability: "delete", confirm: true, description: "remove the source; existing {{vault.*}} variables then fail the next deployment" },
      keys: { method: "GET", paths: { application: "applications/{uuid}/secret-manager/keys", service: "services/{uuid}/secret-manager/keys", database: "databases/{uuid}/secret-manager/keys" }, ability: "write", description: "key names of the remote secrets" },
      add_reference: { method: "POST", paths: { application: "applications/{uuid}/secret-manager/references", service: "services/{uuid}/secret-manager/references", database: "databases/{uuid}/secret-manager/references" }, ability: "write", description: "add a {{vault.KEY}} variable for one remote key (data: key)" },
      import: { method: "POST", paths: { application: "applications/{uuid}/secret-manager/import", service: "services/{uuid}/secret-manager/import", database: "databases/{uuid}/secret-manager/import" }, ability: "write", description: "add a {{vault.KEY}} variable for every remote key that has no variable yet" },
    },
    pathParams: { uuid: "Application, service, or database UUID." },
    dataDescription: "Request body, same fields as the REST API: integration_token_uuid, settings (set); key (add_reference). Settings: Doppler service account project, config; Infisical project_id, environment, secret_path; Vault mount, path.",
  },
};

export const CONFIG_WRITE_TOOLS: readonly McpToolDefinition[] = [MANAGE_ENV, MANAGE_SHARED_ENV, MANAGE_STORAGE, MANAGE_SCHEDULED_TASK, MANAGE_BACKUP, MANAGE_TAGS, MANAGE_DNS, MANAGE_SECRET_MANAGER];

export const MANAGE_SERVER: McpToolDefinition = {
  name: "manage_server",
  title: "Manage Server",
  description: "Add, update, delete, or validate a server of the authenticated team. Requires write ability, and delete ability for delete; changing proxy_type, deleting with force or delete_from_provider, and validating with install also need deploy. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      create: { method: "POST", path: "servers", ability: "write", description: "add a server (data: ip, private_key_uuid, name, description, port, user, server_role, proxy_type, instant_validate)" },
      update: { method: "PATCH", path: "servers/{uuid}", ability: "write", description: "update a server (data: name, description, ip, port, user, private_key_uuid, server_role, proxy_type, concurrent_builds, dynamic_timeout, deployment_queue_limit, connection_timeout, is_terminal_enabled, server_disk_usage_*, wildcard_domain, server_timezone, backup_compression_cpu_percentage; changing proxy_type needs deploy ability)" },
      delete: { method: "DELETE", path: "servers/{uuid}", ability: "delete", confirm: true, description: "delete a server without resources (the Coolify host cannot be deleted)" },
      validate: { method: "POST", path: "servers/{uuid}/validate", ability: "write", description: "start a server validation (data: install=true also installs Docker and needs deploy ability)" },
    },
    pathParams: { uuid: "Server UUID (not needed for create)." },
    dataDescription: "Request body, same fields as the REST API: name, description, ip, port, user, private_key_uuid, server_role (deployment|build|both), proxy_type, instant_validate, install (validate only).",
  },
};

export const MANAGE_PROXY: McpToolDefinition = {
  name: "manage_proxy",
  title: "Manage Proxy",
  description: "Read or change the proxy of a server of the authenticated team: settings, configuration file, restart. Requires read ability for get, write ability for update (changing proxy_type also needs deploy), deploy ability for set_configuration and restart. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      get: { method: "GET", path: "servers/{uuid}/proxy", ability: "read", description: "proxy type, status, and settings (the configuration file only with read:sensitive)" },
      update: { method: "PATCH", path: "servers/{uuid}/proxy", ability: "write", confirm: true, description: "change proxy settings (data: proxy_type, redirect_enabled, redirect_url, generate_exact_labels, traefik_certificate_resolver; changing proxy_type needs deploy ability)" },
      set_configuration: { method: "PUT", path: "servers/{uuid}/proxy/configuration", ability: "deploy", confirm: true, description: "replace the proxy configuration file (data: configuration, plain or base64)" },
      restart: { method: "POST", path: "servers/{uuid}/proxy/restart", ability: "deploy", confirm: true, description: "restart the proxy; routed apps are briefly unreachable" },
    },
    pathParams: { uuid: "Server UUID." },
    dataDescription: "Request body, same fields as the REST API: proxy_type, redirect_enabled, redirect_url, generate_exact_labels, traefik_certificate_resolver (update); configuration (set_configuration).",
  },
};

export const MANAGE_CLOUDFLARE_TUNNEL: McpToolDefinition = {
  name: "manage_cloudflare_tunnel",
  title: "Manage Cloudflare Tunnel",
  description: "Read the Cloudflare Tunnel settings of a server of the authenticated team, or mark the tunnel as enabled or disabled. These actions do not install or remove cloudflared on the server. Requires read ability for get, write ability for changes. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      get: { method: "GET", path: "servers/{uuid}/cloudflare-tunnel", ability: "read", description: "tunnel settings and the server address" },
      update: { method: "PATCH", path: "servers/{uuid}/cloudflare-tunnel", ability: "write", confirm: true, description: "change the stored setting (data: is_cloudflare_tunnel)" },
      enable: { method: "POST", path: "servers/{uuid}/cloudflare-tunnel/enable", ability: "write", confirm: true, description: "mark the tunnel as enabled after cloudflared was set up by hand" },
      disable: { method: "POST", path: "servers/{uuid}/cloudflare-tunnel/disable", ability: "write", confirm: true, description: "mark the tunnel as disabled and restore the previous server address when known" },
    },
    pathParams: { uuid: "Server UUID." },
    dataDescription: "Request body for update: is_cloudflare_tunnel.",
  },
};

export const DOCKER_CLEANUP: McpToolDefinition = {
  name: "docker_cleanup",
  title: "Docker Cleanup",
  description: "Read or change the Docker cleanup settings of a server of the authenticated team, list recent cleanup runs, or start a cleanup now. Requires read ability for get/executions, write ability for update (turning on delete_unused_volumes also needs deploy), deploy ability for run. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      get: { method: "GET", path: "servers/{uuid}/docker-cleanup", ability: "read", description: "cleanup settings" },
      update: { method: "PATCH", path: "servers/{uuid}/docker-cleanup", ability: "write", description: "change cleanup settings (data: docker_cleanup_frequency, docker_cleanup_threshold, force_docker_cleanup, delete_unused_volumes, delete_unused_networks, disable_application_image_retention; turning on delete_unused_volumes needs deploy ability)" },
      executions: { method: "GET", path: "servers/{uuid}/docker-cleanup/executions", ability: "read", description: "last 20 cleanup runs" },
      run: { method: "POST", path: "servers/{uuid}/docker-cleanup/run", ability: "deploy", confirm: true, description: "start a cleanup now; removes unused images, and volumes/networks when enabled (data: delete_unused_volumes, delete_unused_networks)" },
    },
    pathParams: { uuid: "Server UUID." },
    dataDescription: "Request body, same fields as the REST API: docker_cleanup_frequency, docker_cleanup_threshold, force_docker_cleanup, delete_unused_volumes, delete_unused_networks, disable_application_image_retention.",
  },
};

export const MANAGE_DESTINATION: McpToolDefinition = {
  name: "manage_destination",
  title: "Manage Destination",
  description: "Create a Docker network destination on a server of the authenticated team, rename one, or delete one without resources. Requires write ability. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      create: { method: "POST", path: "servers/{server_uuid}/destinations", ability: "write", description: "create a destination on a server (data: network, name, type standalone|swarm)" },
      update: { method: "PATCH", path: "destinations/{uuid}", ability: "write", description: "rename a destination (data: name)" },
      delete: { method: "DELETE", path: "destinations/{uuid}", ability: "delete", confirm: true, description: "delete a destination without resources and remove its Docker network" },
    },
    pathParams: { server_uuid: "Server UUID (create only).", uuid: "Destination UUID (update and delete)." },
    dataDescription: "Request body, same fields as the REST API: network, name, type (create); name (update).",
  },
};

export const MANAGE_REGISTRY: McpToolDefinition = {
  name: "manage_registry",
  title: "Manage Registry",
  description: "List, add, check, or remove Docker registry logins on a server of the authenticated team. Passwords are never returned. Requires read:sensitive ability for list, deploy ability for create and check, delete ability for delete. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      list: { method: "GET", path: "servers/{uuid}/registries", ability: "read:sensitive", description: "registry logins on the server (registry and username only)" },
      create: { method: "POST", path: "servers/{uuid}/registries", ability: "deploy", description: "log in to a registry on the server (data: registry, username, password)" },
      check: { method: "POST", path: "servers/{uuid}/registries/{registry}/check", ability: "deploy", description: "check that a registry login works" },
      delete: { method: "DELETE", path: "servers/{uuid}/registries/{registry}", ability: "delete", confirm: true, description: "log out of a registry; private image pulls can fail afterwards" },
    },
    pathParams: { uuid: "Server UUID.", registry: "Registry host, for example ghcr.io (check and delete). Hosts with a port are not supported here." },
    dataDescription: "Request body, same fields as the REST API: registry, username, password (create).",
  },
};

export const MANAGE_PRIVATE_KEY: McpToolDefinition = {
  name: "manage_private_key",
  title: "Manage Private Key",
  description: "List, get, add, update, or delete SSH private keys of the authenticated team. The key material is never returned. Requires read ability for list/get, write ability for changes. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      list: { method: "GET", path: "security/keys", ability: "read", description: "private keys of the team (no key material)" },
      get: { method: "GET", path: "security/keys/{uuid}", ability: "read", description: "one private key (no key material)" },
      create: { method: "POST", path: "security/keys", ability: "write", description: "add a private key (data: private_key PEM or base64, name, description)" },
      update: { method: "PATCH", path: "security/keys/{uuid}", ability: "write", description: "update a private key (data: name, description; private_key only to replace the key)" },
      delete: { method: "DELETE", path: "security/keys/{uuid}", ability: "delete", confirm: true, description: "delete a private key that is not in use" },
    },
    pathParams: { uuid: "Private key UUID (get, update, delete)." },
    dataDescription: "Request body, same fields as the REST API: private_key, name, description.",
  },
};

export const MANAGE_S3_STORAGE: McpToolDefinition = {
  name: "manage_s3_storage",
  title: "Manage S3 Storage",
  description: "List, get, add, update, delete, or test backup storages of the authenticated team: S3, SFTP, FTPS, or WebDAV (type, default s3; it cannot change after create). The secret key or password is never returned. Requires read ability for list/get, write ability for changes. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      list: { method: "GET", path: "s3-storages", ability: "read", description: "backup storages of the team" },
      get: { method: "GET", path: "s3-storages/{uuid}", ability: "read", description: "one backup storage (SFTP: private_key_uuid and the pinned sftp_host_key)" },
      create: { method: "POST", path: "s3-storages", ability: "write", description: "add a storage (data: type s3 | sftp | ftps | webdav, name, endpoint, key, secret, description, is_usable; S3 only: bucket, region, use_path_style_endpoint; SFTP only: private_key_uuid instead of secret)" },
      update: { method: "PATCH", path: "s3-storages/{uuid}", ability: "write", description: "update a storage (data: same fields as create except type, all optional; only the fields of the storage type)" },
      delete: { method: "DELETE", path: "s3-storages/{uuid}", ability: "delete", confirm: true, description: "delete a storage" },
      validate: { method: "POST", path: "s3-storages/{uuid}/validate", ability: "write", description: "test the connection and save the result (SFTP: the first success pins the host key)" },
    },
    pathParams: { uuid: "Storage UUID (not needed for list and create)." },
    dataDescription: "Request body, same fields as the REST API: type (s3, sftp, ftps, webdav; create only, default s3), name, description, endpoint, key, secret, is_usable. S3 only: bucket, region, use_path_style_endpoint. SFTP only: private_key_uuid (a private key of the team, instead of the password). Endpoint: S3 URL; sftp://host:port/directory; ftps://host:port/directory; WebDAV https URL of the backup directory. key is the access key (S3) or the username; secret is the secret key (S3) or the password.",
  },
};

export const MANAGE_GIT_SOURCE: McpToolDefinition = {
  name: "manage_git_source",
  title: "Manage Git Source",
  description: "List, add, update, or delete GitHub apps (resource=github) and GitLab apps (resource=gitlab) of the authenticated team. Gitea apps (resource=gitea) can only be listed; add and connect them in the UI. Secrets and keys are never returned. Requires read ability for list, write ability for changes. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      list: { method: "GET", paths: { github: "github-apps", gitlab: "gitlab-apps", gitea: "gitea-apps" }, ability: "read", description: "git apps of the team and system-wide apps" },
      create: { method: "POST", paths: { github: "github-apps", gitlab: "gitlab-apps" }, ability: "write", description: "add a git app (github data: name, html_url, api_url, app_id, installation_id, client_id, client_secret, webhook_secret, private_key_uuid, organization, custom_user, custom_port; gitlab data: name, html_url, api_url, group_name, client_id, client_secret, webhook_token, redirect_uri, custom_user, custom_port)" },
      update: { method: "PATCH", paths: { github: "github-apps/{source_id}", gitlab: "gitlab-apps/{source_id}" }, ability: "write", description: "update a git app of the team (data: same fields as create, all optional)" },
      delete: { method: "DELETE", paths: { github: "github-apps/{source_id}", gitlab: "gitlab-apps/{source_id}" }, ability: "delete", confirm: true, description: "delete a git app of the team that no application uses" },
    },
    pathParams: { source_id: "Numeric id of the git app, from the list action (update and delete)." },
    dataDescription: "Request body, same fields as the REST API for GitHub or GitLab apps.",
  },
};

export const MANAGE_INTEGRATION_TOKENS: McpToolDefinition = {
  name: "manage_integration_tokens",
  title: "Manage Integration Tokens",
  description: "List, get, add, update, or delete integration tokens (Cloudflare DNS/Tunnel, Doppler, Infisical, Vault) of the authenticated team, list the DNS zones of its Cloudflare tokens, or read the zones of a Cloudflare token again. The token secret is never returned. Requires admin or owner, read ability for list/get/zones, write ability for changes. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      list: { method: "GET", path: "security/integration-tokens", ability: "read", description: "integration tokens of the team" },
      get: { method: "GET", path: "security/integration-tokens/{uuid}", ability: "read", description: "one integration token" },
      zones: { method: "GET", path: "dns/zones", ability: "read", description: "DNS zones that the Cloudflare tokens of the team can access" },
      create: { method: "POST", path: "security/integration-tokens", ability: "write", description: "add a token after the provider accepts it (data: provider cloudflare|doppler|infisical|vault, name, token; Cloudflare: capabilities [dns, tunnel], automatic_dns, proxied_dns; secret managers: metadata)" },
      update: { method: "PATCH", path: "security/integration-tokens/{uuid}", ability: "write", description: "rename, rotate the secret, or change settings; omitted fields keep their value (data: name, token, capabilities, automatic_dns, proxied_dns, metadata)" },
      sync_zones: { method: "POST", path: "security/integration-tokens/{uuid}/sync-zones", ability: "write", description: "read the zones of a Cloudflare token again" },
      delete: { method: "DELETE", path: "security/integration-tokens/{uuid}", ability: "delete", confirm: true, description: "delete a token that no resource uses and that manages no DNS records" },
    },
    pathParams: { uuid: "Integration token UUID (get, update, sync_zones, delete)." },
    dataDescription: "Request body for create and update, same fields as the REST API: provider, name, token, capabilities, automatic_dns, proxied_dns, metadata.",
  },
};

export const CLOUD_PROVIDER: McpToolDefinition = {
  name: "cloud_provider",
  title: "Cloud Provider",
  description: "Manage cloud provider API tokens of the authenticated team (Hetzner, DigitalOcean, Vultr, Hostinger), read provider catalogs, and provision new paid servers. Provider tokens are never returned. Requires read ability for list_tokens/get_token/catalog, write ability for the rest (provision_server with a cloud-init or post-install script or extra SSH keys also needs deploy). Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE_OPEN_WORLD,
  kind: "rest_action",
  rest: {
    actions: {
      list_tokens: { method: "GET", path: "cloud-tokens", ability: "read", description: "cloud provider tokens of the team (no token values)" },
      get_token: { method: "GET", path: "cloud-tokens/{uuid}", ability: "read", description: "one cloud provider token (no token value)" },
      create_token: { method: "POST", path: "cloud-tokens", ability: "write", description: "add a provider token; it is checked with the provider first (data: provider hetzner|digitalocean|vultr|hostinger, token, name)" },
      update_token: { method: "PATCH", path: "cloud-tokens/{uuid}", ability: "write", description: "rename a provider token (data: name)" },
      delete_token: { method: "DELETE", path: "cloud-tokens/{uuid}", ability: "delete", confirm: true, description: "delete a provider token that no server uses" },
      validate_token: { method: "POST", path: "cloud-tokens/{uuid}/validate", ability: "write", description: "check a stored provider token with the provider" },
      catalog: { method: "GET", paths: { hetzner_locations: "hetzner/locations", hetzner_server_types: "hetzner/server-types", hetzner_images: "hetzner/images", hetzner_ssh_keys: "hetzner/ssh-keys", hetzner_firewalls: "hetzner/firewalls", hetzner_networks: "hetzner/networks", digitalocean_regions: "digitalocean/regions", digitalocean_sizes: "digitalocean/sizes", digitalocean_images: "digitalocean/images", digitalocean_ssh_keys: "digitalocean/ssh-keys", vultr_regions: "vultr/regions", vultr_plans: "vultr/plans", vultr_os: "vultr/os", vultr_ssh_keys: "vultr/ssh-keys", hostinger_data_centers: "hostinger/data-centers", hostinger_catalog: "hostinger/catalog", hostinger_templates: "hostinger/templates", hostinger_ssh_keys: "hostinger/ssh-keys", hostinger_post_install_scripts: "hostinger/post-install-scripts" }, ability: "read", description: "read a provider catalog; resource is <provider>_<catalog>, for example hetzner_locations (data: cloud_provider_token_uuid)" },
      provision_server: { method: "POST", paths: { hetzner: "servers/hetzner", digitalocean: "servers/digitalocean", vultr: "servers/vultr", hostinger: "servers/hostinger" }, ability: "write", confirm: true, description: "create a new paid server at the provider and add it to Coolify; resource is the provider (data: cloud_provider_token_uuid, private_key_uuid, name, and the provider fields, for example location, server_type, image for hetzner; a cloud-init or post-install script or extra SSH keys need deploy ability)" },
    },
    pathParams: { uuid: "Cloud provider token UUID (get_token, update_token, delete_token, validate_token)." },
    dataDescription: "Request body or catalog query, same fields as the REST API. Catalogs and provision_server need cloud_provider_token_uuid.",
  },
};

export const MANAGE_NOTIFICATIONS: McpToolDefinition = {
  name: "manage_notifications",
  title: "Manage Notifications",
  description: "Read or change the notification settings of the authenticated team per channel (resource: email, discord, slack, telegram, pushover, webhook). Webhook URLs, tokens, and passwords are never returned. Requires read ability for get, write ability for update. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE_IDEMPOTENT,
  kind: "rest_action",
  rest: {
    actions: {
      get: { method: "GET", paths: { email: "notifications/email", discord: "notifications/discord", slack: "notifications/slack", telegram: "notifications/telegram", pushover: "notifications/pushover", webhook: "notifications/webhook" }, ability: "read", description: "settings of one channel" },
      update: { method: "PATCH", paths: { email: "notifications/email", discord: "notifications/discord", slack: "notifications/slack", telegram: "notifications/telegram", pushover: "notifications/pushover", webhook: "notifications/webhook" }, ability: "write", description: "change settings of one channel (data: fields of that channel, for example discord_enabled, discord_webhook_url, deployment_failure_discord_notifications)" },
    },
    pathParams: {},
    dataDescription: "Request body, same fields as the REST API for the channel (for example smtp_*, resend_*, *_enabled, *_webhook_url, telegram_token, telegram_chat_id, pushover_user_key, pushover_api_token, and the per-event *_notifications flags).",
  },
};

export const MANAGE_IMAGE_SCANNING: McpToolDefinition = {
  name: "manage_image_scanning",
  title: "Manage Image Scanning",
  description: "Read or change image vulnerability scanning of a server of the authenticated team, or the team default for new servers. Requires read ability for get_server, write ability for update_server and update_team. Needs a team admin or owner. Turn scanning of one application on or off with manage_application update (is_image_scan_enabled). Read the results with get_vulnerabilities. Same validation and permissions as the REST API.",
  annotations: WRITE,
  kind: "rest_action",
  rest: {
    actions: {
      get_server: { method: "GET", path: "servers/{uuid}/image-scanning", ability: "read", description: "whether the server scans, and the scanner state on the server" },
      update_server: { method: "PATCH", path: "servers/{uuid}/image-scanning", ability: "write", description: "turn scanning of the server on or off (data: is_image_scan_enabled); turning it on gets the scanner on the server" },
      update_team: { method: "PATCH", path: "team", ability: "write", description: "turn scanning on or off for servers added to the team from now on (data: scan_images_on_new_servers)" },
    },
    pathParams: { uuid: "Server UUID (get_server and update_server)." },
    dataDescription: "Request body: is_image_scan_enabled (update_server), scan_images_on_new_servers (update_team).",
  },
};

export const INFRASTRUCTURE_WRITE_TOOLS: readonly McpToolDefinition[] = [MANAGE_SERVER, MANAGE_PROXY, MANAGE_CLOUDFLARE_TUNNEL, DOCKER_CLEANUP, MANAGE_DESTINATION, MANAGE_REGISTRY, MANAGE_PRIVATE_KEY, MANAGE_S3_STORAGE, MANAGE_GIT_SOURCE, MANAGE_INTEGRATION_TOKENS, CLOUD_PROVIDER, MANAGE_NOTIFICATIONS, MANAGE_IMAGE_SCANNING];

