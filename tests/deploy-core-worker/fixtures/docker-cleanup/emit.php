<?php
// Runs Coolify's own Docker cleanup (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints goldens.json —
// nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// The application is booted as Coolify's own test suite boots it (the `testing` connection: SQLite in memory, every
// migration). Each case builds its team, server (with its settings), destination, applications (with their
// docker_images_to_keep) and a deployment as real models, and runs either
//
//   job        (new DockerCleanupJob($server, $manual, $deleteUnusedVolumes, $deleteUnusedNetworks))->handle()
//   after-stop CleanupDocker::run($server, false, false, true) — what CleanupDocker::dispatchAfterStop() queues
//
// No server is contacted: Process::fake() answers every SSH process with what the case scripts and records the
// script. Notifications and events are Laravel's fakes, and time stands still.
//
// Output: { "now", "runs": { "<case id>": {
//    thrown       "<class>: <message>" when it threw
//    processes    every SSH process in order: { script [, output, errorOutput, exitCode] }
//    log          what CleanupDocker::run() answered (after-stop)
//    executions   the server's docker_cleanup_executions afterwards: status, message, cleanup_log, finished
//    notifications [class names], throttles [notification class names]
// } } }

use App\Actions\Server\CleanupDocker;
use App\Jobs\DockerCleanupJob;
use App\Models\Application;
use App\Models\ApplicationDeploymentQueue;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\Server;
use App\Models\StandaloneDocker;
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
use Illuminate\Support\Sleep;

[$root, $casesFile] = [$argv[1], $argv[2]];
$only = $argv[3] ?? '';
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$scratch = sys_get_temp_dir().'/freeploy-docker-cleanup-goldens-'.getmypid();
@mkdir($scratch, 0700, true);
config([
    'constants.ssh.mux_enabled' => false,
    'filesystems.disks.ssh-keys.root' => $scratch.'/keys',
    'filesystems.disks.ssh-mux.root' => $scratch.'/mux',
    'broadcasting.default' => 'null',
    'queue.default' => 'sync',
    'cache.default' => 'array',
]);

const NOW = '2026-11-20 10:11:12';
define('PRIVATE_KEY', file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh'));

function merged(array $base, array $over): array
{
    foreach ($over as $key => $value) {
        $base[$key] = is_array($value) && ! array_is_list($value) && isset($base[$key]) && is_array($base[$key]) && ! array_is_list($base[$key])
            ? merged($base[$key], $value)
            : $value;
    }

    return $base;
}

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

function remoteScript(PendingProcess $process): ?string
{
    $command = is_array($process->command) ? implode(' ', $process->command) : (string) $process->command;
    $input = is_string($process->input) ? $process->input : null;
    if (str_ends_with($command, "exec bash -se; else exec sh -se; fi\"'")) {
        return substr((string) $input, 0, -strlen(PHP_EOL));
    }
    if (preg_match("/ -- '[^']*'@'[^']*' (.*)\\z/s", $command, $match) === 1 && $match[1] === 'true') {
        return null;
    }
    throw new RuntimeException("Not an SSH command batch: {$command}");
}

function run(array $case): array
{
    Server::flushIdentityMap();
    Cache::flush();
    Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
    Queue::fake();
    Notification::fake();
    Sleep::fake();
    Event::fake([App\Events\DockerCleanupDone::class]);

    $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
    DB::table('discord_notification_settings')->where('team_id', $team->id)->update(['discord_enabled' => true, 'discord_webhook_url' => 'https://discord.com/api/webhooks/1/x', 'docker_cleanup_success_discord_notifications' => true, 'docker_cleanup_failure_discord_notifications' => true]);
    $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
    $server = make(Server::class, ['uuid' => 'srv0000000000000000000001', 'team_id' => $team->id, 'private_key_id' => $key->id] + $case['server']);
    $server->settings->forceFill($case['serverSettings'])->save();
    $destination = StandaloneDocker::where('server_id', $server->id)->firstOrFail();
    $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'team_id' => $team->id, 'name' => 'P']);
    $environment = $project->environments()->first();
    $first = null;
    foreach ($case['applications'] as $a) {
        $keep = $a['docker_images_to_keep'] ?? null;
        unset($a['docker_images_to_keep']);
        $application = make(Application::class, $a + [
            'name' => $a['uuid'], 'environment_id' => $environment->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(),
            'git_repository' => 'coollabsio/coolify', 'git_branch' => 'main', 'build_pack' => 'dockerfile', 'ports_exposes' => '80',
        ]);
        $first ??= $application;
        if ($keep !== null) {
            $application->settings->forceFill(['docker_images_to_keep' => $keep])->save();
        }
    }
    if ($case['deployment']) {
        DB::table('application_deployment_queues')->insert($case['deployment'] + ['application_id' => (string) ($first?->id ?? 999), 'server_id' => $server->id, 'created_at' => NOW, 'updated_at' => NOW]);
    }

    $processes = [];
    $matched = [];
    Process::fake(function (PendingProcess $process) use (&$processes, &$matched, $case) {
        $script = remoteScript($process);
        if ($script === null) {
            return Process::result();
        }
        $answer = ['output' => '', 'errorOutput' => '', 'exitCode' => 0];
        foreach ($case['responses'] as $index => $rule) {
            if (! str_contains($script, $rule['match'])) {
                continue;
            }
            $matched[$index] = ($matched[$index] ?? 0) + 1;
            $given = isset($rule['sequence']) ? ($rule['sequence'][$matched[$index] - 1] ?? end($rule['sequence'])) : $rule;
            $answer = array_merge($answer, array_intersect_key($given, $answer));
            break;
        }
        $processes[] = ['script' => $script] + array_filter($answer, fn ($value) => $value !== '' && $value !== 0);

        return Process::result(output: $answer['output'], errorOutput: $answer['errorOutput'], exitCode: $answer['exitCode']);
    });

    $thrown = null;
    $log = null;
    $server = Server::findOrFail($server->id);
    try {
        if ($case['run']['kind'] === 'after-stop') {
            $log = CleanupDocker::run($server, false, false, true);
        } else {
            (new DockerCleanupJob($server, $case['run']['manual'], $case['run']['deleteUnusedVolumes'], $case['run']['deleteUnusedNetworks']))->handle();
        }
    } catch (Throwable $e) {
        $thrown = get_class($e).': '.$e->getMessage();
    }

    $notifications = [];
    foreach ((fn () => $this->notifications)->call(Notification::getFacadeRoot()) as $byNotifiable) {
        foreach ($byNotifiable as $byKey) {
            foreach ($byKey as $class => $sent) {
                foreach ($sent as $_) {
                    $notifications[] = class_basename($class);
                }
            }
        }
    }

    return [
        'thrown' => $thrown,
        'processes' => $processes,
        'log' => $log,
        'executions' => DB::table('docker_cleanup_executions')->orderBy('id')->get()->map(fn ($x) => [
            'status' => $x->status,
            'message' => $x->message,
            'cleanup_log' => $x->cleanup_log === null ? null : json_decode($x->cleanup_log, true),
            'finished' => $x->finished_at !== null,
        ])->all(),
        'notifications' => $notifications,
        'throttles' => DB::table('notification_throttles')->orderBy('id')->pluck('notification')->map(fn ($c) => class_basename($c))->all(),
    ];
}

$file = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = ['now' => Carbon::parse(NOW, 'UTC')->toJSON(), 'runs' => []];
Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
foreach ($file['runs'] as $case) {
    if (! str_starts_with($case['id'], $only)) {
        continue;
    }
    $full = merged($file['defaults'], $case);
    DB::beginTransaction();
    try {
        $out['runs'][$case['id']] = run($full);
    } finally {
        DB::rollBack();
    }
}
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
