<?php
// Emits what coollabsio/coolify@91b7e3e (Apache-2.0) runs on a server when a private key is rotated (DP-170):
// AuthorizedKeys::add($server, $newKey, $oldKey) and AuthorizedKeys::undoAdd(…), and PrivateKey::authorizedKeysLine()
// of the new key. Nothing in here is a port. Usage:
//
//   php rotate-emit.php <coolify root with vendor/ and a .env> > rotate-goldens.json
//
// The application is booted as Coolify's test suite boots it (SQLite in memory, every migration); a team, two keys
// (../ssh-keys/ed25519.openssh as the old one, ../ssh-keys/rsa2048.openssh as the new one) and a server are real
// rows. Process::fake() answers every SSH process and records the batch it was given on its stdin. config('app.id')
// is set to INSTANCE, which authorizedKeysLine() hashes into the line's comment.
//
// Output: { instance, newKeyUuid, authorizedKeysLine, add, undoAdd } — each batch as the remote shell reads it (the
// commands joined by line breaks; the awk program spans several lines).

use App\Actions\Server\AuthorizedKeys;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Server;
use App\Models\Team;
use Illuminate\Process\PendingProcess;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Process;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

const INSTANCE = 'https://app.freeploy.io';
$scratch = sys_get_temp_dir().'/freeploy-rotate-goldens-'.getmypid();
@mkdir($scratch, 0700, true);
config([
    'app.id' => INSTANCE,
    'constants.ssh.mux_enabled' => false,
    'filesystems.disks.ssh-keys.root' => $scratch.'/keys',
    'filesystems.disks.ssh-mux.root' => $scratch.'/mux',
]);
Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

$team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
$old = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'old', 'team_id' => $team->id, 'private_key' => file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh')]);
$new = make(PrivateKey::class, ['uuid' => 'key0000000000000000000002', 'name' => 'new', 'team_id' => $team->id, 'private_key' => file_get_contents(__DIR__.'/../ssh-keys/rsa2048.openssh')]);
$server = make(Server::class, ['uuid' => 'srv0000000000000000000001', 'name' => 'srv', 'ip' => '203.0.113.7', 'user' => 'root', 'port' => 22, 'team_id' => $team->id, 'private_key_id' => $old->id]);

$batches = [];
Process::fake(function (PendingProcess $process) use (&$batches) {
    $command = is_array($process->command) ? implode(' ', $process->command) : (string) $process->command;
    if (str_ends_with($command, "exec bash -se; else exec sh -se; fi\"'")) {
        $batches[] = substr((string) $process->input, 0, -strlen(PHP_EOL));
    }

    return Process::result();
});

AuthorizedKeys::add($server, $new, $old);
$add = array_pop($batches);
AuthorizedKeys::undoAdd($server, $new, $old);
$undo = array_pop($batches);

echo json_encode([
    'instance' => INSTANCE,
    'newKeyUuid' => $new->uuid,
    'authorizedKeysLine' => $new->authorizedKeysLine(),
    'add' => $add,
    'undoAdd' => $undo,
], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
