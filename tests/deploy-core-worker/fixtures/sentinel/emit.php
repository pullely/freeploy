<?php
// Emits what coollabsio/coolify@91b7e3e (Apache-2.0) runs on a server for Sentinel (DP-178): StartSentinel (with and
// without traffic analytics, as root and as a non-root SSH user), StopSentinel, the metrics reads of
// app/Traits/HasMetrics.php (prefetchMetrics, getCpuMetrics…) and what they make of Sentinel's answers. Nothing in
// here is a port. Usage:
//
//   php emit.php <coolify root with vendor/ and a .env> > goldens.json
//
// The application is booted as Coolify's test suite boots it (SQLite in memory, every migration); a team, a key and a
// server are real rows. Process::fake() answers every SSH process and records the batch it was given on its stdin.
// The Sentinel token is a fixed fake one (ensureValidSentinelToken() keeps a valid token as it is); time stands still
// at NOW.

use App\Actions\Server\StartSentinel;
use App\Actions\Server\StopSentinel;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Server;
use App\Models\Team;
use Illuminate\Process\PendingProcess;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Event;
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

const NOW = '2026-12-01 10:11:12';
const TOKEN = 'fake-sentinel-token-0001';
const PUSH_URL = 'https://api.freeploy.io';
const VERSION = '1.1.5';

$scratch = sys_get_temp_dir().'/freeploy-sentinel-goldens-'.getmypid();
@mkdir($scratch, 0700, true);
config([
    'constants.ssh.mux_enabled' => false,
    'filesystems.disks.ssh-keys.root' => $scratch.'/keys',
    'filesystems.disks.ssh-mux.root' => $scratch.'/mux',
]);
Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
Queue::fake();
Event::fake([App\Events\SentinelRestarted::class]);

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

$team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
$key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh')]);

/** Each SSH batch, as the remote shell reads it; `answer` gives the output of a batch. */
$batches = [];
$answer = fn (string $script) => '';
Process::fake(function (PendingProcess $process) use (&$batches, &$answer) {
    $command = is_array($process->command) ? implode(' ', $process->command) : (string) $process->command;
    if (str_ends_with($command, "exec bash -se; else exec sh -se; fi\"'")) {
        $script = substr((string) $process->input, 0, -strlen(PHP_EOL));
        $batches[] = $script;

        return Process::result(output: $answer($script));
    }

    return Process::result();
});

$n = 0;
function server(Team $team, PrivateKey $key, array $server, array $settings, ?string $proxy): Server
{
    global $n;
    $n++;
    $s = make(Server::class, $server + ['uuid' => sprintf('srv%022d', $n), 'name' => "srv{$n}", 'ip' => '203.0.113.'.$n, 'user' => 'root', 'port' => 22, 'team_id' => $team->id, 'private_key_id' => $key->id]);
    $s->settings->forceFill(['is_reachable' => true, 'is_usable' => true, 'sentinel_token' => TOKEN, 'sentinel_custom_url' => PUSH_URL] + $settings)->saveQuietly();
    if ($proxy !== null) {
        $s->proxy->set('type', $proxy);
        $s->save();
    }

    return Server::findOrFail($s->id);
}

$cases = [
    'defaults' => [[], [], 'TRAEFIK'],
    'full' => [[], [
        'is_metrics_enabled' => true, 'is_sentinel_debug_enabled' => true, 'sentinel_push_interval_seconds' => 30, 'sentinel_metrics_refresh_rate_seconds' => 5,
        'sentinel_metrics_history_days' => 14, 'is_traffic_analytics_enabled' => true, 'traffic_topn' => 20, 'traffic_sample_threshold' => 5, 'traffic_retention_1h_days' => 10,
        'traffic_retention_1d_days' => 100, 'is_geoip_enabled' => true, 'geoip_refresh_days' => 7, 'geoip_maxmind_license_key' => 'fake-license-0001', 'traffic_ip_mode' => 'anonymized',
    ], 'TRAEFIK'],
    'caddyTraffic' => [[], ['is_metrics_enabled' => true, 'is_traffic_analytics_enabled' => true, 'is_geoip_enabled' => false, 'geoip_maxmind_license_key' => 'fake-license-0001'], 'CADDY'],
    'trafficWithoutProxy' => [[], ['is_traffic_analytics_enabled' => true], 'NONE'],
    'nonroot' => [['user' => 'deploy'], ['is_metrics_enabled' => true], 'TRAEFIK'],
];

$out = ['now' => NOW, 'token' => TOKEN, 'pushUrl' => PUSH_URL, 'version' => VERSION, 'start' => [], 'stop' => null, 'metrics' => []];
foreach ($cases as $id => [$attributes, $settings, $proxy]) {
    Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
    Cache::flush();
    $server = server($team, $key, $attributes, $settings, $proxy);
    $batches = [];
    StartSentinel::run($server, false, VERSION);
    $server->refresh();
    $out['start'][$id] = [
        'server' => ['uuid' => $server->uuid, 'user' => $server->user],
        'settings' => $settings,
        'proxy' => $proxy,
        'batches' => $batches,
        'after' => ['is_sentinel_enabled' => (bool) $server->settings->is_sentinel_enabled, 'sentinel_waiting_since' => (string) $server->sentinel_waiting_since, 'sentinel_updated_at' => (string) $server->sentinel_updated_at],
    ];
}

$batches = [];
$server = server($team, $key, [], [], 'TRAEFIK');
StopSentinel::run($server);
$out['stop'] = $batches;

// The metrics: one server with metrics on, Sentinel's answers made up from a formula the test repeats.
function rows(int $count, int $stepMs, int $startMs, bool $mounts = false): array
{
    $rows = [];
    for ($i = 0; $i < $count; $i++) {
        $time = $startMs + $i * $stepMs;
        $row = ['time' => $time, 'percent' => ($i * 37 % 1000) / 10, 'usedPercent' => ($i * 13 % 100) + 0.25, 'used' => 1048576 * (100 + $i % 50), 'load1' => ($i % 7) / 4, 'rxBytesPerSec' => $i * 3, 'txBytesPerSec' => $i * 5];
        if ($mounts) {
            foreach (['/', '/boot'] as $mount) {
                $rows[] = $row + ['mount' => $mount];
            }

            continue;
        }
        $rows[] = $row;
    }

    return $rows;
}
$metricsServer = server($team, $key, [], ['is_metrics_enabled' => true], 'TRAEFIK');
$nowMs = Carbon::parse(NOW, 'UTC')->getTimestampMs();
foreach (['m5' => [5, 30, 10_000], 'm1440' => [1440, 1100, 60_000], 'm2880' => [2880, 1600, 50_000]] as $id => [$mins, $count, $step]) {
    Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
    Cache::flush();
    $metricsServer = Server::findOrFail($metricsServer->id);
    $start = $nowMs - $mins * 60_000;
    $responses = ['cpu' => rows($count, $step, $start), 'memory' => rows($count, $step, $start), 'disk' => rows($count, $step, $start, true), 'load' => rows($count, $step, $start), 'network' => rows($count, $step, $start)];
    $answer = function (string $script) use ($responses) {
        $parts = [];
        foreach (['cpu', 'memory', 'disk', 'load', 'network'] as $type) {
            if (str_contains($script, "/api/{$type}/history")) {
                $parts[] = json_encode($responses[$type]);
            }
        }

        return implode("\x1e", $parts);
    };
    $batches = [];
    $metricsServer->prefetchMetrics(['cpu', 'memory', 'disk', 'load', 'network'], $mins);
    $result = [
        'cpu' => $metricsServer->getCpuMetrics($mins),
        'memory' => $metricsServer->getMemoryMetrics($mins),
        'disk' => $metricsServer->getDiskMetrics($mins),
        'load' => $metricsServer->getLoadMetrics($mins),
        'network' => $metricsServer->getNetworkMetrics($mins),
    ];
    $prefetch = $batches;
    // One read without the prefetch (Dashboard / canvas): its own batch.
    Cache::flush();
    $batches = [];
    $single = Server::findOrFail($metricsServer->id)->getCpuMetrics($mins);
    $out['metrics'][$id] = ['mins' => $mins, 'count' => $count, 'stepMs' => $step, 'startMs' => $start, 'prefetchBatches' => $prefetch, 'singleBatches' => $batches, 'single' => $single, 'result' => $result];
}
// Sentinel's error answer.
Cache::flush();
$answer = fn (string $script) => '{"error":"Unauthorized"}';
try {
    Server::findOrFail($metricsServer->id)->getCpuMetrics(5);
    $out['metrics']['unauthorized'] = null;
} catch (Throwable $e) {
    $out['metrics']['unauthorized'] = $e->getMessage();
}
Cache::flush();
$answer = fn (string $script) => '{"error":"database is locked"}';
try {
    Server::findOrFail($metricsServer->id)->getCpuMetrics(5);
    $out['metrics']['error'] = null;
} catch (Throwable $e) {
    $out['metrics']['error'] = $e->getMessage();
}

// DP-212: a resource's metrics (Project/Shared/Metrics::loadData(): its container's CPU and memory) and the canvas's
// usage (ServerCanvas::usage(): the latest CPU, memory and disk over one minute).
$destination = App\Models\StandaloneDocker::where('server_id', $metricsServer->id)->firstOrFail();
$project = make(App\Models\Project::class, ['uuid' => 'prj0000000000000000000001', 'team_id' => $team->id, 'name' => 'P']);
$application = make(App\Models\Application::class, [
    'uuid' => 'app0000000000000000000001', 'name' => 'app', 'environment_id' => $project->environments()->first()->id, 'destination_id' => $destination->id,
    'destination_type' => $destination->getMorphClass(), 'git_repository' => 'coollabsio/coolify', 'git_branch' => 'main', 'build_pack' => 'dockerfile', 'ports_exposes' => '80',
]);
foreach (['r5' => [5, 30, 10_000], 'r1440' => [1440, 1100, 60_000]] as $id => [$mins, $count, $step]) {
    Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
    Cache::flush();
    $start = $nowMs - $mins * 60_000;
    $answer = function (string $script) use ($count, $step, $start) {
        $parts = [];
        foreach (['cpu', 'memory'] as $type) {
            if (str_contains($script, "/container/app0000000000000000000001/{$type}/history")) {
                $parts[] = json_encode(rows($count, $step, $start));
            }
        }

        return implode("\x1e", $parts);
    };
    $batches = [];
    $resource = App\Models\Application::findOrFail($application->id);
    $resource->prefetchMetrics(['cpu', 'memory'], $mins);
    $out['resourceMetrics'][$id] = ['mins' => $mins, 'count' => $count, 'stepMs' => $step, 'startMs' => $start, 'batches' => $batches, 'cpu' => $resource->getCpuMetrics($mins), 'memory' => $resource->getMemoryMetrics($mins)];
}
foreach (['ok' => 'rows', 'error' => 'error', 'none' => 'none'] as $id => $kind) {
    Cache::flush();
    $start = $nowMs - 60_000;
    $answer = function (string $script) use ($kind, $start) {
        if ($kind === 'none') {
            return '';
        }
        $parts = [];
        foreach (['cpu', 'memory', 'disk'] as $type) {
            $parts[] = $kind === 'error' && $type === 'memory' ? '{"error":"database is locked"}' : json_encode(rows(6, 10_000, $start, $type === 'disk'));
        }

        return implode("\x1e", $parts);
    };
    $batches = [];
    $usage = app(App\Services\ServerCanvas::class)->usage(Server::findOrFail($metricsServer->id));
    $out['usage'][$id] = ['startMs' => $start, 'batches' => $batches, 'usage' => $usage];
}

// One line: the series are long.
echo json_encode($out, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION)."\n";
