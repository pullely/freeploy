<?php
// DP-241: what Coolify's AuditEvent::attributesFor() (coollabsio/coolify@91b7e3e, Apache-2.0) makes of an audit
// line — nothing here is a port. Prints goldens.json:
//
//   php emit.php <coolify root with vendor/ and a .env> > goldens.json
//
// Each case is an event name and the context a Livewire component or API controller passes to auditLog(); the
// golden is the row's source, resource_type, action, level, resource_uuid, resource_name, description and
// metadata (redacted), as AuditEvent::attributesFor() builds them with no signed-in user (the actor and the
// request are Freeploy's own and are not compared).

use App\Models\AuditEvent;
use Illuminate\Support\Facades\Artisan;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'CACHE_DRIVER' => 'array', 'CACHE_STORE' => 'array', 'QUEUE_CONNECTION' => 'sync', 'SESSION_DRIVER' => 'array'] as $key => $value) {
    putenv("$key=$value");
    $_ENV[$key] = $_SERVER[$key] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
Artisan::call('migrate', ['--force' => true]);

$app1 = ['application_uuid' => 'app0000000000000000000001', 'application_name' => 'fixture-app'];
$cases = [
    ['ui.application.created', $app1],
    ['ui.application.updated', $app1],
    ['ui.application.deleted', $app1],
    ['ui.application.stopped', $app1],
    ['ui.standalone_postgresql.created', ['standalone_postgresql_uuid' => 'db00000000000000000000001', 'standalone_postgresql_name' => 'pg']],
    ['ui.standalone_redis.deleted', ['standalone_redis_uuid' => 'db00000000000000000000002', 'standalone_redis_name' => null]],
    ['ui.service.updated', ['service_uuid' => 'svc000000000000000000001', 'service_name' => 'plausible']],
    ['ui.server.created', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['ui.private_key.rotation_started', ['private_key_uuid' => 'key000000000000000000001', 'private_key_name' => 'deploy key']],
    ['ui.project.deleted', ['project_uuid' => 'prj000000000000000000001', 'project_name' => 'Fixture Project']],
    ['ui.environment.created', ['environment_uuid' => 'env000000000000000000001', 'environment_name' => 'staging']],
    ['ui.cloud_token.validated', ['cloud_token_uuid' => 'tok000000000000000000001', 'cloud_token_name' => 'Hetzner', 'provider' => 'hetzner', 'valid' => true]],
    ['api.application.deployed', $app1 + ['deployment_uuid' => 'dpl0000000000000000000001', 'force_rebuild' => false, 'instant_deploy' => true]],
    ['api.application.restarted', $app1 + ['deployment_uuid' => 'dpl0000000000000000000002']],
    ['api.database.started', ['database_uuid' => 'db00000000000000000000001', 'database_name' => 'pg', 'database_type' => 'standalone-postgresql']],
    ['api.service.deployed', ['service_uuid' => 'svc000000000000000000001', 'service_name' => 'plausible']],
    ['api.server.validated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['api.private_key.deleted', ['private_key_uuid' => 'key000000000000000000001', 'private_key_name' => 'deploy key']],
    ['api.project.environment_created', ['project_uuid' => 'prj000000000000000000001', 'project_name' => 'Fixture Project', 'environment_uuid' => 'env000000000000000000001']],
    ['api.project.environment_deleted', ['project_uuid' => 'prj000000000000000000001', 'project_name' => null, 'environment' => 'staging']],
    ['api.deployment.cancelled', ['deployment_uuid' => 'dpl0000000000000000000003']],
    ['api.cloud_token.created', ['cloud_token_uuid' => 'tok000000000000000000001', 'cloud_token_name' => 'Hetzner', 'provider' => 'hetzner']],
    ['ui.notifications.email.updated', ['changed_fields' => ['smtp_host', 'smtp_servers']]],
    ['notifications.discord.auto_disabled', ['reason' => 'Discord returned HTTP 404 (Not Found).']],
    // Redaction and the context's own resource, action and description.
    ['api.server.updated', ['server_uuid' => 'srv1', 'server_name' => 'n', 'password' => 'hunter2', 'api_token' => 'x', 'git_full_url' => 'https://u:p@example.com/r.git', 'url' => 'https://user:secret@example.com/path?q=1', 'nested' => ['smtp_password' => 'p', 'token_name' => 'kept', 'list' => ['a', 'b']]]],
    ['ui.dns_record.created', ['resource' => 'application', 'application_uuid' => 'app1', 'application_name' => 'web', 'hostname' => 'app.example.com']],
    ['api.thing.done', ['action' => 'custom_action', 'audit_description' => 'Something happened', 'other_uuid' => 'o1', 'other_name' => 'Other']],
    ['system', []],
    // DP-252: the lines of the other pages and endpoints, with the context their controller or component passes.
    ['api.application.env_created', ['application_uuid' => 'app0000000000000000000001', 'env_uuid' => 'env0000000000000000000009', 'env_key' => 'DATABASE_URL', 'is_preview' => false]],
    ['api.application.env_updated', ['application_uuid' => 'app0000000000000000000001', 'env_uuid' => 'env0000000000000000000009', 'env_key' => 'DATABASE_URL', 'is_preview' => true]],
    ['api.application.env_bulk_upserted', ['application_uuid' => 'app0000000000000000000001', 'env_count' => 3]],
    ['api.application.env_deleted', ['application_uuid' => 'app0000000000000000000001', 'env_uuid' => 'env0000000000000000000009', 'env_key' => 'DATABASE_URL']],
    ['api.database.env_created', ['database_uuid' => 'db00000000000000000000001', 'env_uuid' => 'env0000000000000000000009', 'env_key' => 'PGTZ']],
    ['api.service.env_deleted', ['service_uuid' => 'svc000000000000000000001', 'env_uuid' => 'env0000000000000000000009', 'env_key' => 'SERVICE_FQDN']],
    ['api.application.storage_created', ['application_uuid' => 'app0000000000000000000001', 'storage_uuid' => 'vol0000000000000000000001', 'storage_id' => 7, 'storage_type' => 'persistent', 'mount_path' => '/data']],
    ['api.database.storage_updated', ['database_uuid' => 'db00000000000000000000001', 'storage_uuid' => 'vol0000000000000000000001', 'storage_id' => 7, 'storage_type' => 'file', 'mount_path' => '/etc/conf']],
    ['api.service.storage_deleted', ['service_uuid' => 'svc000000000000000000001', 'storage_uuid' => 'vol0000000000000000000001', 'storage_type' => 'persistent', 'mount_path' => '/data']],
    ['api.volume_backup.schedule_set', ['resource_type' => 'application', 'resource_uuid' => 'app0000000000000000000001', 'storage_uuid' => 'vol0000000000000000000001', 'backup_uuid' => 'vbk0000000000000000000001']],
    ['api.volume_backup.run', ['resource_type' => 'service', 'resource_uuid' => 'svc000000000000000000001', 'storage_uuid' => 'vol0000000000000000000001', 'backup_uuid' => 'vbk0000000000000000000001']],
    ['api.scheduled_task.created', ['task_uuid' => 'tsk0000000000000000000001', 'task_name' => 'nightly', 'resource_type' => 'application', 'resource_uuid' => 'app0000000000000000000001']],
    ['api.scheduled_task.executed', ['task_uuid' => 'tsk0000000000000000000001', 'task_name' => 'nightly', 'resource_type' => 'service', 'resource_uuid' => 'svc000000000000000000001']],
    ['api.application.preview_updated', ['application_uuid' => 'app0000000000000000000001', 'pull_request_id' => 12, 'changed_fields' => ['domains']]],
    ['api.application.preview_deleted', ['application_uuid' => 'app0000000000000000000001', 'pull_request_id' => 12]],
    ['api.database.backup_created', ['database_uuid' => 'db00000000000000000000001', 'backup_uuid' => 'bkp0000000000000000000001', 'frequency' => 'daily', 'save_s3' => true, 'backup_now' => false]],
    ['api.database.backup_updated', ['backup_uuid' => 'bkp0000000000000000000001', 'backup_now' => true]],
    ['api.database.backup_deleted', ['database_uuid' => 'db00000000000000000000001', 'backup_uuid' => 'bkp0000000000000000000001', 'delete_s3' => false]],
    ['api.tag.created', ['tag_uuid' => 'tag0000000000000000000001', 'tag_name' => 'production']],
    ['api.tag.deleted', ['tag_uuid' => 'tag0000000000000000000001', 'tag_name' => 'production']],
    ['api.shared_env.updated', ['env_id' => 4, 'env_key' => 'API_URL', 'type' => 'project']],
    ['api.destination.created', ['destination_uuid' => 'dst0000000000000000000001', 'destination_name' => 'net', 'destination_type' => 'standalone', 'server_uuid' => 'srv000000000000000000001']],
    ['api.destination.deleted', ['destination_uuid' => 'dst0000000000000000000001', 'destination_name' => 'net', 'destination_type' => 'swarm']],
    ['api.s3_storage.validated', ['s3_storage_uuid' => 's3s0000000000000000000001', 's3_storage_name' => 'backups', 'valid' => false]],
    ['api.server.proxy.updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['api.server.proxy.restarted', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['api.server.sentinel.updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['api.server.docker_cleanup.run', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'delete_unused_volumes' => true, 'delete_unused_networks' => false]],
    ['api.server.log_drains.updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['api.server.cloudflare_tunnel.enabled', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['ui.server.packages_update_requested', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'packages' => ['curl', 'openssl']]],
    ['ui.server.reboot_requested', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'result' => 'started']],
    ['ui.server.patch_settings_updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['ui.server.auto_security_updates_updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'enabled' => true, 'time' => '04:30', 'result' => 'success']],
    ['api.auth.policy_denied', ['reason' => 'This action is unauthorized.', 'route' => 'api/v1/applications/app0000000000000000000001']],
    // DP-254: the scan gate's Deploy anyway (DeploymentImageScan::logGateBypass()).
    ['ui.application.image_scan_gate_bypassed', ['application_uuid' => 'app0000000000000000000001', 'deployment_uuid' => 'dpl0000000000000000000004', 'user_id' => 'usr_1', 'actor_id' => 'usr_1', 'actor_name' => null, 'actor_email' => 'dev@example.com']],
    // DP-269: GithubRunners' lines (auditContext() without team_id: the line's org is Freeploy's).
    ['ui.server.github_runners.created', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'github_app_uuid' => 'gha000000000000000000001', 'github_app_name' => 'acme-runners', 'changed_fields' => ['github_app_id', 'labels', 'max_runners', 'docker_mode', 'runner_image', 'cpu_limit', 'memory_limit', 'capacity_wait_timeout', 'idle_timeout', 'job_timeout', 'is_dedicated', 'allow_pull_requests']]],
    ['ui.server.github_runners.updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'github_app_uuid' => 'gha000000000000000000001', 'github_app_name' => 'acme-runners', 'changed_fields' => ['labels', 'max_runners']]],
    ['ui.server.github_runners.enabled', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['ui.server.github_runners.disabled', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    // DP-267: the console's own lines of the proxy, Cloudflare Tunnel, Sentinel, Docker cleanup and S3 pages.
    ['ui.proxy.started', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['ui.proxy.restarted', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['ui.proxy.stopped', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'force' => true]],
    ['ui.server.cloudflare_tunnel.enabled', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['ui.server.cloudflare_tunnel.disabled', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['ui.server.sentinel.restarted', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['ui.server.sentinel.token_regenerated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['ui.server.sentinel.defaults_restored', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
    ['ui.server.docker_cleanup_started', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'delete_unused_volumes' => true, 'delete_unused_networks' => false]],
    ['ui.s3_storage.created', ['s3_storage_uuid' => 's3s000000000000000000001', 's3_storage_name' => 'backups', 'changed_fields' => []]],
    ['ui.s3_storage.deleted', ['s3_storage_uuid' => 's3s000000000000000000001', 's3_storage_name' => 'backups', 'changed_fields' => []]],
    // DP-272: Auditable's model lines (recordAuditMutation()'s context; the changes are AuditEvent's own column).
    ['ui.application.updated', ['application_uuid' => 'app0000000000000000000001', 'application_name' => 'fixture-app', 'changed_fields' => ['name', 'fqdn'], 'audit_changes' => ['name' => ['old' => 'a', 'new' => 'b']]]],
    ['ui.s3_storage.updated', ['s3_storage_uuid' => 's3s000000000000000000001', 's3_storage_name' => 'backups', 'changed_fields' => ['bucket']]],
    ['ui.environment_variable.created', ['environment_variable_uuid' => 'env0000000000000000000009', 'environment_variable_name' => 'DATABASE_URL', 'changed_fields' => []]],
    ['ui.environment_variable.updated', ['environment_variable_uuid' => 'env0000000000000000000009', 'environment_variable_name' => 'DATABASE_URL', 'changed_fields' => ['is_literal']]],
    ['ui.environment_variable.deleted', ['environment_variable_uuid' => 'env0000000000000000000009', 'environment_variable_name' => 'DATABASE_URL', 'changed_fields' => []]],
    ['ui.shared_environment_variable.updated', ['shared_environment_variable_uuid' => null, 'shared_environment_variable_name' => 'API_URL', 'changed_fields' => ['comment']]],
    ['ui.shared_environment_variable.deleted', ['shared_environment_variable_uuid' => null, 'shared_environment_variable_name' => 'API_URL', 'changed_fields' => []]],
    ['ui.tag.deleted', ['tag_uuid' => 'tag0000000000000000000001', 'tag_name' => 'production', 'changed_fields' => []]],
    ['ui.github_app.created', ['github_app_uuid' => 'gha000000000000000000001', 'github_app_name' => 'acme-app', 'changed_fields' => []]],
    ['ui.github_app.updated', ['github_app_uuid' => 'gha000000000000000000001', 'github_app_name' => 'acme-app', 'changed_fields' => ['organization']]],
    ['ui.gitlab_app.deleted', ['gitlab_app_uuid' => 'glb000000000000000000001', 'gitlab_app_name' => 'gitlab', 'changed_fields' => []]],
    ['ui.gitea_app.updated', ['gitea_app_uuid' => 'gte000000000000000000001', 'gitea_app_name' => 'forgejo', 'changed_fields' => ['html_url']]],
    // DP-317: the lines components write themselves (without team_id: the line's org is Freeploy's), and the model
    // lines of a created tag and shared variable.
    ['ui.server.docker_cleanup.updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'changed_fields' => ['docker_cleanup_frequency', 'delete_unused_volumes']]],
    ['ui.server.sentinel.updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'changed_fields' => ['is_metrics_enabled', 'sentinel_token', 'sentinel_custom_url', 'is_sentinel_debug_enabled']]],
    ['ui.tag.created', ['tag_uuid' => 'tag0000000000000000000001', 'tag_name' => 'production', 'changed_fields' => []]],
    ['ui.shared_environment_variable.created', ['shared_environment_variable_uuid' => null, 'shared_environment_variable_name' => 'API_URL', 'changed_fields' => []]],
    ['ui.application.preview_created', ['application_uuid' => 'app0000000000000000000001', 'application_name' => 'fixture-app', 'pull_request_id' => 12]],
    ['ui.application.preview_updated', ['application_uuid' => 'app0000000000000000000001', 'application_name' => 'fixture-app', 'pull_request_id' => 12, 'changed_fields' => ['docker_registry_image_tag']]],
    ['ui.application.preview_stopped', ['application_uuid' => 'app0000000000000000000001', 'application_name' => 'fixture-app', 'pull_request_id' => 12]],
    ['ui.application.preview_deleted', ['application_uuid' => 'app0000000000000000000001', 'application_name' => 'fixture-app', 'pull_request_id' => 12]],
    // DP-340: the lines an action writes while it runs (its `result: failed`), and the API middleware's token denials
    // (without team_id: the line's org is the team).
    ['ui.server.reboot_requested', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'result' => 'failed', 'error' => 'RuntimeException']],
    ['ui.server.auto_security_updates_updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'enabled' => true, 'time' => '04:30', 'package_manager' => 'apt', 'result' => 'failed', 'error' => 'RuntimeException']],
    ['ui.server.auto_security_updates_updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'enabled' => true, 'time' => '05:00', 'package_manager' => 'apt', 'result' => 'success']],
    ['ui.server.ssh_key_removed', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'private_key_uuid' => 'key000000000000000000001', 'result' => 'removed']],
    ['ui.server.ssh_key_removed', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'private_key_uuid' => 'key000000000000000000001', 'result' => 'failed']],
    ['api.server.ssh_key_removed', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'private_key_uuid' => 'key000000000000000000001', 'result' => 'kept_for_other_server']],
    ['api.server.ssh_key_removed', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'private_key_uuid' => 'key000000000000000000001', 'result' => 'failed']],
    ['api.auth.ability_denied', ['required_abilities' => ['write'], 'token_id' => 4, 'reason' => 'Invalid ability provided.']],
    ['api.auth.token_exceeds_access', ['token_id' => 6, 'abilities' => ['write']]],
    ['api.auth.unauthenticated', ['reason' => 'Unauthenticated.', 'guards' => ['sanctum']]],
    ['ui.database.backup_schedule_created', ['database_uuid' => 'db00000000000000000000001', 'database_name' => 'pg', 'backup_uuid' => 'bkp0000000000000000000001', 'frequency' => 'daily', 'save_s3' => false]],
    ['ui.database.backup_schedule_updated', ['database_uuid' => 'db00000000000000000000001', 'database_name' => 'pg', 'backup_uuid' => 'bkp0000000000000000000001', 'changed_fields' => ['frequency', 's3_storages']]],
    ['ui.database.backup_started', ['database_uuid' => 'db00000000000000000000001', 'database_name' => 'pg', 'backup_uuid' => 'bkp0000000000000000000001']],
    ['ui.database.backup_schedule_deleted', ['database_uuid' => 'db00000000000000000000001', 'database_name' => 'pg', 'backup_uuid' => 'bkp0000000000000000000001']],
    ['ui.volume_backup.schedule_set', ['resource_type' => 'application', 'resource_uuid' => 'app0000000000000000000001', 'resource_name' => 'fixture-app', 'storage_uuid' => 'vol0000000000000000000001', 'backup_uuid' => 'vbk0000000000000000000001', 'created' => true]],
    ['ui.volume_backup.schedule_set', ['resource_type' => 'service', 'resource_uuid' => 'svc000000000000000000001', 'resource_name' => 'fixture-svc', 'storage_uuid' => 'vol0000000000000000000001', 'backup_uuid' => 'vbk0000000000000000000001', 'created' => false, 'changed_fields' => ['enabled', 's3_storages']]],
    ['ui.volume_backup.schedule_deleted', ['resource_type' => 'application', 'resource_uuid' => 'app0000000000000000000001', 'resource_name' => 'fixture-app', 'storage_uuid' => 'vol0000000000000000000001', 'backup_uuid' => 'vbk0000000000000000000001', 'delete_local_archives' => true, 'delete_s3_archives' => false]],
    ['ui.volume_backup.started', ['resource_uuid' => 'app0000000000000000000001', 'resource_name' => 'fixture-app', 'backup_uuid' => 'vbk0000000000000000000001']],
    ['ui.volume_backup.recovery_retried', ['resource_uuid' => 'svc000000000000000000001', 'backup_uuid' => 'vbk0000000000000000000001', 'execution_uuid' => 'vbx0000000000000000000001']],
    // DP-328: the API's updated lines with their changed fields (the controllers' context without team_id), a service
    // database's backup lines, the tags and shared variables created several at a time, and Update image's line.
    ['api.application.updated', ['application_uuid' => 'app0000000000000000000001', 'application_name' => 'fixture-app', 'changed_fields' => ['name', 'is_static']]],
    ['api.database.updated', ['database_uuid' => 'db00000000000000000000001', 'database_name' => 'pg', 'database_type' => 'standalone-postgresql', 'changed_fields' => ['name', 'postgres_conf', 'health_check_enabled', 'is_log_drain_enabled']]],
    ['api.service.updated', ['service_uuid' => 'svc000000000000000000001', 'service_name' => 'plausible', 'changed_fields' => ['name', 'docker_compose_raw']]],
    ['api.server.updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'changed_fields' => ['name', 'port', 'concurrent_builds']]],
    ['api.private_key.updated', ['private_key_uuid' => 'key000000000000000000001', 'private_key_name' => 'deploy key', 'changed_fields' => ['name', 'private_key']]],
    ['api.cloud_token.updated', ['cloud_token_uuid' => 'tok000000000000000000001', 'cloud_token_name' => 'Hetzner', 'provider' => 'hetzner', 'changed_fields' => ['name']]],
    ['api.s3_storage.updated', ['s3_storage_uuid' => 's3s0000000000000000000001', 's3_storage_name' => 'backups', 'changed_fields' => ['name', 'bucket', 'secret']]],
    ['api.server.proxy.updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'changed_fields' => ['redirect_enabled', 'redirect_url']]],
    ['api.server.sentinel.updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'changed_fields' => ['is_metrics_enabled', 'sentinel_metrics_history_days']]],
    ['api.server.docker_cleanup.updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'changed_fields' => ['docker_cleanup_frequency', 'delete_unused_volumes']]],
    ['api.server.log_drains.updated', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'changed_fields' => ['is_logdrain_axiom_enabled', 'logdrain_axiom_api_key']]],
    ['api.database.backup_updated', ['backup_uuid' => 'bkp0000000000000000000001', 'changed_fields' => ['enabled', 'frequency'], 'backup_now' => false]],
    ['ui.database.backup_schedule_created', ['database_uuid' => 'sdb000000000000000000001', 'database_name' => 'postgresql', 'backup_uuid' => 'bkp0000000000000000000002', 'frequency' => 'daily', 'save_s3' => false]],
    ['ui.database.backup_schedule_updated', ['database_uuid' => 'sdb000000000000000000001', 'database_name' => 'postgresql', 'backup_uuid' => 'bkp0000000000000000000002', 'changed_fields' => ['enabled']]],
    ['ui.database.backup_started', ['database_uuid' => 'sdb000000000000000000001', 'database_name' => 'postgresql', 'backup_uuid' => 'bkp0000000000000000000002']],
    ['ui.database.backup_schedule_deleted', ['database_uuid' => 'sdb000000000000000000001', 'database_name' => 'postgresql', 'backup_uuid' => 'bkp0000000000000000000002']],
    ['ui.tag.created', ['tag_uuid' => 'tag0000000000000000000002', 'tag_name' => 'staging', 'changed_fields' => []]],
    ['ui.tag.created', ['tag_uuid' => 'tag0000000000000000000003', 'tag_name' => 'web', 'changed_fields' => []]],
    ['ui.shared_environment_variable.created', ['shared_environment_variable_uuid' => null, 'shared_environment_variable_name' => 'API_URL', 'changed_fields' => []]],
    ['ui.shared_environment_variable.created', ['shared_environment_variable_uuid' => null, 'shared_environment_variable_name' => 'LOG_LEVEL', 'changed_fields' => []]],
    ['ui.image_scan.image_updated', ['resource_type' => 'App\Models\Application', 'resource_uuid' => 'app0000000000000000000001', 'resource_name' => 'fixture-app', 'updated_uuids' => ['app0000000000000000000001'], 'old_ref' => 'nginx:1.27.3-alpine', 'new_ref' => 'nginx:1.27.4-alpine', 'kind' => 'patch', 'user_id' => 'usr_1', 'actor_id' => 'usr_1', 'actor_name' => null, 'actor_email' => 'dev@example.com']],
    ['ui.image_scan.image_updated', ['resource_type' => 'App\Models\Service', 'resource_uuid' => 'svc000000000000000000001', 'resource_name' => 'n8n', 'updated_uuids' => ['sap000000000000000000001', 'sap000000000000000000002'], 'old_ref' => 'n8nio/n8n:2.10.3', 'new_ref' => 'n8nio/n8n:2.10.4', 'kind' => 'patch', 'changes' => [['old_ref' => 'n8nio/n8n:2.10.3', 'new_ref' => 'n8nio/n8n:2.10.4', 'kind' => 'patch'], ['old_ref' => 'n8nio/runners:2.10.3', 'new_ref' => 'n8nio/runners:2.10.4', 'kind' => 'patch']], 'user_id' => 'usr_1', 'actor_id' => 'usr_1', 'actor_name' => null, 'actor_email' => 'dev@example.com']],
    ['ui.server.cloudflare_tunnel.configuration_started', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server', 'ssh_domain' => 'ssh.example.com']],
    ['ui.server.cloudflare_tunnel.update_started', ['server_uuid' => 'srv000000000000000000001', 'server_name' => 'my-server']],
];

$attributesFor = new ReflectionMethod(AuditEvent::class, 'attributesFor');
$out = [];
foreach ($cases as [$event, $context]) {
    $a = $attributesFor->invoke(null, $event, $context, null, 'info');
    $out[] = [
        'event' => $event,
        'context' => $context,
        'source' => $a['source'],
        'resource_type' => $a['resource_type'],
        'action' => $a['action'],
        'level' => $a['level'],
        'resource_uuid' => $a['resource_uuid'],
        'resource_name' => $a['resource_name'],
        'description' => $a['description'],
        'metadata' => $a['metadata'],
    ];
}
echo json_encode(['cases' => $out], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
