<?php
// Runs Coolify's own daily security digest (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints
// goldens.json — nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// The application is booted as Coolify's test suite boots it (the `testing` connection: SQLite in memory, every
// migration). Each case's team, server, project, Docker image application, its scan (findings from GrypeReportParser over
// the case's rows, the case's candidates, its stored security status: SecurityStatus::store()), its notification state,
// the team's ignores, the server's rescan failure count and the ignores' digest marks are made as real rows and cache
// entries; then ImageScanDigestJob::handle() runs. Recorded: the VulnerabilityDigest's digest, the state row afterwards,
// the ignores' cache entries and the server's failure state. Time stands still at NOW.

use App\Jobs\ImageScanDigestJob;
use App\Models\Application;
use App\Models\ImageScan;
use App\Models\ImageScanIgnore;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\Server;
use App\Models\StandaloneDocker;
use App\Models\Team;
use App\Services\ImageScan\Finding;
use App\Services\ImageScan\GrypeReportParser;
use App\Services\ImageScan\SecurityStatus;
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
config(['broadcasting.default' => 'null', 'queue.default' => 'sync', 'cache.default' => 'array', 'app.url' => 'https://coolify.example']);

const NOW = '2026-11-20 10:11:12';
const APPLICATION_UUID = 'a1parityimageapp00000001';
define('PRIVATE_KEY', file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh'));

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

function grypePayload(array $rows, ?array $eol): string
{
    return implode("\n", [json_encode(['eol' => $eol]), ...array_map(fn ($r) => json_encode($r, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), $rows)]);
}

$file = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = ['now' => Carbon::parse(NOW, 'UTC')->toIso8601String(), 'cron' => [], 'runs' => []];
foreach ($file['cron'] as $teamId) {
    $out['cron'][(string) $teamId] = App\Jobs\ServerManagerJob::imageScanDigestCron($teamId);
}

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
        Event::fake([App\Events\ImageScanUpdated::class]);
        Process::fake();

        $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
        DB::table('discord_notification_settings')->where('team_id', $team->id)->update(['discord_enabled' => true, 'discord_webhook_url' => 'https://discord.com/api/webhooks/1/x', 'image_vulnerabilities_discord_notifications' => true]);
        $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
        $server = make(Server::class, ['uuid' => 's1parityserveruuid000001', 'name' => 'parity-server', 'ip' => '203.0.113.10', 'team_id' => $team->id, 'private_key_id' => $key->id, 'user' => 'root']);
        $server->settings->forceFill(['is_reachable' => true, 'is_usable' => true, 'is_image_scan_enabled' => true])->save();
        $destination = StandaloneDocker::where('server_id', $server->id)->firstOrFail();
        $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'team_id' => $team->id, 'name' => 'P']);
        $environment = $project->environments()->first();
        $environment->forceFill(['uuid' => 'env0000000000000000000001'])->save();
        $application = make(Application::class, [
            'uuid' => APPLICATION_UUID, 'name' => 'parity-app', 'environment_id' => $environment->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(),
            'git_repository' => 'coollabsio/coolify', 'git_branch' => 'main', 'build_pack' => 'dockerimage', 'ports_exposes' => '80', 'status' => 'running:healthy',
            'docker_registry_image_name' => 'nginx', 'docker_registry_image_tag' => '1.27.1',
        ]);
        $application->settings->forceFill(['is_image_scan_enabled' => true])->save();

        $s = $case['scan'];
        $findings = array_map(fn (Finding $f) => $f->toArray(), (new GrypeReportParser)->parse(grypePayload($s['rows'], null))['findings']);
        $scan = make(ImageScan::class, [
            'uuid' => 'scan000000000000000000001', 'server_id' => $server->id, 'image_id' => 'sha256:'.str_repeat('a', 64), 'repo_digest' => 'sha256:'.str_repeat('1', 64),
            'resource_type' => $application->getMorphClass(), 'resource_id' => $application->id, 'image_ref' => 'nginx:1.27.1',
            'status' => 'completed', 'summary' => ['eol_distro' => null, 'truncated' => false], 'findings' => $findings, 'candidates' => $s['candidates'],
            'builds_image' => false, 'is_baseline' => false, 'grype_db_built_at' => now()->subHours(6), 'scanned_at' => now()->subMinutes($s['scanned_minutes_ago']),
            'created_at' => now()->subMinutes($s['created_minutes_ago']),
        ]);
        $scan = ImageScan::query()->findOrFail($scan->id);
        $scan->setRelation('resource', $application);
        SecurityStatus::store($scan);
        $scan->save();

        if ($case['state'] !== null) {
            $st = $case['state'];
            DB::table('image_scan_notification_states')->insert([
                'resource_type' => $application->getMorphClass(), 'resource_id' => $application->id, 'team_id' => $team->id,
                'notified_ids' => json_encode($st['notified_ids'] ?? []), 'digest_ids' => json_encode($st['digest_ids'] ?? []), 'notified_candidates' => json_encode($st['notified_candidates'] ?? []),
                'is_baseline' => $st['is_baseline'], 'check_reported' => $st['check_reported'] ?? false, 'held_digests' => $st['held_digests'] ?? 0,
                'created_at' => now()->subDays(3), 'updated_at' => now(),
            ]);
        }
        $ignoreIds = [];
        foreach ($case['ignores'] ?? [] as $i) {
            $ignore = make(ImageScanIgnore::class, [
                'uuid' => $i['uuid'], 'team_id' => $team->id, 'resource_type' => $i['team_wide'] ? null : $application->getMorphClass(), 'resource_id' => $i['team_wide'] ? null : $application->id,
                'vulnerability_id' => $i['id'], 'package' => $i['package'], 'reason' => 'r', 'expires_at' => now()->addHours($i['expires_in_hours']), 'created_at' => now()->subDays(10),
            ]);
            $ignoreIds[$i['uuid']] = $ignore->id;
            if ($i['named'] ?? false) {
                Cache::put(ImageScanDigestJob::ignoreCacheKey($ignore), $ignore->expires_at->toIso8601String(), now()->addDays(30));
            }
        }
        if (isset($case['failures'])) {
            Cache::put("image-rescan:failures:{$server->id}", $case['failures'], now()->addDays(7));
        }

        (new ImageScanDigestJob($team))->handle();

        $digests = [];
        foreach ((fn () => $this->notifications)->call(Notification::getFacadeRoot()) as $byNotifiable) {
            foreach ($byNotifiable as $byKey) {
                foreach ($byKey as $class => $sent) {
                    foreach ($sent as $entry) {
                        $digests[] = $entry['notification']->digest;
                    }
                }
            }
        }
        $state = DB::table('image_scan_notification_states')->first();
        $out['runs'][$case['id']] = [
            'digests' => $digests,
            'state' => $state === null ? null : [
                'notified_ids' => json_decode($state->notified_ids, true),
                'digest_ids' => json_decode($state->digest_ids, true),
                'notified_candidates' => json_decode($state->notified_candidates, true),
                'is_baseline' => (bool) $state->is_baseline,
                'check_reported' => (bool) $state->check_reported,
                'held_digests' => (int) $state->held_digests,
            ],
            'ignores_named' => array_map(fn ($id) => Cache::get("image-scan-digest:ignore:{$id}"), $ignoreIds),
            'failures' => Cache::get("image-rescan:failures:{$server->id}"),
            'security_status' => data_get(ImageScan::query()->findOrFail($scan->id)->summary, 'security.status'),
        ];
    } finally {
        DB::rollBack();
    }
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
