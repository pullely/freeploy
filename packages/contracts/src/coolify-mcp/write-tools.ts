// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ManageProject,CreateApplication,ManageApplication,ManagePreview,
// CreateDatabase,ManageDatabase,CreateService,ManageService}.php (Apache-2.0), modified.
//
// freeploy-mcp-server MC3: the RestActionTools that change the team's resources. Each is its class's declarations —
// name, title, description, annotations, actions(), pathParams(), dataDescription() — as Coolify's own classes give
// them (dumped from the classes, and checked against fixtures/mcp/goldens.json); api-edge runs them through the REST
// bridge (apps/api-edge/src/mcp/tools/rest-action.ts), which is RestActionTool::handle().
import type { McpToolDefinition } from "./tools.js";

/** #[IsReadOnly(false)] #[IsDestructive] */
const DESTRUCTIVE = [["readOnlyHint", false], ["destructiveHint", true]] as const;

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

