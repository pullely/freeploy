<?php
// Runs Coolify's own host package scan (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints goldens.json —
// nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// The application is booted as Coolify's test suite boots it (the `testing` connection: SQLite in memory, every
// migration). Each case's server (scanning on, reachable, usable; a held scan lock; a stored host scan) is made as real
// rows, `Process::fake()` answers every SSH process with what the case scripts and records it, and
// ScanHostPackages::run($server) runs: its answer, every process, and the server's server_host_scans row afterwards.
// Time stands still at NOW and Str::random() gives `r…`.

use App\Actions\ImageScan\ScanHostPackages;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Server;
use App\Models\ServerHostScan;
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
use Illuminate\Support\Str;

[$root, $casesFile] = [$argv[1], $argv[2]];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$scratch = sys_get_temp_dir().'/freeploy-host-scan-goldens-'.getmypid();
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

$file = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = ['now' => Carbon::parse(NOW, 'UTC')->toIso8601String(), 'runs' => []];

Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));

foreach ($file['runs'] as $case) {
    DB::beginTransaction();
    try {
        Server::flushIdentityMap();
        Cache::flush();
        Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
        Queue::fake();
        Notification::fake();
        Event::fake([App\Events\ServerPatchCheckFinished::class]);
        Str::createRandomStringsUsing(null);

        $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
        $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
        $server = make(Server::class, ['uuid' => 's1parityserveruuid000001', 'name' => 'parity-server', 'ip' => '203.0.113.10', 'team_id' => $team->id, 'private_key_id' => $key->id, 'user' => 'root']);
        $server->settings->forceFill(['is_reachable' => true, 'is_usable' => true, 'is_image_scan_enabled' => $case['enabled'] ?? true])->save();
        if (isset($case['stored'])) {
            make(ServerHostScan::class, ['server_id' => $server->id, 'summary' => $case['stored']['summary'], 'findings' => $case['stored']['findings'], 'findings_truncated' => false, 'scanned_at' => now()->subDay()]);
        }
        if ($case['lock_held'] ?? false) {
            Cache::lock("image-scan:{$server->id}", 600, 'someone-else')->get();
        }
        $server = Server::query()->findOrFail($server->id);

        $processes = [];
        $matched = [];
        Process::fake(function (PendingProcess $process) use (&$processes, &$matched, $case) {
            $script = remoteScript($process);
            if ($script === null) {
                return Process::result();
            }
            $answer = ['output' => '', 'errorOutput' => '', 'exitCode' => 0];
            foreach ($case['responses'] as $index => $rule) {
                foreach ($rule['match'] as $needle) {
                    if (! str_contains($script, $needle)) {
                        continue 2;
                    }
                }
                $matched[$index] = ($matched[$index] ?? 0) + 1;
                $given = isset($rule['sequence']) ? ($rule['sequence'][$matched[$index] - 1] ?? end($rule['sequence'])) : $rule;
                $answer = array_merge($answer, array_intersect_key($given, $answer));
                break;
            }
            $processes[] = ['script' => $script] + array_filter($answer, fn ($value) => $value !== '' && $value !== 0);

            return Process::result(output: $answer['output'], errorOutput: $answer['errorOutput'], exitCode: $answer['exitCode']);
        });
        // The run id of ScannerCommands: fixed, so the scripts can be compared.
        Str::createRandomStringsUsing(fn (int $length) => str_repeat('r', $length));
        $thrown = null;
        $answer = null;
        try {
            $answer = ScanHostPackages::run($server);
        } catch (Throwable $e) {
            $thrown = get_class($e).': '.$e->getMessage();
        }
        Str::createRandomStringsUsing(null);
        $row = ServerHostScan::query()->where('server_id', $server->id)->first();
        $out['runs'][$case['id']] = [
            'answer' => $answer,
            'thrown' => $thrown,
            'processes' => $processes,
            'row' => $row === null ? null : [
                'error_code' => $row->error_code?->value,
                'error_context' => $row->error_context,
                'eol' => $row->eol,
                'summary' => $row->summary,
                'findings' => $row->findings,
                'findings_truncated' => (bool) $row->findings_truncated,
                'grype_db_built_at' => $row->grype_db_built_at?->toIso8601String(),
                'scanned_now' => $row->scanned_at !== null && $row->scanned_at->eq(now()),
            ],
        ];
        Cache::lock("image-scan:{$server->id}")->forceRelease();
    } finally {
        DB::rollBack();
    }
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
