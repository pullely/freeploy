<?php
// Runs Coolify's own version check and scan notification code (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json
// and prints goldens.json — nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// The application is booted as Coolify's test suite boots it (the `testing` connection: SQLite in memory, every
// migration). Parts:
//
//   tags       TagSelector::select() and isVersion() of each current tag and tag list
//   evaluator  CandidateEvaluator over two Grype reports (GrypeReportParser): isBetter, fixedIds, the counts of the fixed,
//              added, the shared IDs, the relevant IDs
//   registry   DockerRegistryLogins::singleRegistryConfig() of each Docker config
//   runs       RefreshCandidates::run($scan) for each case: its team, server, destination, project, the application, the
//              scan's SBOM row and scan row (findings from GrypeReportParser over the case's rows) and the notification
//              state as real rows; Process::fake() answers every SSH process with what the case scripts and records it
//   after      ScanNotifications::afterScan($scan, null, candidateCheck, checkGaveUp) on the same world
//
// Each run records every SSH process, the stored `candidates`, the server's SBOM rows and daily count, the notification
// state afterwards, the notifications (ExploitedProblemFound's fields) and the queued jobs. Time stands still.

use App\Actions\ImageScan\RefreshCandidates;
use App\Actions\ImageScan\ScanImage;
use App\Models\Application;
use App\Models\ApplicationDeploymentQueue;
use App\Models\ImageSbom;
use App\Models\ImageScan;
use App\Models\ImageScanNotificationState;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\Server;
use App\Models\StandaloneDocker;
use App\Models\Team;
use App\Services\DockerRegistryLogins;
use App\Services\ImageScan\CandidateEvaluator;
use App\Services\ImageScan\Finding;
use App\Services\ImageScan\GrypeReportParser;
use App\Services\ImageScan\IgnoreMatcher;
use App\Services\ImageScan\RelevanceRules;
use App\Services\ImageScan\ScanNotifications;
use App\Services\ImageScan\SecurityRules;
use App\Services\ImageScan\TagSelector;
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
use Illuminate\Support\Str;

[$root, $casesFile] = [$argv[1], $argv[2]];
$only = $argv[3] ?? '';
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$scratch = sys_get_temp_dir().'/freeploy-candidates-goldens-'.getmypid();
@mkdir($scratch, 0700, true);
config([
    'constants.ssh.mux_enabled' => false,
    'filesystems.disks.ssh-keys.root' => $scratch.'/keys',
    'filesystems.disks.ssh-mux.root' => $scratch.'/mux',
    'broadcasting.default' => 'null',
    'queue.default' => 'sync',
    'cache.default' => 'array',
    'app.url' => 'https://coolify.example',
]);

const NOW = '2026-11-20 10:11:12';
const APPLICATION_UUID = 'a1parityimageapp00000001';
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

/** @return list<array<string, mixed>> */
function findingsOf(string $payload): array
{
    return array_map(fn (Finding $f) => $f->toArray(), (new GrypeReportParser)->parse($payload)['findings']);
}

function grypePayload(array $rows, ?array $eol): string
{
    return implode("\n", [json_encode(['eol' => $eol]), ...array_map(fn ($r) => json_encode($r, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), $rows)]);
}

/** The case's world as rows; answers [the scan, the server, the team]. */
function world(array $case): array
{
    Server::flushIdentityMap();
    Cache::flush();
    Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
    Queue::fake();
    Notification::fake();
    Sleep::fake();
    Event::fake([App\Events\ImageScanUpdated::class]);

    $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
    DB::table('discord_notification_settings')->where('team_id', $team->id)->update(['discord_enabled' => true, 'discord_webhook_url' => 'https://discord.com/api/webhooks/1/x', 'image_vulnerabilities_discord_notifications' => true]);
    $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
    $server = make(Server::class, ['uuid' => 's1parityserveruuid000001', 'name' => 'parity-server', 'ip' => '203.0.113.10', 'team_id' => $team->id, 'private_key_id' => $key->id, 'user' => 'root']);
    $server->settings->forceFill([
        'is_reachable' => true, 'is_usable' => true, 'is_image_scan_enabled' => true,
        'image_candidate_scans_today' => $case['daily_today'] ?? 0, 'image_candidate_scans_date' => isset($case['daily_today']) ? Carbon::now()->toDateString() : null,
    ])->save();
    $destination = StandaloneDocker::where('server_id', $server->id)->firstOrFail();
    $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'team_id' => $team->id, 'name' => 'P']);
    $environment = $project->environments()->first();
    $a = $case['app'];
    $application = make(Application::class, [
        'uuid' => APPLICATION_UUID, 'name' => 'parity-app', 'environment_id' => $environment->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(),
        'git_repository' => 'coollabsio/coolify', 'git_branch' => 'main', 'build_pack' => $a['build_pack'], 'ports_exposes' => '80', 'status' => 'running:healthy',
        'docker_registry_image_name' => $a['image'], 'docker_registry_image_tag' => $a['tag'],
    ]);
    $application->settings->forceFill(['is_image_scan_enabled' => true])->save();

    $s = $case['scan'];
    $deploymentId = null;
    if ($s['deployment'] ?? false) {
        $deploymentId = make(ApplicationDeploymentQueue::class, ['application_id' => (string) $application->id, 'deployment_uuid' => 'dep0000000000000000000001', 'pull_request_id' => 0, 'status' => 'finished', 'server_id' => $server->id])->id;
    }
    $sbom = make(ImageSbom::class, ['server_id' => $server->id, 'image_id' => $s['image_id'], 'platform' => 'linux/amd64', 'packages' => [], 'packages_truncated' => false, 'last_used_at' => now()->subDay()]);
    foreach ($case['sboms'] ?? [] as $c) {
        make(ImageSbom::class, ['server_id' => $server->id, 'image_id' => 'sha256:'.str_repeat($c, 64), 'platform' => 'linux/amd64', 'packages' => [], 'packages_truncated' => false, 'last_used_at' => now()->subDay()]);
    }
    $scan = make(ImageScan::class, [
        'uuid' => 'scan000000000000000000001', 'server_id' => $server->id, 'image_sbom_id' => $sbom->id, 'image_id' => $s['image_id'], 'repo_digest' => $s['repo_digest'],
        'resource_type' => $application->getMorphClass(), 'resource_id' => $application->id, 'image_ref' => $s['image_ref'], 'deployment_queue_id' => $deploymentId,
        'status' => 'completed', 'summary' => ['eol_distro' => $s['eol'], 'truncated' => false], 'findings' => findingsOf(grypePayload($s['rows'], $s['eol'])),
        'candidates' => $s['candidates'], 'base_image_ref' => $s['base_image_ref'], 'builds_image' => $s['builds_image'], 'is_baseline' => false,
        'grype_db_built_at' => now()->subHours(6), 'scanned_at' => now()->subMinutes($s['scanned_minutes_ago']),
    ]);
    if ($case['state'] !== null) {
        $st = $case['state'];
        DB::table('image_scan_notification_states')->insert([
            'resource_type' => $application->getMorphClass(), 'resource_id' => $application->id, 'team_id' => $team->id,
            'notified_ids' => json_encode($st['notified_ids']), 'digest_ids' => json_encode([]), 'notified_candidates' => json_encode([]),
            'is_baseline' => $st['is_baseline'], 'baseline_deployment_queue_id' => ($st['baseline_deployment'] ?? false) ? $deploymentId : null,
            'created_at' => now()->subMinutes($st['created_minutes_ago'] ?? 600), 'updated_at' => now(),
        ]);
    }
    if ($case['lock_held'] ?? false) {
        Cache::lock("image-scan:{$server->id}", 600, 'someone-else')->get();
    }

    return [ImageScan::query()->findOrFail($scan->id), $server, $team];
}

function fakeProcesses(array $case, array &$processes): void
{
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
}

function outcome(ImageScan $scan, Server $server): array
{
    $notifications = [];
    foreach ((fn () => $this->notifications)->call(Notification::getFacadeRoot()) as $byNotifiable) {
        foreach ($byNotifiable as $byKey) {
            foreach ($byKey as $class => $sent) {
                foreach ($sent as $entry) {
                    $n = $entry['notification'];
                    $notifications[] = ['class' => class_basename($class)] + array_intersect_key(get_object_vars($n), array_flip(['resourceName', 'resourceUuid', 'url', 'count', 'exploited', 'action', 'checkIncomplete', 'why']));
                }
            }
        }
    }
    $jobs = [];
    foreach (Queue::pushedJobs() as $class => $pushed) {
        foreach ($pushed as $p) {
            $job = $p['job'];
            $jobs[] = ['class' => class_basename($class)] + ($job instanceof App\Jobs\ImageScanAlertCheckJob ? ['scanId' => $job->scanId === $scan->id ? 'scan' : $job->scanId, 'scannedAt' => $job->scannedAt] : []);
        }
    }
    $state = DB::table('image_scan_notification_states')->first();
    $fresh = ImageScan::query()->findOrFail($scan->id);

    return [
        'candidates' => $fresh->candidates,
        'sboms' => ImageSbom::query()->where('server_id', $server->id)->orderBy('id')->get()->map(fn ($s) => ['image_id' => $s->image_id, 'platform' => $s->platform, 'packages' => count((array) $s->packages), 'packages_truncated' => (bool) $s->packages_truncated, 'touched' => $s->last_used_at->eq(now())])->all(),
        'daily' => ['today' => (int) $server->settings()->value('image_candidate_scans_today'), 'date' => $server->settings()->value('image_candidate_scans_date')],
        'state' => $state === null ? null : [
            'notified_ids' => json_decode($state->notified_ids, true),
            'digest_ids' => json_decode($state->digest_ids, true),
            'notified_candidates' => json_decode($state->notified_candidates, true),
            'is_baseline' => (bool) $state->is_baseline,
            'baseline_deployment' => $state->baseline_deployment_queue_id !== null,
        ],
        'notifications' => $notifications,
        'jobs' => $jobs,
    ];
}

$file = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = ['now' => Carbon::parse(NOW, 'UTC')->toIso8601String(), 'tags' => [], 'evaluator' => [], 'registry' => [], 'runs' => [], 'after' => []];

$selector = new TagSelector;
foreach ($file['tags'] as $c) {
    $out['tags'][$c['id']] = ['isVersion' => $selector->isVersion($c['current'])] + $selector->select($c['current'], $c['tags']);
}

$parser = new GrypeReportParser;
$evaluator = new CandidateEvaluator;
foreach ($file['evaluator'] as $c) {
    $current = $parser->parse($c['current'])['findings'];
    $candidate = $parser->parse($c['candidate'])['findings'];
    $rules = new RelevanceRules(IgnoreMatcher::fromIgnores(collect()), $c['countMedium']);
    $relevant = $evaluator->relevant($current, $rules);
    $out['evaluator'][$c['id']] = [
        'isBetter' => $evaluator->isBetter($current, $candidate, $rules, $c['currentEol'] ?? null, $c['candidateEol'] ?? null),
        'fixedIds' => $evaluator->fixedIds($current, $candidate, $rules->withAllMediums()),
        'fixes' => $evaluator->counts($evaluator->fixed($relevant, $candidate)),
        'added' => $evaluator->added($relevant, $candidate, $rules),
        'left' => $evaluator->counts($evaluator->relevant($candidate, $rules)),
        'shared' => array_map(fn (Finding $f) => $f->id, $evaluator->shared($current, $candidate)),
        'signal' => array_map(fn (Finding $f) => SecurityRules::exploitSignal($f), $current),
    ];
}

foreach ($file['registry'] as $c) {
    $out['registry'][$c['id']] = DockerRegistryLogins::singleRegistryConfig($c['config'], $c['registry']);
}

Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
// Str::random() of the run id: fixed, so the scripts can be compared.
Str::createRandomStringsUsing(fn (int $length) => str_repeat('r', $length));

foreach ($file['runs'] as $case) {
    if (! str_starts_with($case['id'], $only)) {
        continue;
    }
    DB::beginTransaction();
    try {
        [$scan, $server] = world($case);
        $processes = [];
        fakeProcesses($case, $processes);
        $thrown = null;
        try {
            RefreshCandidates::run($scan);
        } catch (Throwable $e) {
            $thrown = get_class($e).': '.$e->getMessage();
        }
        $out['runs'][$case['id']] = ['thrown' => $thrown, 'processes' => $processes] + outcome($scan, $server);
        // The array store keeps locks apart from its items: Cache::flush() does not free them.
        Cache::lock("image-scan:{$server->id}")->forceRelease();
    } finally {
        DB::rollBack();
    }
}

foreach ($file['after'] as $case) {
    if (! str_starts_with($case['id'], $only)) {
        continue;
    }
    DB::beginTransaction();
    try {
        [$scan, $server] = world($case + ['responses' => []]);
        ScanNotifications::afterScan($scan, null, (bool) ($case['options']['candidateCheck'] ?? false), (bool) ($case['options']['checkGaveUp'] ?? false));
        $out['after'][$case['id']] = outcome($scan, $server);
    } finally {
        DB::rollBack();
    }
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
