<?php
// Runs Coolify's own VolumeBackupJob and VolumeBackupRecoveryJob (coollabsio/coolify@91b7e3e, Apache-2.0) over
// cases.json and prints goldens.json — nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// The application is booted as Coolify's own test suite boots it (the `testing` connection: SQLite in memory, every
// migration). Each case builds its team, server, destination, project, environment, owner (an Application, or a
// Service with its ServiceApplication), the backed-up volume or directory mount, the ScheduledVolumeBackup, its S3
// storages, earlier executions and throttles as real models and rows, and runs `(new VolumeBackupJob($backup))
// ->handle()` as a queue worker runs it (and failed() when it throws) — or, for a case with `recovery`,
// VolumeBackupRecoveryJob::recoverWithBounds() of its first execution. No server is contacted: Process::fake()
// answers every SSH process with what the case scripts and records the script it was given (for a process that gets
// its input on stdin — setMinioClientAlias() — the remote command and the input). The S3 storages point at
// ../database-backups/fake-s3.php, served on 127.0.0.1:9766 for the run, which records every request; the instance
// settings let a storage be on localhost. Sleep, notifications, events and the queue are Laravel's fakes, and time
// stands still.
//
// Output: { "now", "runs": { "<case id>": {
//    thrown       "<class>: <message>" when handle() threw
//    processes    every SSH process in order: { script [, stdin] [, output, errorOutput, exitCode] }
//    executions   every execution of the schedule afterwards, by id: uuid, status, message, size, filename,
//                 s3_storage (the storage's uuid), s3_uploaded, s3_storage_deleted, local_storage_deleted,
//                 stop_recovery_pending, s3_cleanup_pending, stop_container_ids, recovery_error,
//                 recovery_needs_attention, finished (whether finished_at is set)
//    replicas     every S3 replica afterwards: execution (its uuid), storage (its uuid), s3_uploaded, s3_storage_deleted, message
//    s3           the fake endpoint's requests: { method, uri }
//    notifications  [{ class, title? }], throttles [notification class], sleeps, queued [job class]
// } } }
//
// The uuids Coolify generates for this run's executions are random: each is written as {{execution:<n>}}, n counting
// the run's executions from 1, wherever it stands. The team's folder (str($team->name)->slug().'-'.$team->id) is
// written as {{team}}.

require __DIR__.'/../s3/aws-clock.php';

use App\Jobs\VolumeBackupJob;
use App\Jobs\VolumeBackupRecoveryJob;
use App\Models\Application;
use App\Models\InstanceSettings;
use App\Models\LocalFileVolume;
use App\Models\LocalPersistentVolume;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\S3Storage;
use App\Models\ScheduledVolumeBackup;
use App\Models\ScheduledVolumeBackupExecution;
use App\Models\Server;
use App\Models\Service;
use App\Models\ServiceApplication;
use App\Models\StandaloneDocker;
use App\Models\Team;
use App\Rules\SafeWebhookUrl;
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

$scratch = sys_get_temp_dir().'/freeploy-volume-backup-goldens-'.getmypid();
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

// The fake S3 endpoint.
$s3Log = $scratch.'/s3.jsonl';
touch($s3Log);
$server = proc_open(['php', '-S', '127.0.0.1:9766', __DIR__.'/../database-backups/fake-s3.php'], [0 => ['file', '/dev/null', 'r'], 1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes, null, ['FAKE_S3_LOG' => $s3Log, 'PATH' => getenv('PATH')]);
register_shutdown_function(fn () => proc_terminate($server));
for ($i = 0; $i < 50 && @fsockopen('127.0.0.1', 9766) === false; $i++) {
    usleep(100_000);
}
SafeWebhookUrl::resolveHostsUsing(fn (string $host): array => $host === 'localhost' ? ['127.0.0.1'] : ['93.184.216.34']);
$takeS3 = function () use ($s3Log): array {
    $lines = array_filter(explode("\n", (string) file_get_contents($s3Log)));
    file_put_contents($s3Log, '');

    return array_values(array_map(fn ($l) => array_intersect_key(json_decode($l, true), array_flip(['method', 'uri'])), $lines));
};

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

/** A shell word as escapeshellarg() wrote it, read back. */
function shellWord(string $word): string
{
    return str_replace("'\\''", "'", substr($word, 1, -1));
}

/**
 * The remote side of one faked SSH process: a command batch on the remote shell's stdin, or a remote command with its
 * own stdin (generateSshStdinCommand). Null for the host key probe.
 */
function remoteSide(PendingProcess $process): ?array
{
    $command = is_array($process->command) ? implode(' ', $process->command) : (string) $process->command;
    $input = is_string($process->input) ? $process->input : null;
    if (str_ends_with($command, "exec bash -se; else exec sh -se; fi\"'")) {
        return ['script' => substr((string) $input, 0, -strlen(PHP_EOL))];
    }
    if (preg_match("/ -- '[^']*'@'[^']*' (.*)\\z/s", $command, $match) === 1) {
        if ($match[1] === 'true') {
            return null;
        }

        return ['script' => shellWord($match[1]), 'stdin' => $input];
    }
    throw new RuntimeException("Not an SSH command: {$command}");
}

function run(array $case, callable $takeS3): array
{
    Server::flushIdentityMap();
    Cache::flush();
    Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
    Queue::fake();
    Notification::fake();
    Sleep::fake();
    Event::fake([App\Events\BackupCreated::class]);
    $takeS3();

    $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
    DB::table('discord_notification_settings')->where('team_id', $team->id)->update(['discord_enabled' => true, 'discord_webhook_url' => 'https://discord.com/api/webhooks/1/x', 'backup_success_discord_notifications' => true, 'backup_failure_discord_notifications' => true]);
    $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
    $server = make(Server::class, ['uuid' => 'srv0000000000000000000001', 'team_id' => $team->id, 'private_key_id' => $key->id] + $case['server']);
    $server->settings->forceFill($case['serverSettings'])->save();
    $destination = StandaloneDocker::where('server_id', $server->id)->firstOrFail();
    $destination->forceFill(['uuid' => 'dst0000000000000000000001'] + $case['destination'])->save();
    $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'team_id' => $team->id] + $case['project']);
    $environment = $project->environments()->first();
    $environment->forceFill(['uuid' => 'env0000000000000000000001'] + $case['environment'])->save();
    if ($case['owner'] === 'service') {
        $service = make(Service::class, ['uuid' => SERVICE_UUID, 'environment_id' => $environment->id, 'server_id' => $server->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(), 'docker_compose_raw' => 'services: {}'] + $case['service']);
        $owner = make(ServiceApplication::class, ['uuid' => 'g1paritywebapplication01', 'service_id' => $service->id] + $case['serviceApplication']);
    } else {
        $owner = make(Application::class, [
            'uuid' => APPLICATION_UUID, 'name' => 'parity-app', 'environment_id' => $environment->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(),
            'git_repository' => 'coollabsio/coolify', 'git_branch' => 'main', 'build_pack' => 'nixpacks', 'ports_exposes' => '80',
        ]);
    }
    // The target as rows: LocalFileVolume::created() would write the directory on the server.
    $t = $case['target'];
    if ($t['kind'] === 'directory') {
        $targetId = DB::table('local_file_volumes')->insertGetId(['uuid' => $t['uuid'], 'fs_path' => $t['fs_path'], 'mount_path' => '/data', 'is_directory' => true, 'is_host_file' => false, 'resource_type' => $owner->getMorphClass(), 'resource_id' => $owner->id, 'created_at' => NOW, 'updated_at' => NOW]);
        $targetType = LocalFileVolume::class;
    } else {
        $targetId = DB::table('local_persistent_volumes')->insertGetId(['uuid' => $t['uuid'], 'name' => $t['name'], 'mount_path' => '/data', 'host_path' => $t['host_path'], 'resource_type' => $owner->getMorphClass(), 'resource_id' => $owner->id, 'created_at' => NOW, 'updated_at' => NOW]);
        $targetType = LocalPersistentVolume::class;
    }

    $backup = make(ScheduledVolumeBackup::class, ['team_id' => $team->id, 'backupable_type' => (new $targetType)->getMorphClass(), 'backupable_id' => $targetId] + $case['backup']);
    $storageIds = [];
    foreach ($case['storages'] as $s) {
        $storageIds[] = make(S3Storage::class, $s + ['team_id' => $team->id, 'type' => 's3', 'is_usable' => true, 'unusable_email_sent' => false, 'use_path_style_endpoint' => true, 'skip_tls_verification' => false])->id;
    }
    if ($storageIds !== []) {
        $backup->syncS3Storages($storageIds);
    }
    foreach ($case['throttles'] as $notification) {
        DB::table('notification_throttles')->insert(['notifiable_type' => $backup->getMorphClass(), 'notifiable_id' => $backup->id, 'notification' => $notification, 'sent_at' => '2026-11-19 10:00:00']);
    }
    $given = [];
    foreach ($case['executions'] as $x) {
        $replica = $x['replica'] ?? null;
        unset($x['replica']);
        $id = DB::table('scheduled_volume_backup_executions')->insertGetId($x + ['scheduled_volume_backup_id' => $backup->id, 'updated_at' => $x['created_at'], 'finished_at' => $x['created_at'], 'local_storage_deleted' => false, 's3_storage_id' => $storageIds[0] ?? null]);
        $given[] = $id;
        if ($replica !== null) {
            DB::table('volume_backup_s3_replicas')->insert(['execution_id' => $id, 's3_storage_id' => $storageIds[0], 's3_uploaded' => $replica, 's3_storage_deleted' => false, 'created_at' => $x['created_at'], 'updated_at' => $x['created_at']]);
            DB::table('scheduled_volume_backup_executions')->where('id', $id)->update(['s3_uploaded' => $replica]);
        }
    }

    $processes = [];
    $matched = [];
    Process::fake(function (PendingProcess $process) use (&$processes, &$matched, $case) {
        $side = remoteSide($process);
        if ($side === null) {
            return Process::result();
        }
        $answer = ['output' => '', 'errorOutput' => '', 'exitCode' => 0];
        foreach ($case['responses'] as $index => $rule) {
            if (! str_contains($side['script'], $rule['match'])) {
                continue;
            }
            $matched[$index] = ($matched[$index] ?? 0) + 1;
            $given = isset($rule['sequence']) ? ($rule['sequence'][$matched[$index] - 1] ?? end($rule['sequence'])) : $rule;
            $answer = array_merge($answer, array_intersect_key($given, $answer));
            break;
        }
        $processes[] = $side + array_filter($answer, fn ($value) => $value !== '' && $value !== 0);

        return Process::result(output: $answer['output'], errorOutput: $answer['errorOutput'], exitCode: $answer['exitCode']);
    });

    $thrown = null;
    if ($case['recovery'] ?? false) {
        VolumeBackupRecoveryJob::recoverWithBounds(ScheduledVolumeBackupExecution::findOrFail($given[0]));
    } else {
        $job = new VolumeBackupJob(ScheduledVolumeBackup::findOrFail($backup->id));
        try {
            $job->handle();
        } catch (Throwable $e) {
            $thrown = get_class($e).': '.$e->getMessage();
            $job->failed($e);
        }
    }

    $executions = DB::table('scheduled_volume_backup_executions')->where('scheduled_volume_backup_id', $backup->id)->orderBy('id')->get();
    $masks = ["/volumes/team-{$team->id}/" => '/volumes/{{team}}/', "/volumes/team-{$team->id}'" => "/volumes/{{team}}'"];
    $n = 0;
    foreach ($executions as $x) {
        if (! in_array($x->id, $given, true)) {
            $masks[$x->uuid] = '{{execution:'.(++$n).'}}';
        }
    }
    $mask = fn (?string $text): ?string => $text === null ? null : strtr($text, $masks);
    $uuidOf = fn ($id) => $mask((string) DB::table('scheduled_volume_backup_executions')->where('id', $id)->value('uuid'));
    $storageUuid = fn ($id) => $id === null ? null : S3Storage::find($id)?->uuid;
    $notifications = [];
    foreach ((fn () => $this->notifications)->call(Notification::getFacadeRoot()) as $byNotifiable) {
        foreach ($byNotifiable as $byKey) {
            foreach ($byKey as $nclass => $sent) {
                foreach ($sent as $entry) {
                    $note = $entry['notification'];
                    $notifications[] = array_filter([
                        'class' => str_replace('App\\Notifications\\', '', $nclass),
                        'warning' => isset($note->warning) ? $mask($note->warning) : null,
                        'uploadFailed' => $note->uploadFailed ?? null,
                        'output' => isset($note->output) ? $mask($note->output) : null,
                        'title' => $note->title ?? null,
                    ], fn ($v) => $v !== null);
                }
            }
        }
    }
    $sleeps = (function () {
        return array_map(fn ($interval) => $interval->totalMilliseconds, static::$sequence);
    })->bindTo(null, Sleep::class)();
    $queued = [];
    foreach (Queue::pushedJobs() as $class => $jobs) {
        foreach ($jobs as $_) {
            $queued[] = class_basename($class);
        }
    }

    return [
        'thrown' => $thrown === null ? null : $mask($thrown),
        'processes' => array_map(fn ($p) => array_map(fn ($v) => is_string($v) ? $mask($v) : $v, $p), $processes),
        'executions' => $executions->map(fn ($x) => [
            'uuid' => $mask($x->uuid),
            'status' => $x->status,
            'message' => $mask($x->message),
            'size' => (string) $x->size,
            'filename' => $mask($x->filename),
            's3_storage' => $storageUuid($x->s3_storage_id),
            's3_uploaded' => $x->s3_uploaded === null ? null : (bool) $x->s3_uploaded,
            's3_storage_deleted' => (bool) $x->s3_storage_deleted,
            'local_storage_deleted' => (bool) $x->local_storage_deleted,
            'stop_recovery_pending' => (bool) $x->stop_recovery_pending,
            's3_cleanup_pending' => (bool) $x->s3_cleanup_pending,
            'stop_container_ids' => $x->stop_container_ids === null ? null : json_decode($x->stop_container_ids, true),
            'recovery_error' => $x->recovery_error,
            'recovery_needs_attention' => (bool) $x->recovery_needs_attention,
            'finished' => $x->finished_at !== null,
        ])->all(),
        'replicas' => DB::table('volume_backup_s3_replicas')->orderBy('id')->get()->map(fn ($r) => [
            'execution' => $uuidOf($r->execution_id),
            'storage' => $storageUuid($r->s3_storage_id),
            's3_uploaded' => $r->s3_uploaded === null ? null : (bool) $r->s3_uploaded,
            's3_storage_deleted' => (bool) $r->s3_storage_deleted,
            'message' => $mask($r->message),
        ])->all(),
        's3' => array_map(fn ($r) => ['method' => $r['method'], 'uri' => $mask($r['uri'])], $takeS3()),
        'notifications' => $notifications,
        'throttles' => DB::table('notification_throttles')->orderBy('id')->pluck('notification')->map(fn ($c) => str_replace('App\\Notifications\\', '', $c))->all(),
        'sleeps' => $sleeps,
        'queued' => $queued,
    ];
}

$file = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = ['now' => Carbon::parse(NOW, 'UTC')->toJSON(), 'runs' => []];
Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
DB::table('instance_settings')->where('id', 0)->update(['webhook_allowed_internal_hosts' => json_encode(['localhost']), 'webhook_allow_localhost' => true]);
foreach ($file['runs'] as $case) {
    if (! str_starts_with($case['id'], $only)) {
        continue;
    }
    $full = merged($file['defaults'], $case);
    $full['responses'] = array_merge($case['responses'] ?? [], $file['defaults']['responses']);
    DB::beginTransaction();
    try {
        $out['runs'][$case['id']] = run($full, $takeS3);
    } finally {
        DB::rollBack();
    }
}
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
