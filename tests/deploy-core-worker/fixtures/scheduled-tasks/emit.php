<?php
// Runs Coolify's own scheduled task code (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints
// goldens.json — nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// The application is booted as Coolify's own test suite boots it (the `testing` connection: SQLite in memory, every
// migration). Three parts:
//
//   commands  ScheduledTask::containerCommand() of each command, and ScheduledTaskJob::boundedTaskCommand() of the
//             `docker exec` it makes (as root and as a non-root SSH user)
//   serving   selectServingContainer() of each set of containers
//   runs      (new ScheduledTaskJob($task))->handle() for each case, then failed() with what it threw — what the queue
//             does with a job whose maxExceptions is 1. Each case builds its team, server, destination, project, the
//             application (or the service with its parts) with the API fixture's uuid and variables
//             (../api/cases.json), the task, and a TaskFailed throttle.
//
// No server is contacted: Process::fake() answers every SSH process with what the case scripts and records the
// script. Notifications and events are Laravel's fakes, and time stands still.
//
// Output: { "now", "commands": [...], "serving": { id: name|null }, "runs": { "<case id>": {
//    thrown        "<class>: <message>" when handle() threw
//    processes     every SSH process in order: { script [, output, errorOutput, exitCode] }
//    executions    the task's executions afterwards: status, message, finished, retry_count, error_details
//    task          enabled, consecutive_failures, failing_since, disabled_reason
//    notifications [{ class, output?, disabled?, title? }], throttles [notification class names]
// } } }

use App\Jobs\ScheduledTaskJob;
use App\Models\Application;
use App\Models\EnvironmentVariable;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\ScheduledTask;
use App\Models\Server;
use App\Models\Service;
use App\Models\ServiceApplication;
use App\Models\ServiceDatabase;
use App\Models\StandaloneDocker;
use App\Models\Team;
use App\Notifications\ScheduledTask\TaskFailed;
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

$scratch = sys_get_temp_dir().'/freeploy-scheduled-task-goldens-'.getmypid();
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
const APPLICATION_UUID = 'a1parityimageapp00000001';
const SERVICE_UUID = 'f1parityservice000000001';
define('PRIVATE_KEY', file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh'));
define('API_FIXTURE', json_decode(file_get_contents(__DIR__.'/../api/cases.json'), true, flags: JSON_THROW_ON_ERROR)['fixture']);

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

function variable(string $class, int $id, array $v): void
{
    make(EnvironmentVariable::class, [
        'uuid' => $v['uuid'],
        'key' => $v['key'],
        'value' => $v['value'],
        'is_literal' => $v['is_literal'] ?? false,
        'is_multiline' => $v['is_multiline'] ?? false,
        'is_shown_once' => $v['is_shown_once'] ?? false,
        'is_runtime' => $v['is_runtime'] ?? true,
        'is_buildtime' => $v['is_buildtime'] ?? true,
        'is_preview' => false,
        'resourceable_type' => $class,
        'resourceable_id' => $id,
    ]);
}

function commands(array $cases): array
{
    $out = [];
    $bounded = new ReflectionMethod(ScheduledTaskJob::class, 'boundedTaskCommand');
    foreach ($cases as $c) {
        $task = (new ScheduledTask)->forceFill(['command' => $c['command'], 'use_shell' => $c['use_shell'], 'timeout' => 300]);
        $row = ['command' => $c['command'], 'use_shell' => $c['use_shell']];
        try {
            $row['containerCommand'] = $task->containerCommand();
            $job = new ScheduledTaskJob($task);
            foreach (['docker' => 'root', 'sudo docker' => 'nonroot'] as $docker => $as) {
                $row['bounded'][$as] = $bounded->invoke($job, "{$docker} exec ".escapeshellarg('app-1').' '.$row['containerCommand']);
            }
        } catch (Throwable $e) {
            $row['error'] = get_class($e).': '.$e->getMessage();
        }
        $out[] = $row;
    }

    return $out;
}

function run(array $case): array
{
    Server::flushIdentityMap();
    Cache::flush();
    Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
    Queue::fake();
    Notification::fake();
    Sleep::fake();
    Event::fake([App\Events\ScheduledTaskDone::class]);

    $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
    DB::table('discord_notification_settings')->where('team_id', $team->id)->update(['discord_enabled' => true, 'discord_webhook_url' => 'https://discord.com/api/webhooks/1/x', 'scheduled_task_success_discord_notifications' => true, 'scheduled_task_failure_discord_notifications' => true]);
    $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
    $server = make(Server::class, ['uuid' => 's1parityserveruuid000001', 'name' => 'parity-server', 'ip' => '203.0.113.10', 'team_id' => $team->id, 'private_key_id' => $key->id] + $case['server']);
    $server->settings->forceFill(['is_reachable' => true, 'is_usable' => true])->save();
    $destination = StandaloneDocker::where('server_id', $server->id)->firstOrFail();
    $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'team_id' => $team->id, 'name' => 'P']);
    $environment = $project->environments()->first();

    $owner = [];
    if ($case['resource']['kind'] === 'application') {
        $application = make(Application::class, [
            'uuid' => APPLICATION_UUID, 'name' => 'parity-app', 'environment_id' => $environment->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(),
            'git_repository' => 'coollabsio/coolify', 'git_branch' => 'main', 'build_pack' => $case['resource']['build_pack'], 'ports_exposes' => '80', 'status' => $case['resource']['status'],
        ]);
        foreach (API_FIXTURE['variables'] as $v) {
            if ($v['application'] === 1) {
                variable(Application::class, $application->id, $v);
            }
        }
        $owner = ['application_id' => $application->id];
    } else {
        $service = make(Service::class, [
            'uuid' => SERVICE_UUID, 'name' => 'parity-service', 'environment_id' => $environment->id, 'server_id' => $server->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(),
            'docker_compose_raw' => "services:\n  web:\n    image: nginx:alpine\n",
        ]);
        foreach ($case['resource']['parts'] as $i => $part) {
            make($part['type'] === 'application' ? ServiceApplication::class : ServiceDatabase::class, [
                'uuid' => sprintf('part%020d', $i + 1), 'name' => $part['name'], 'service_id' => $service->id, 'status' => $part['status'], 'image' => 'nginx:alpine',
            ]);
        }
        foreach (API_FIXTURE['serviceVariables'] as $v) {
            if ($v['service'] === 1) {
                variable(Service::class, $service->id, $v);
            }
        }
        $owner = ['service_id' => $service->id];
    }
    $t = $case['task'];
    $task = make(ScheduledTask::class, $owner + [
        'uuid' => 'task0000000000000000000001', 'team_id' => $team->id, 'name' => $t['name'], 'command' => $t['command'], 'frequency' => '* * * * *', 'container' => $t['container'],
        'timeout' => $t['timeout'], 'use_shell' => $t['use_shell'], 'enabled' => $t['enabled'],
    ]);
    // After the create: the saving hook starts a new streak for a task that is enabled.
    DB::table('scheduled_tasks')->where('id', $task->id)->update(['consecutive_failures' => $t['consecutive_failures'], 'failing_since' => $t['failing_since']]);
    if ($case['throttle']) {
        DB::table('notification_throttles')->insert(['notifiable_type' => $task->getMorphClass(), 'notifiable_id' => $task->id, 'notification' => TaskFailed::class, 'sent_at' => $case['throttle']['sent_at']]);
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
    $job = new ScheduledTaskJob(ScheduledTask::findOrFail($task->id));
    try {
        $job->handle();
    } catch (Throwable $e) {
        $thrown = get_class($e).': '.$e->getMessage();
        $job->failed($e);
    }

    $notifications = [];
    foreach ((fn () => $this->notifications)->call(Notification::getFacadeRoot()) as $byNotifiable) {
        foreach ($byNotifiable as $byKey) {
            foreach ($byKey as $class => $sent) {
                foreach ($sent as $entry) {
                    $n = $entry['notification'];
                    $row = ['class' => class_basename($class)];
                    foreach (['output', 'disabled', 'title'] as $field) {
                        if (property_exists($n, $field)) {
                            $row[$field] = $n->{$field};
                        }
                    }
                    $notifications[] = $row;
                }
            }
        }
    }
    $after = ScheduledTask::findOrFail($task->id);

    return [
        'thrown' => $thrown,
        'processes' => $processes,
        'executions' => DB::table('scheduled_task_executions')->where('scheduled_task_id', $task->id)->orderBy('id')->get()->map(fn ($x) => [
            'status' => $x->status,
            'message' => $x->message,
            'finished' => $x->finished_at !== null,
            'retry_count' => (int) $x->retry_count,
            'error_details' => $x->error_details,
        ])->all(),
        'task' => [
            'enabled' => (bool) $after->enabled,
            'consecutive_failures' => (int) $after->consecutive_failures,
            'failing_since' => $after->failing_since?->toDateTimeString(),
            'disabled_reason' => $after->disabled_reason,
        ],
        'notifications' => $notifications,
        'throttles' => DB::table('notification_throttles')->orderBy('id')->get()->map(fn ($r) => class_basename($r->notification).'@'.Carbon::parse($r->sent_at)->toDateTimeString())->all(),
    ];
}

$file = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = ['now' => Carbon::parse(NOW, 'UTC')->toJSON(), 'commands' => [], 'serving' => [], 'runs' => []];
Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
$out['commands'] = commands($file['commands']);
foreach ($file['serving'] as $set) {
    $out['serving'][$set['id']] = data_get(selectServingContainer(collect($set['containers'])), 'Names');
}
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
