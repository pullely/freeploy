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
