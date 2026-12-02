<?php
// DP-183: runs Coolify's own code (coollabsio/coolify@91b7e3e, Apache-2.0) for a Docker Swarm server and prints
// goldens.json — nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/> > goldens.json
//
// The Laravel application is booted as fixtures/deployments/emit.php boots it (the `testing` connection, SQLite in
// memory, every migration). Each case builds a team, a Swarm manager with a SwarmDocker destination on coolify-overlay,
// an application (with a preview when it says so), then runs one of:
//
//   - `status`: GetContainersStatus::run($server, $services, $replicas) with the services `docker service inspect`
//     would answer (Spec.Name, Spec.Labels) and the lines of `docker service ls` (Name, Replicas) — Server::getContainers()'s
//     Swarm branch is what the scheduled check gives it — and records the application's and the preview's status after.
//   - `cleanup`: CleanupPreviewDeployment::run($application, 7) (a closed pull request) over Process::fake(), and records
//     every SSH process's remote script; the DeleteResourceJob it queues is not run (Queue::fake()).
//   - `stop`: StopApplication::run($application) over Process::fake(), and records the scripts.
//
// Output: { "<case id>": { "application": { status }, "preview": { status } | null, "processes": [ script… ] } }

use App\Actions\Application\CleanupPreviewDeployment;
use App\Actions\Application\StopApplication;
use App\Actions\Docker\GetContainersStatus;
use App\Models\Application;
use App\Models\ApplicationPreview;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\Server;
use App\Models\StandaloneDocker;
use App\Models\SwarmDocker;
use App\Models\Team;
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

$scratch = sys_get_temp_dir().'/freeploy-swarm-goldens-'.getmypid();
@mkdir($scratch, 0700, true);
config([
    'constants.ssh.mux_enabled' => false,
    'filesystems.disks.ssh-keys.root' => $scratch.'/keys',
    'filesystems.disks.ssh-mux.root' => $scratch.'/mux',
    'broadcasting.default' => 'null',
    'queue.default' => 'sync',
    'cache.default' => 'array',
]);

const APP = 'app0000000000000000000001';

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

/** The labels a stack service of the application gets (the deploy block's labels), as Spec.Labels maps them. */
function appLabels(int $pullRequestId = 0, array $extra = []): array
{
    return [
        'coolify.managed' => 'true',
        'coolify.version' => '4.7.6',
        'coolify.applicationUuid' => APP,
        'coolify.type' => 'application',
        'coolify.name' => $pullRequestId === 0 ? APP : APP.'-pr-'.$pullRequestId,
        'coolify.resourceName' => 'app',
        'coolify.projectName' => 'proj',
        'coolify.serviceName' => 'app',
        'coolify.environmentName' => 'production',
        'coolify.pullRequestId' => (string) $pullRequestId,
        'com.docker.stack.namespace' => APP,
    ] + $extra;
}

$cases = [
    // GetContainersStatus over the manager's services.
    ['id' => 'status.running', 'run' => 'status', 'services' => [['name' => APP.'_'.APP.'-20261120T101112', 'labels' => appLabels()]], 'replicas' => ['3/3']],
    ['id' => 'status.partial', 'run' => 'status', 'services' => [['name' => APP.'_'.APP.'-20261120T101112', 'labels' => appLabels()]], 'replicas' => ['1/3']],
    ['id' => 'status.none-running', 'run' => 'status', 'services' => [['name' => APP.'_'.APP.'-20261120T101112', 'labels' => appLabels()]], 'replicas' => ['0/1']],
    ['id' => 'status.max-per-node', 'run' => 'status', 'services' => [['name' => APP.'_'.APP.'-20261120T101112', 'labels' => appLabels()]], 'replicas' => ['2/2 (max 1 per node)']],
    ['id' => 'status.no-replicas-line', 'run' => 'status', 'services' => [['name' => APP.'_'.APP.'-20261120T101112', 'labels' => appLabels()]], 'replicas' => []],
    ['id' => 'status.compose-service', 'run' => 'status', 'services' => [['name' => APP.'_web', 'labels' => appLabels(0, ['com.docker.compose.service' => 'web'])]], 'replicas' => ['1/1']],
    ['id' => 'status.other-app', 'run' => 'status', 'appStatus' => 'running:healthy', 'services' => [['name' => 'other_other', 'labels' => ['coolify.managed' => 'true', 'coolify.applicationUuid' => 'other000000000000000000001', 'coolify.type' => 'application', 'coolify.pullRequestId' => '0']]], 'replicas' => ['1/1']],
    ['id' => 'status.no-services', 'run' => 'status', 'appStatus' => 'running:healthy', 'services' => [], 'replicas' => []],
    [
        'id' => 'status.preview',
        'run' => 'status',
        'preview' => true,
        'services' => [['name' => APP.'_'.APP.'-20261120T101112', 'labels' => appLabels()], ['name' => APP.'_'.APP.'-pr-7', 'labels' => appLabels(7)]],
        'replicas' => ['1/1', '0/1'],
    ],
    // What a closed pull request and a stop run on a Swarm server.
    ['id' => 'cleanup.preview', 'run' => 'cleanup', 'preview' => true],
    ['id' => 'stop.application', 'run' => 'stop'],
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
    // Only the broadcasts: the models' own events (the created hooks) run.
    Event::fake([App\Events\ServiceStatusChanged::class, App\Events\ApplicationConfigurationChanged::class, App\Events\ApplicationStatusChanged::class]);
    $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
    $privateKey = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => $key]);
    $server = make(Server::class, ['uuid' => 'srv0000000000000000000001', 'name' => 'srv', 'ip' => '10.0.0.5', 'user' => 'root', 'port' => 22, 'team_id' => $team->id, 'private_key_id' => $privateKey->id]);
    $server->settings->forceFill(['is_reachable' => true, 'is_usable' => true, 'is_swarm_manager' => true])->save();
    StandaloneDocker::where('server_id', $server->id)->delete();
    $destination = make(SwarmDocker::class, ['uuid' => 'dst0000000000000000000001', 'name' => 'coolify-overlay', 'network' => 'coolify-overlay', 'server_id' => $server->id]);
    $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'name' => 'proj', 'team_id' => $team->id]);
    $environment = $project->environments()->first();
    $application = make(Application::class, [
        'uuid' => APP, 'name' => 'app', 'build_pack' => 'dockerimage', 'docker_registry_image_name' => 'nginx', 'docker_registry_image_tag' => '1.27',
        'ports_exposes' => '80', 'git_repository' => 'coollabsio/coolify', 'git_branch' => 'main', 'status' => $case['appStatus'] ?? 'exited',
        'environment_id' => $environment->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(),
    ]);
    $preview = ($case['preview'] ?? false) ? make(ApplicationPreview::class, ['uuid' => 'prv0000000000000000000001', 'application_id' => $application->id, 'pull_request_id' => 7, 'pull_request_html_url' => 'https://github.com/coollabsio/coolify/pull/7', 'status' => 'exited']) : null;

    $processes = [];
    Process::fake(function (PendingProcess $process) use (&$processes) {
        $script = remoteScript($process);
        if ($script !== null) {
            $processes[] = $script;
        }

        return Process::result();
    });
    $thrown = null;
    try {
        $server = Server::find($server->id);
        $application = Application::find($application->id);
        if ($case['run'] === 'status') {
            $services = collect($case['services'])->map(fn ($s) => ['ID' => md5($s['name']), 'Spec' => ['Name' => $s['name'], 'Labels' => $s['labels']]]);
            $replicas = collect($case['replicas'])->map(fn ($r, $i) => ['Name' => $case['services'][$i]['name'] ?? 'gone', 'Replicas' => $r]);
            // Server::getContainers(): the replicas mapped onto the services before GetContainersStatus maps them again.
            GetContainersStatus::run($server, $services, $replicas);
        } elseif ($case['run'] === 'cleanup') {
            CleanupPreviewDeployment::run($application, 7, $preview);
        } else {
            StopApplication::run($application);
        }
    } catch (Throwable $e) {
        $thrown = get_class($e).': '.$e->getMessage();
    }
    $out[$case['id']] = [
        'case' => $case,
        'application' => ['status' => DB::table('applications')->where('id', $application->id)->value('status')],
        'preview' => $preview ? ['status' => DB::table('application_previews')->where('id', $preview->id)->value('status')] : null,
        'processes' => $processes,
        'thrown' => $thrown,
    ];
    DB::rollBack();
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), "\n";
