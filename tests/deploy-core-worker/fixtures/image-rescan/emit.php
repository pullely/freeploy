<?php
// Runs Coolify's own daily rescan code (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints goldens.json —
// nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// The application is booted as Coolify's test suite boots it (the `testing` connection: SQLite in memory, every
// migration). Parts:
//
//   cron       ServerManagerJob::imageRescanCron() of each server id
//   failures   ImageRescanJob::recordRescanResult() / markFailureNotified() over a sequence of days: the cached state,
//              failedDays() and isFailureNotified() after each step
//   worlds     each case's team, two servers, applications (on the server, on another server with an additional
//              destination on it, with previews and finished deployments), a service with its parts, a database and
//              scan rows as real rows; ImageRescanJob's private runningContainers() over Process::fake() answering the
//              case's `docker inspect` lines, then targets() of them, then applyRetention() with those targets: the
//              parsed containers, the targets and running refs by owner name, and the scan rows left
//
// Time stands still at NOW.

use App\Jobs\ImageRescanJob;
use App\Jobs\ServerManagerJob;
use App\Models\Application;
use App\Models\ApplicationDeploymentQueue;
use App\Models\ApplicationPreview;
use App\Models\ImageScan;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\Server;
use App\Models\Service;
use App\Models\ServiceApplication;
use App\Models\ServiceDatabase;
use App\Models\StandaloneDocker;
use App\Models\StandalonePostgresql;
use App\Models\Team;
use App\Services\ImageScan\ScannerCommands;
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

$scratch = sys_get_temp_dir().'/freeploy-rescan-goldens-'.getmypid();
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

function call(object $object, string $method, array $arguments)
{
    $m = new ReflectionMethod($object, $method);

    return $m->invokeArgs($object, $arguments);
}

$file = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = ['now' => Carbon::parse(NOW, 'UTC')->toIso8601String(), 'cron' => [], 'failures' => [], 'worlds' => []];

foreach ($file['cron'] as $id) {
    $server = new Server;
    $server->forceFill(['id' => $id]);
    $out['cron'][(string) $id] = ServerManagerJob::imageRescanCron($server);
}

Cache::flush();
foreach ($file['failures'] as $case) {
    Cache::flush();
    $server = new Server;
    $server->forceFill(['id' => 7]);
    $steps = [];
    foreach ($case['steps'] as [$date, $what]) {
        Carbon::setTestNow(Carbon::parse($date, 'UTC'));
        if ($what === 'notify') {
            ImageRescanJob::markFailureNotified($server);
        } else {
            ImageRescanJob::recordRescanResult($server, $what === 'ok');
        }
        $steps[] = ['state' => Cache::get('image-rescan:failures:7'), 'failedDays' => ImageRescanJob::failedDays($server), 'notified' => ImageRescanJob::isFailureNotified($server)];
    }
    $out['failures'][$case['id']] = $steps;
}

Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));

foreach ($file['worlds'] as $case) {
    DB::beginTransaction();
    try {
        Server::flushIdentityMap();
        Cache::flush();
        Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
        Queue::fake();
        Notification::fake();
        Event::fake([App\Events\ImageScanUpdated::class]);

        $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
        $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
        $servers = [];
        foreach (['main' => '203.0.113.10', 'other' => '203.0.113.11'] as $name => $ip) {
            $servers[$name] = make(Server::class, ['uuid' => "s1{$name}serveruuid0000000", 'name' => $name, 'ip' => $ip, 'team_id' => $team->id, 'private_key_id' => $key->id, 'user' => 'root']);
            $servers[$name]->settings->forceFill(['is_reachable' => true, 'is_usable' => true, 'is_image_scan_enabled' => true, 'disable_application_image_retention' => (bool) ($case['retention_disabled'] ?? false)])->save();
        }
        $destinations = array_map(fn (Server $s) => StandaloneDocker::where('server_id', $s->id)->firstOrFail(), $servers);
        $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'team_id' => $team->id, 'name' => 'P']);
        $environment = $project->environments()->first();

        $owners = [];
        foreach ($case['applications'] as $a) {
            $destination = $destinations[$a['server'] ?? 'main'];
            $application = make(Application::class, [
                'uuid' => $a['uuid'], 'name' => $a['name'], 'environment_id' => $environment->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(),
                'git_repository' => 'coollabsio/coolify', 'git_branch' => 'main', 'build_pack' => $a['build_pack'] ?? 'dockerfile', 'ports_exposes' => '80', 'status' => 'running:healthy',
                'docker_registry_image_name' => $a['image'] ?? null,
            ]);
            if (isset($a['keep'])) {
                $application->settings->forceFill(['docker_images_to_keep' => $a['keep']])->save();
            }
            if ($a['additional'] ?? false) {
                DB::table('additional_destinations')->insert(['application_id' => $application->id, 'server_id' => $servers['main']->id, 'standalone_docker_id' => $destinations['main']->id, 'created_at' => now(), 'updated_at' => now()]);
            }
            foreach ($a['previews'] ?? [] as $pr) {
                make(ApplicationPreview::class, ['uuid' => "pv{$a['name']}{$pr}", 'application_id' => $application->id, 'pull_request_id' => $pr, 'pull_request_html_url' => "https://github.com/x/y/pull/{$pr}"]);
            }
            foreach ($a['deployments'] ?? [] as $i => $d) {
                $owners["deployment:{$a['name']}:{$i}"] = make(ApplicationDeploymentQueue::class, [
                    'application_id' => (string) $application->id, 'deployment_uuid' => "dep{$a['name']}{$i}", 'pull_request_id' => $d['pr'] ?? 0, 'status' => $d['status'] ?? 'finished',
                    'commit' => $d['commit'], 'server_id' => $servers['main']->id, 'created_at' => now()->subMinutes($d['minutes_ago']), 'updated_at' => now(),
                ]);
            }
            $owners[$a['name']] = $application;
        }
        foreach ($case['services'] ?? [] as $s) {
            $service = make(Service::class, ['uuid' => $s['uuid'], 'name' => $s['name'], 'environment_id' => $environment->id, 'server_id' => $servers[$s['server'] ?? 'main']->id, 'destination_id' => $destinations['main']->id, 'destination_type' => $destinations['main']->getMorphClass(), 'docker_compose_raw' => "services: {}\n"]);
            foreach ($s['applications'] ?? [] as $p) {
                $owners["{$s['name']}/{$p['name']}"] = make(ServiceApplication::class, ['uuid' => $p['uuid'], 'name' => $p['name'], 'service_id' => $service->id, 'image' => 'nginx:1']);
            }
            foreach ($s['databases'] ?? [] as $p) {
                $owners["{$s['name']}/{$p['name']}"] = make(ServiceDatabase::class, ['uuid' => $p['uuid'], 'name' => $p['name'], 'service_id' => $service->id, 'image' => 'postgres:16']);
            }
        }
        foreach ($case['databases'] ?? [] as $d) {
            $owners[$d['name']] = make(StandalonePostgresql::class, ['uuid' => $d['uuid'], 'name' => $d['name'], 'environment_id' => $environment->id, 'destination_id' => $destinations[$d['server'] ?? 'main']->id, 'destination_type' => $destinations['main']->getMorphClass(), 'postgres_password' => 'x', 'image' => 'postgres:16']);
        }
        foreach ($case['scans'] ?? [] as $sc) {
            $owner = $owners[$sc['owner']];
            $deployment = isset($sc['deployment']) ? $owners["deployment:{$sc['owner']}:{$sc['deployment']}"] : null;
            make(ImageScan::class, [
                'uuid' => $sc['uuid'], 'server_id' => $servers[$sc['server'] ?? 'main']->id, 'image_id' => 'sha256:'.str_repeat($sc['image'], 64), 'resource_type' => $owner->getMorphClass(), 'resource_id' => $owner->id,
                'image_ref' => $sc['ref'], 'deployment_queue_id' => $deployment?->id, 'status' => 'completed', 'summary' => [], 'findings' => [], 'builds_image' => false, 'is_baseline' => false,
                'scanned_at' => now()->subMinutes($sc['minutes_ago']),
            ]);
        }

        $server = Server::query()->findOrFail($servers['main']->id);
        $lines = array_map(fn ($c) => is_string($c) ? $c : json_encode(['id' => 'sha256:'.str_repeat($c['image'], 64), 'ref' => $c['ref'] ?? '', 'labels' => (object) $c['labels']], JSON_UNESCAPED_SLASHES), $case['containers']);
        // `pad`: that many more copies of the last line, to pass the output cap.
        if (isset($case['pad'])) {
            $lines = [...$lines, ...array_fill(0, $case['pad'], end($lines))];
        }
        $output = $case['listing'] ?? "coolify-scan-exit containers 0\ncoolify-scan-payload\n".implode("\n", $lines);
        Process::fake(fn (PendingProcess $process) => Process::result(output: $output));
        $job = new ImageRescanJob($server);
        $listing = call($job, 'runningContainers', [$server, new ScannerCommands($server, str_repeat('r', 24))]);
        $world = ['listed' => $listing === null ? null : ['count' => count($listing['containers']), 'truncated' => $listing['truncated'], 'labels' => count($listing['containers']) > 50 ? null : array_map(fn ($c) => ['id' => $c['id'], 'ref' => $c['ref'], 'labels' => (object) $c['labels']->all()], $listing['containers'])]];
        if ($listing !== null && ! isset($case['pad'])) {
            $nameOf = function ($model) use ($owners): string {
                foreach ($owners as $name => $candidate) {
                    if (! str_starts_with($name, 'deployment:') && $candidate->getMorphClass() === $model->getMorphClass() && $candidate->id === $model->id) {
                        return $name;
                    }
                }

                return '?';
            };
            [$targets, $runningRefs] = call($job, 'targets', [$server, $listing['containers']]);
            $world['targets'] = [];
            foreach ($targets as $imageId => $list) {
                $world['targets'][] = ['image' => $imageId, 'owners' => array_map(fn ($t) => [$nameOf($t[0]), $t[1]], $list)];
            }
            $world['runningRefs'] = [];
            foreach ($runningRefs as $morphKey => $refs) {
                [$type, $id] = [Str::beforeLast($morphKey, ':'), (int) Str::afterLast($morphKey, ':')];
                $world['runningRefs'][$nameOf((new $type)->newQuery()->withoutGlobalScopes()->find($id) ?? new $type)] = $refs;
            }
            call($job, 'applyRetention', [$server, $targets, $runningRefs]);
            $world['kept'] = ImageScan::query()->orderBy('uuid')->pluck('uuid')->all();
        }
        $out['worlds'][$case['id']] = $world;
    } finally {
        DB::rollBack();
    }
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
