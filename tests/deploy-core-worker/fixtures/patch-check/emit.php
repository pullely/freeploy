<?php
// Runs Coolify's own package update actions (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints
// goldens.json — nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// The application is booted as Coolify's test suite boots it (the `testing` connection: SQLite in memory, every
// migration). Each case's server is made as real rows (reachable, usable, the host key check off so no key is
// scanned), `Process::fake()` answers every SSH process with what the case scripts and records it, and the action
// runs: CheckUpdates::run(), UpdatePackage::run(), RemoveUnusedPackages::run(), RebootServer::run() and
// ServerPatchCheckJob::handle(). Time stands still at NOW.

use App\Actions\Server\CheckUpdates;
use App\Actions\Server\RebootServer;
use App\Actions\Server\RemoveUnusedPackages;
use App\Actions\Server\UpdatePackage;
use App\Jobs\ServerPatchCheckJob;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Server;
use App\Models\Team;
use App\Notifications\Server\ServerPatchCheck;
use App\Support\RemoteProcessCommand;
use Illuminate\Process\PendingProcess;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Notification;
use Illuminate\Support\Facades\Process;
use Illuminate\Support\Facades\Queue;

[$root, $casesFile] = [$argv[1], $argv[2]];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$scratch = sys_get_temp_dir().'/freeploy-patch-check-goldens-'.getmypid();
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

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

/** The script of an SSH command batch; null for any other process (none is expected). */
function remoteScript(PendingProcess $process): ?string
{
    $command = is_array($process->command) ? implode(' ', $process->command) : (string) $process->command;
    $input = is_string($process->input) ? $process->input : null;
    if (str_ends_with($command, "exec bash -se; else exec sh -se; fi\"'")) {
        return substr((string) $input, 0, -strlen(PHP_EOL));
    }
    if (preg_match("/ -- '[^']*'@'[^']*' (.*)\\z/s", $command, $match) === 1) {
        return $match[1] === 'true' ? null : $match[1];
    }

    return null;
}

/** A server of a fresh team, and the processes it answers as $responses script them. */
function server(array $case): Server
{
    $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
    // A channel with the server patch toggle on, so Team::notify() sends ServerPatchCheck.
    DB::table('discord_notification_settings')->where('team_id', $team->id)->update(['discord_enabled' => true, 'discord_webhook_url' => 'https://discord.com/api/webhooks/1/x', 'server_patch_discord_notifications' => true]);
    $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
    $server = make(Server::class, [
        'uuid' => 's1parityserveruuid000001', 'name' => 'parity-server', 'ip' => '203.0.113.10', 'team_id' => $team->id, 'private_key_id' => $key->id,
        'user' => $case['user'] ?? 'root',
        'server_metadata' => ($case['transferred'] ?? false) ? ['transfer' => ['status' => 'transferred']] : null,
    ]);
    $functional = $case['functional'] ?? true;
    $server->settings->forceFill(['is_reachable' => $functional, 'is_usable' => $functional, 'is_ssh_host_key_check_disabled' => true, 'patch_check_error' => $case['previousError'] ?? null])->save();

    return Server::query()->findOrFail($server->id);
}

$processes = [];
function fakeProcesses(array $responses): void
{
    global $processes;
    $processes = [];
    $matched = [];
    Process::fake(function (PendingProcess $process) use (&$matched, $responses) {
        global $processes;
        $script = remoteScript($process);
        if ($script === null) {
            return Process::result();
        }
        $answer = ['output' => '', 'errorOutput' => '', 'exitCode' => 0];
        foreach ($responses as $index => $rule) {
            if (isset($rule['exact']) ? $script !== $rule['exact'] : false) {
                continue;
            }
            foreach ($rule['match'] ?? [] as $needle) {
                if (! str_contains($script, $needle)) {
                    continue 2;
                }
            }
            $matched[$index] = ($matched[$index] ?? 0) + 1;
            $answer = array_merge($answer, array_intersect_key($rule, $answer));
            break;
        }
        $processes[] = ['script' => $script] + array_filter($answer, fn ($value) => $value !== '' && $value !== 0);

        return Process::result(output: $answer['output'], errorOutput: $answer['errorOutput'], exitCode: $answer['exitCode']);
    });
}

$reachable = [['exact' => 'ls /', 'output' => "bin\n"]];
$unreachable = [['exact' => 'ls /', 'errorOutput' => 'ssh: connect to host 203.0.113.10 port 22: Connection refused', 'exitCode' => 255]];

/** Runs $fn in a rolled back transaction with fresh fakes. */
function isolated(callable $fn): mixed
{
    DB::beginTransaction();
    try {
        Server::flushIdentityMap();
        Cache::flush();
        Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
        Queue::fake();
        Notification::fake();
        Event::fake([App\Events\ServerPatchCheckFinished::class, App\Events\ServerReachabilityChanged::class]);

        return $fn();
    } finally {
        DB::rollBack();
    }
}

$file = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$constants = [];
foreach ((new ReflectionClass(CheckUpdates::class))->getConstants() as $name => $value) {
    if (is_string($value)) {
        $constants[$name] = $value;
    }
}
$constants['REBOOT_COMMAND'] = RebootServer::COMMAND;
$out = ['now' => Carbon::parse(NOW, 'UTC')->toIso8601String(), 'constants' => $constants, 'commands' => [], 'checks' => [], 'updates' => [], 'removals' => [], 'reboots' => [], 'jobs' => []];

foreach (['apt', 'dnf', 'zypper', 'pacman', 'apk', 'brew', null] as $manager) {
    $out['commands'][$manager ?? 'null'] = [
        'all' => UpdatePackage::commands($manager),
        'some' => UpdatePackage::commands($manager, "'curl' 'openssl'"),
        'remove_unused' => RemoveUnusedPackages::commands($manager),
        'remove_supported' => RemoveUnusedPackages::supports($manager),
    ];
}

Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
$checks = collect($file['runs'])->keyBy('id');

foreach ($file['runs'] as $case) {
    $out['checks'][$case['id']] = isolated(function () use ($case) {
        global $processes;
        $server = server($case);
        fakeProcesses($case['responses']);

        return ['answer' => CheckUpdates::run($server), 'processes' => $processes];
    });
}

foreach ($file['updates'] as $case) {
    $out['updates'][$case['id']] = isolated(function () use ($case, $reachable, $unreachable) {
        global $processes;
        $server = server($case);
        fakeProcesses(($case['unreachable'] ?? false) ? $unreachable : $reachable);
        $answer = UpdatePackage::run(server: $server, osId: 'ubuntu', packages: $case['packages'], packageManager: $case['packageManager'], all: $case['all']);

        return is_array($answer)
            ? ['error' => $answer['error'], 'processes' => $processes]
            : ['command' => RemoteProcessCommand::read($answer), 'event' => $answer->getExtraProperty('call_event_on_finish'), 'processes' => $processes];
    });
}

foreach ($file['removals'] as $case) {
    $out['removals'][$case['id']] = isolated(function () use ($case, $reachable, $unreachable) {
        global $processes;
        $server = server($case);
        fakeProcesses(($case['unreachable'] ?? false) ? $unreachable : $reachable);
        $answer = RemoveUnusedPackages::run($server, $case['packageManager']);

        return is_array($answer) ? ['error' => $answer['error'], 'processes' => $processes] : ['command' => RemoteProcessCommand::read($answer), 'processes' => $processes];
    });
}

foreach ($file['reboots'] as $case) {
    $out['reboots'][$case['id']] = isolated(function () use ($case) {
        global $processes;
        $server = server($case);
        fakeProcesses([['match' => ['REBOOT_SCHEDULED']] + array_intersect_key($case, ['output' => 1, 'errorOutput' => 1, 'exitCode' => 1])]);
        $thrown = null;
        try {
            RebootServer::run($server);
        } catch (Throwable $e) {
            $thrown = $e->getMessage();
        }
        $delayed = Queue::pushed(ServerPatchCheckJob::class)->map(fn (ServerPatchCheckJob $job) => ['manual' => $job->manual, 'delay_seconds' => (int) Carbon::now()->diffInSeconds($job->delay)])->values()->all();

        return ['thrown' => $thrown, 'processes' => $processes, 'patch_checks' => $delayed];
    });
}

foreach ($file['jobs'] as $case) {
    $out['jobs'][$case['id']] = isolated(function () use ($case, $checks) {
        global $processes;
        $server = server($case);
        fakeProcesses(isset($case['check']) ? $checks[$case['check']]['responses'] : []);
        Cache::put(ServerPatchCheckJob::runningCacheKey($server), true, now()->addMinutes(15));
        (new ServerPatchCheckJob($server, $case['manual']))->handle();
        $settings = $server->settings->fresh();
        $sent = Notification::sent($server->team, ServerPatchCheck::class)->map(fn (ServerPatchCheck $n) => $n->patchData)->values()->all();

        return [
            'result' => $settings->patch_check_result,
            'error' => $settings->patch_check_error,
            'checked_now' => $settings->patch_checked_at !== null && $settings->patch_checked_at->eq(now()),
            'running_mark' => Cache::has(ServerPatchCheckJob::runningCacheKey($server)),
            'notified' => $sent,
            'processes' => count($processes),
        ];
    });
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
