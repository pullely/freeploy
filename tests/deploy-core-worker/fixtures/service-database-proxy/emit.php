<?php
// DP-250: runs Coolify's own TCP proxy code for a service's database (coollabsio/coolify@91b7e3e, Apache-2.0) and
// prints goldens.json — nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/> > goldens.json
//
// The Laravel application is booted as fixtures/swarm/emit.php boots it (the `testing` connection, SQLite in memory,
// every migration). Each case builds a team, a standalone server (or a Swarm manager), a service on it and one
// ServiceDatabase, then runs one of:
//
//   - `start`: StartDatabaseProxy::run($serviceDatabase) over Process::fake() (the case's `responses` answer the
//     processes whose script contains their `match`);
//   - `stop`: StopDatabaseProxy::run($serviceDatabase);
//   - `status`: GetContainersStatus::run($server, $containers) with the containers Server::getContainers() would read
//     (on a Swarm manager its services), each StartDatabaseProxy / StopDatabaseProxy it runs recorded by its processes.
//
// Output: { "<case id>": { case, processes: [ script… ], thrown, isPublic (afterwards), notifications: [ name… ] } }

use App\Actions\Database\StartDatabaseProxy;
use App\Actions\Database\StopDatabaseProxy;
use App\Actions\Docker\GetContainersStatus;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\Server;
use App\Models\Service;
use App\Models\ServiceDatabase;
use App\Models\StandaloneDocker;
use App\Models\SwarmDocker;
use App\Models\Team;
use App\Notifications\Container\ContainerRestarted;
use Illuminate\Process\PendingProcess;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Notification;
use Illuminate\Support\Facades\Process;
use Illuminate\Support\Facades\Queue;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$scratch = sys_get_temp_dir().'/freeploy-service-database-proxy-goldens-'.getmypid();
@mkdir($scratch, 0700, true);
config([
    'constants.ssh.mux_enabled' => false,
    'filesystems.disks.ssh-keys.root' => $scratch.'/keys',
    'filesystems.disks.ssh-mux.root' => $scratch.'/mux',
    'broadcasting.default' => 'null',
    'queue.default' => 'sync',
    'cache.default' => 'array',
]);

const SVC = 'svc0000000000000000000001';
const SDB = 'sdb0000000000000000000001';

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

/** The remote script of one faked SSH process (a command batch on the shell's stdin, or one remote command). */
function remoteScript(PendingProcess $process): ?string
{
    $command = is_array($process->command) ? implode(' ', $process->command) : (string) $process->command;
    if (str_ends_with($command, "exec bash -se; else exec sh -se; fi\"'")) {
        return substr((string) $process->input, 0, -strlen(PHP_EOL));
    }
    if (preg_match("/ -- '[^']*'@'[^']*' (.*)\\z/s", $command, $match) !== 1 || $match[1] === 'true') {
        return null;
    }

    return str_replace("'\\''", "'", substr($match[1], 1, -1));
}

/** The labels of the service database's container (a service's part, by its subUuid). */
function partLabels(array $extra = []): array
{
    $labels = ['coolify.managed' => 'true', 'coolify.type' => 'service', 'coolify.serviceUuid' => SVC, 'coolify.service.subType' => 'database', 'coolify.service.subUuid' => SDB, 'com.docker.compose.service' => 'db'];
    // The case's labels replace the defaults.
    return array_replace($labels, $extra);
}

$taken = ['match' => 'up -d', 'errorOutput' => 'Error response from daemon: driver failed programming external connectivity: Bind for 0.0.0.0:5433 failed: port is already allocated', 'exitCode' => 1];
$cases = [
    // StartDatabaseProxy of a ServiceDatabase: the port from databaseType(), the service's network, `<name>-<service uuid>`.
    ['id' => 'start.postgres', 'run' => 'start', 'database' => ['image' => 'postgres:16-alpine']],
    ['id' => 'start.postgis', 'run' => 'start', 'database' => ['image' => 'postgis/postgis:16-3.4']],
    ['id' => 'start.supabase', 'run' => 'start', 'database' => ['image' => 'supabase/postgres:15.8.1.048']],
    ['id' => 'start.timescale', 'run' => 'start', 'database' => ['image' => 'timescale/timescaledb:latest-pg16']],
    ['id' => 'start.mysql-timeout-ipv6', 'run' => 'start', 'database' => ['image' => 'mysql:8', 'public_port_timeout' => 120], 'responses' => [['match' => '--format \'{{.EnableIPv6}}\'', 'output' => 'true']]],
    ['id' => 'start.mariadb-zero-timeout', 'run' => 'start', 'database' => ['image' => 'mariadb:11', 'public_port_timeout' => 0]],
    ['id' => 'start.redis', 'run' => 'start', 'database' => ['image' => 'redis:7.2']],
    ['id' => 'start.keydb-custom-type', 'run' => 'start', 'database' => ['image' => 'eqalpha/keydb:latest', 'custom_type' => 'keydb']],
    ['id' => 'start.dragonfly-custom-type', 'run' => 'start', 'database' => ['image' => 'docker.dragonflydb.io/dragonflydb/dragonfly', 'custom_type' => 'dragonfly']],
    ['id' => 'start.clickhouse-custom-type', 'run' => 'start', 'database' => ['image' => 'clickhouse/clickhouse-server:24', 'custom_type' => 'clickhouse']],
    ['id' => 'start.mongodb-custom-type', 'run' => 'start', 'database' => ['image' => 'mongo:7', 'custom_type' => 'mongodb']],
    // Images databaseType() names after themselves, which StartDatabaseProxy does not know.
    ['id' => 'start.mongo-unsupported', 'run' => 'start', 'database' => ['image' => 'mongo:7']],
    ['id' => 'start.clickhouse-unsupported', 'run' => 'start', 'database' => ['image' => 'clickhouse/clickhouse-server:24']],
    // isNonTransientError(): the port is taken, so the database goes private and the team is told.
    ['id' => 'start.port-taken', 'run' => 'start', 'database' => ['image' => 'postgres:16'], 'responses' => [$taken]],
    ['id' => 'start.pull-fails', 'run' => 'start', 'database' => ['image' => 'postgres:16'], 'responses' => [['match' => 'up -d', 'errorOutput' => 'Error response from daemon: manifest unknown', 'exitCode' => 1]]],
    // StopDatabaseProxy of a ServiceDatabase.
    ['id' => 'stop.plain', 'run' => 'stop', 'database' => ['image' => 'postgres:16', 'is_public' => false]],
    ['id' => 'stop.fails', 'run' => 'stop', 'database' => ['image' => 'postgres:16', 'is_public' => false], 'responses' => [['match' => 'docker rm', 'errorOutput' => 'permission denied', 'exitCode' => 1]]],
    // GetContainersStatus on a standalone server: the service database's proxy missing, found, outdated, orphaned.
    ['id' => 'status.missing', 'run' => 'status', 'database' => ['image' => 'postgres:16'], 'containers' => [['name' => 'db-'.SVC, 'labels' => partLabels()]]],
    ['id' => 'status.found', 'run' => 'status', 'database' => ['image' => 'postgres:16'], 'containers' => [['name' => 'db-'.SVC, 'labels' => partLabels()], ['name' => SDB.'-proxy', 'labels' => ['coolify.databaseProxyConfigVersion' => '2']]]],
    ['id' => 'status.outdated', 'run' => 'status', 'database' => ['image' => 'postgres:16'], 'containers' => [['name' => 'db-'.SVC, 'labels' => partLabels()], ['name' => SDB.'-proxy', 'labels' => []]]],
    ['id' => 'status.orphan', 'run' => 'status', 'database' => ['image' => 'postgres:16', 'is_public' => false], 'containers' => [['name' => 'db-'.SVC, 'labels' => partLabels()], ['name' => SDB.'-proxy', 'labels' => ['coolify.databaseProxyConfigVersion' => '2']]]],
    ['id' => 'status.private', 'run' => 'status', 'database' => ['image' => 'postgres:16', 'is_public' => false], 'containers' => [['name' => 'db-'.SVC, 'labels' => partLabels()]]],
    // Found by its Compose service name (no subUuid); without a Compose service label it is not looked at.
    ['id' => 'status.by-name', 'run' => 'status', 'database' => ['image' => 'postgres:16'], 'containers' => [['name' => 'db-'.SVC, 'labels' => array_diff_key(partLabels(), ['coolify.service.subUuid' => true])]]],
    ['id' => 'status.no-compose-service', 'run' => 'status', 'database' => ['image' => 'postgres:16'], 'containers' => [['name' => 'db-'.SVC, 'labels' => array_diff_key(partLabels(), ['com.docker.compose.service' => true])]]],
    // An application of the service is not a database.
    ['id' => 'status.application', 'run' => 'status', 'database' => ['image' => 'postgres:16'], 'containers' => [['name' => 'db-'.SVC, 'labels' => partLabels(['coolify.service.subType' => 'application'])]]],
    // On a Swarm manager: the service `coolify-proxy_<uuid>`, never refreshed.
    ['id' => 'status.swarm.missing', 'run' => 'status', 'swarm' => true, 'database' => ['image' => 'postgres:16'], 'containers' => [['name' => SVC.'_db', 'labels' => partLabels()]]],
    ['id' => 'status.swarm.found', 'run' => 'status', 'swarm' => true, 'database' => ['image' => 'postgres:16'], 'containers' => [['name' => SVC.'_db', 'labels' => partLabels()], ['name' => 'coolify-proxy_'.SDB, 'labels' => []]]],
    ['id' => 'status.swarm.orphan', 'run' => 'status', 'swarm' => true, 'database' => ['image' => 'postgres:16', 'is_public' => false], 'containers' => [['name' => SVC.'_db', 'labels' => partLabels()], ['name' => 'coolify-proxy_'.SDB, 'labels' => []]]],
];

Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
$key = file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh');

$out = [];
foreach ($cases as $case) {
    DB::beginTransaction();
    Server::flushIdentityMap();
    Cache::flush();
    Carbon::setTestNow(Carbon::parse('2026-11-20 10:11:12', 'UTC'));
    Queue::fake();
    Notification::fake();
    Event::fake([App\Events\ServiceStatusChanged::class, App\Events\DatabaseProxyStopped::class, App\Events\DatabaseStatusChanged::class]);
    $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
    // A channel for the team's notifications, so that ContainerRestarted is sent (as fixtures/database-start does).
    DB::table('discord_notification_settings')->where('team_id', $team->id)->update(['discord_enabled' => true, 'status_change_discord_notifications' => true]);
    $privateKey = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => $key]);
    $server = make(Server::class, ['uuid' => 'srv0000000000000000000001', 'name' => 'srv', 'ip' => '10.0.0.5', 'user' => 'root', 'port' => 22, 'team_id' => $team->id, 'private_key_id' => $privateKey->id]);
    $swarm = $case['swarm'] ?? false;
    $server->settings->forceFill(['is_reachable' => true, 'is_usable' => true, 'is_swarm_manager' => $swarm])->save();
    if ($swarm) {
        StandaloneDocker::where('server_id', $server->id)->delete();
        $destination = make(SwarmDocker::class, ['uuid' => 'dst0000000000000000000001', 'name' => 'coolify-overlay', 'network' => 'coolify-overlay', 'server_id' => $server->id]);
    } else {
        $destination = StandaloneDocker::where('server_id', $server->id)->firstOrFail();
    }
    $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'name' => 'proj', 'team_id' => $team->id]);
    $environment = $project->environments()->first();
    $service = make(Service::class, [
        'uuid' => SVC, 'name' => 'svc', 'docker_compose_raw' => "services:\n  db:\n    image: postgres:16\n",
        'environment_id' => $environment->id, 'server_id' => $server->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(),
    ]);
    $database = make(ServiceDatabase::class, array_replace(['uuid' => SDB, 'name' => 'db', 'service_id' => $service->id, 'status' => 'running:healthy', 'is_public' => true, 'public_port' => 5433], $case['database']));

    $processes = [];
    Process::fake(function (PendingProcess $process) use (&$processes, $case) {
        $script = remoteScript($process);
        if ($script === null) {
            return Process::result();
        }
        $processes[] = $script;
        foreach ($case['responses'] ?? [] as $rule) {
            if (str_contains($script, $rule['match'])) {
                return Process::result(output: $rule['output'] ?? '', errorOutput: $rule['errorOutput'] ?? '', exitCode: $rule['exitCode'] ?? 0);
            }
        }

        return Process::result();
    });
    $thrown = null;
    try {
        $server = Server::find($server->id);
        $database = ServiceDatabase::find($database->id);
        if ($case['run'] === 'start') {
            StartDatabaseProxy::run($database);
        } elseif ($case['run'] === 'stop') {
            StopDatabaseProxy::run($database);
        } elseif ($swarm) {
            $services = collect($case['containers'])->map(fn ($s) => ['ID' => md5($s['name']), 'Spec' => ['Name' => $s['name'], 'Labels' => $s['labels']]]);
            $replicas = collect($case['containers'])->map(fn ($s) => ['Name' => $s['name'], 'Replicas' => '1/1']);
            GetContainersStatus::run($server, $services, $replicas);
        } else {
            $containers = collect($case['containers'])->map(fn ($c) => ['Name' => '/'.$c['name'], 'Config' => ['Labels' => $c['labels']], 'State' => ['Status' => 'running', 'Health' => ['Status' => 'healthy']], 'RestartCount' => 0]);
            GetContainersStatus::run($server, $containers, collect());
        }
    } catch (Throwable $e) {
        $thrown = get_class($e).': '.$e->getMessage();
    }
    $out[$case['id']] = [
        'case' => $case,
        'processes' => $processes,
        'thrown' => $thrown,
        'isPublic' => (bool) DB::table('service_databases')->where('id', $database->id)->value('is_public'),
        'notifications' => Notification::sent($team, ContainerRestarted::class)->map(fn ($n) => $n->name)->values()->all(),
    ];
    DB::rollBack();
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), "\n";
