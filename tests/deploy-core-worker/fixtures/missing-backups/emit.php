<?php
// Runs Coolify's own CheckMissingDatabaseBackupsJob (coollabsio/coolify@91b7e3e, Apache-2.0) over a fixed world and
// prints goldens.json — nothing here is a port. Usage:
//
//   php emit.php <coolify root with vendor/ and a .env> > goldens.json
//
// The application is booted as Coolify's test suite boots it (the `testing` connection: SQLite in memory, every
// migration). Two teams: team A with Discord on for backup_failure, team B with no channel. One PostgreSQL database
// per schedule (so a schedule's database can be deleted on its own). The schedules (by uuid):
//
//   never-ran        enabled, 1 day, created 3 days ago, no execution
//   recent           enabled, 2 days, last_execution_at 1 day ago
//   old-log          enabled, 2 days, last_execution_at null, one execution 5 days ago (latest_log)
//   disabled         disabled, 1 day, created 9 days ago
//   off              enabled, 0 days, created 9 days ago
//   gone-described   enabled, 1 day, created 4 days ago, its database soft-deleted, description "nightly"
//   gone             enabled, 1 day, created 4 days ago, its database soft-deleted, no description
//   edge             enabled, 2 days, last_execution_at exactly 2 days ago
//   no-channel       team B, enabled, 1 day, created 3 days ago
//
// Steps, time frozen at each: (1) the job at NOW; (2) the job again at NOW + 1 h; (3) a new execution of never-ran
// at NOW + 2 h (created through the model, so its hook sets last_execution_at), then the job at NOW + 3 days.
// After each step: the notifications sent ({ backup, class, webhook: toWebhook(), telegram, discord description }) and
// the throttle rows ({ backup, sent_at }).

use App\Jobs\CheckMissingDatabaseBackupsJob;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\ScheduledDatabaseBackup;
use App\Models\ScheduledDatabaseBackupExecution;
use App\Models\Server;
use App\Models\StandaloneDocker;
use App\Models\StandalonePostgresql;
use App\Models\Team;
use App\Notifications\Database\BackupMissing;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Notification;
use Illuminate\Support\Facades\Queue;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$scratch = sys_get_temp_dir().'/freeploy-missing-backup-goldens-'.getmypid();
@mkdir($scratch, 0700, true);
config(['constants.ssh.mux_enabled' => false, 'filesystems.disks.ssh-keys.root' => $scratch.'/keys', 'broadcasting.default' => 'null', 'queue.default' => 'sync', 'cache.default' => 'array']);
Illuminate\Support\Facades\Artisan::call('migrate:fresh', ['--force' => true]);

const NOW = '2026-11-20 10:11:12';
$at = fn (string $modify = ''): Carbon => $modify === '' ? Carbon::parse(NOW, 'UTC') : Carbon::parse(NOW, 'UTC')->modify($modify);
Carbon::setTestNow($at());
Queue::fake();

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

$key = file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh');
$teams = [];
foreach (['A' => true, 'B' => false] as $name => $discord) {
    $team = make(Team::class, ['name' => "Team {$name}", 'personal_team' => false]);
    DB::table('discord_notification_settings')->where('team_id', $team->id)->update(['discord_enabled' => $discord, 'discord_webhook_url' => $discord ? 'https://discord.com/api/webhooks/1/x' : null, 'backup_failure_discord_notifications' => true]);
    $pk = make(PrivateKey::class, ['uuid' => "key{$name}", 'name' => 'key', 'team_id' => $team->id, 'private_key' => $key]);
    $server = make(Server::class, ['uuid' => "srv{$name}", 'name' => "srv{$name}", 'ip' => '10.0.0.'.count($teams) + 1, 'team_id' => $team->id, 'private_key_id' => $pk->id]);
    $destination = StandaloneDocker::where('server_id', $server->id)->firstOrFail();
    $project = make(Project::class, ['uuid' => "prj{$name}", 'name' => 'p', 'team_id' => $team->id]);
    $teams[$name] = ['team' => $team, 'destination' => $destination, 'environment' => $project->environments()->first()];
}

$cases = [
    ['uuid' => 'never-ran', 'team' => 'A', 'enabled' => true, 'days' => 1, 'created' => '-3 days'],
    ['uuid' => 'recent', 'team' => 'A', 'enabled' => true, 'days' => 2, 'created' => '-10 days', 'last' => '-1 day'],
    ['uuid' => 'old-log', 'team' => 'A', 'enabled' => true, 'days' => 2, 'created' => '-10 days', 'log' => '-5 days'],
    ['uuid' => 'disabled', 'team' => 'A', 'enabled' => false, 'days' => 1, 'created' => '-9 days'],
    ['uuid' => 'off', 'team' => 'A', 'enabled' => true, 'days' => 0, 'created' => '-9 days'],
    ['uuid' => 'gone-described', 'team' => 'A', 'enabled' => true, 'days' => 1, 'created' => '-4 days', 'gone' => true, 'description' => 'nightly'],
    ['uuid' => 'gone', 'team' => 'A', 'enabled' => true, 'days' => 1, 'created' => '-4 days', 'gone' => true],
    ['uuid' => 'edge', 'team' => 'A', 'enabled' => true, 'days' => 2, 'created' => '-10 days', 'last' => '-2 days'],
    ['uuid' => 'no-channel', 'team' => 'B', 'enabled' => true, 'days' => 1, 'created' => '-3 days'],
];
$world = [];
foreach ($cases as $i => $c) {
    $t = $teams[$c['team']];
    $database = make(StandalonePostgresql::class, ['uuid' => 'db-'.$c['uuid'], 'name' => 'pg-'.$c['uuid'], 'postgres_password' => 'secret', 'environment_id' => $t['environment']->id, 'destination_id' => $t['destination']->id, 'destination_type' => $t['destination']->getMorphClass()]);
    $created = $at($c['created']);
    $id = DB::table('scheduled_database_backups')->insertGetId([
        'uuid' => $c['uuid'], 'team_id' => $t['team']->id, 'enabled' => $c['enabled'], 'frequency' => '0 0 * * *', 'database_type' => StandalonePostgresql::class, 'database_id' => $database->id,
        'missing_backup_notification_days' => $c['days'], 'description' => $c['description'] ?? null,
        'last_execution_at' => isset($c['last']) ? $at($c['last'])->toDateTimeString() : null, 'created_at' => $created->toDateTimeString(), 'updated_at' => $created->toDateTimeString(),
    ]);
    if (isset($c['log'])) {
        DB::table('scheduled_database_backup_executions')->insert(['uuid' => 'x-'.$c['uuid'], 'scheduled_database_backup_id' => $id, 'status' => 'success', 'database_name' => 'postgres', 'created_at' => $at($c['log'])->toDateTimeString(), 'updated_at' => $at($c['log'])->toDateTimeString(), 'local_storage_deleted' => false]);
    }
    if ($c['gone'] ?? false) {
        $database->delete();
    }
    $world[$c['uuid']] = $id;
}
$uuidOf = array_flip($world);

$step = function () use ($uuidOf): array {
    Notification::fake();
    (new CheckMissingDatabaseBackupsJob)->handle();
    $sent = [];
    foreach ((fn () => $this->notifications)->call(Notification::getFacadeRoot()) as $byNotifiable) {
        foreach ($byNotifiable as $byKey) {
            foreach ($byKey as $nclass => $entries) {
                foreach ($entries as $entry) {
                    /** @var BackupMissing $note */
                    $note = $entry['notification'];
                    $sent[] = ['backup' => $note->backup->uuid, 'class' => class_basename($nclass), 'webhook' => $note->toWebhook(), 'telegram' => $note->toTelegram()['message'], 'discord' => $note->toDiscord()->description];
                }
            }
        }
    }
    usort($sent, fn ($a, $b) => strcmp($a['backup'], $b['backup']));
    $throttles = DB::table('notification_throttles')->where('notification', BackupMissing::class)->orderBy('notifiable_id')->get()
        ->map(fn ($t) => ['backup' => $uuidOf[$t->notifiable_id], 'sent_at' => Carbon::parse($t->sent_at)->utc()->toDateTimeString()])->all();

    return ['notifications' => $sent, 'throttles' => $throttles];
};

$out = ['now' => NOW, 'steps' => []];
$out['steps'][] = ['at' => $at()->toDateTimeString()] + $step();
Carbon::setTestNow($at('+1 hour'));
$out['steps'][] = ['at' => $at('+1 hour')->toDateTimeString()] + $step();
Carbon::setTestNow($at('+2 hours'));
ScheduledDatabaseBackupExecution::create(['uuid' => 'x-never-ran', 'scheduled_database_backup_id' => $world['never-ran'], 'status' => 'success', 'database_name' => 'postgres']);
Carbon::setTestNow($at('+3 days'));
$out['steps'][] = ['at' => $at('+3 days')->toDateTimeString(), 'before' => 'an execution of never-ran at '.$at('+2 hours')->toDateTimeString()] + $step();

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
