<?php
// Runs Coolify's own DeleteServer action (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints
// goldens.json — nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/> cases.json > goldens.json
//
// It boots the Laravel application as Coolify's test suite does (sqlite in memory, the migrations run), builds each
// case's team, cloud provider tokens and a server without resources linked to its cloud servers, answers every HTTP
// request with Http::fake() (each case's answers, by URL, in order), and runs DeleteServer::handle() with the arguments
// the API's delete_server() and the console's Delete::delete() pass. Recorded: every request (method, URL, whether it
// carries the token as a bearer, its body), the exception the action throws, the notifications, and whether the
// server's row is gone.
use App\Actions\Server\DeleteServer;
use App\Models\CloudProviderToken;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Server;
use App\Models\Team;
use Illuminate\Http\Client\Request as HttpRequest;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Notification;
use Illuminate\Support\Facades\Process;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Sleep;

[$root, $casesFile] = [$argv[1], $argv[2]];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
config(['constants.ssh.mux_enabled' => false, 'broadcasting.default' => 'null', 'queue.default' => 'sync', 'cache.default' => 'array']);

const NOW = '2026-11-20 10:11:12';
define('PRIVATE_KEY', file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh'));

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

function answer(HttpRequest $request)
{
    foreach ($GLOBALS['answers'] as $i => $a) {
        if ($a['url'] !== $request->url() || $a['method'] !== $request->method()) {
            continue;
        }
        $n = $GLOBALS['used'][$i] = ($GLOBALS['used'][$i] ?? 0) + 1;
        $r = $a['sequence'][$n - 1] ?? end($a['sequence']);

        return Http::response($r['body'] ?? null, $r['status'] ?? 200, $r['headers'] ?? []);
    }

    return Http::response(['error' => 'unexpected'], 599);
}

function run(array $case): array
{
    Server::flushIdentityMap();
    Cache::flush();
    Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
    Queue::fake();
    Notification::fake();
    Sleep::fake();
    Process::fake();

    $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
    // Every channel's hetzner_deletion_failure is on by default; a Discord channel sends it.
    DB::table('discord_notification_settings')->where('team_id', $team->id)->update(['discord_enabled' => true, 'discord_webhook_url' => 'https://discord.com/api/webhooks/1/x']);
    $tokens = [];
    foreach ($case['tokens'] as $t) {
        $tokens[$t['name']] = make(CloudProviderToken::class, ['uuid' => 'tok'.str_pad((string) count($tokens), 21, '0', STR_PAD_LEFT), 'team_id' => $team->id, 'provider' => $t['provider'], 'token' => $t['token'], 'name' => $t['name']]);
    }
    $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
    $s = $case['server'];
    $server = make(Server::class, [
        'uuid' => 's1parityserveruuid000001', 'name' => 'parity-server', 'ip' => '203.0.113.10', 'team_id' => $team->id, 'private_key_id' => $key->id,
        'hetzner_server_id' => $s['hetzner_server_id'] ?? null, 'vultr_instance_id' => $s['vultr_instance_id'] ?? null,
        'digitalocean_droplet_id' => $s['digitalocean_droplet_id'] ?? null, 'hostinger_virtual_machine_id' => $s['hostinger_virtual_machine_id'] ?? null,
        'cloud_provider_token_id' => isset($s['token']) ? $tokens[$s['token']]->id : null,
        'server_metadata' => $s['server_metadata'] ?? null,
    ]);

    // One fake for every case (Http::fake() keeps the callbacks of earlier calls): this case's answers.
    $GLOBALS['answers'] = $case['http'];
    $GLOBALS['used'] = [];
    Http::fake(fn (HttpRequest $request) => answer($request));

    $a = $case['args'];
    $thrown = null;
    $server->delete();
    try {
        (new DeleteServer)->handle(
            $server->id,
            $a['hetzner'],
            $server->hetzner_server_id,
            $server->cloud_provider_token_id,
            $server->team_id,
            $a['vultr'],
            $server->vultr_instance_id,
            $a['digitalocean'],
            $server->digitalocean_droplet_id,
            $a['hostinger'],
            $server->hostinger_virtual_machine_id,
            $a['removeResourcesFromServer'] ?? true,
        );
    } catch (Throwable $e) {
        $thrown = get_class($e).': '.$e->getMessage();
    }

    $tokenValues = array_map(fn ($t) => $t['token'], $case['tokens']);
    $requests = [];
    foreach (Http::recorded() as [$request]) {
        $auth = $request->header('Authorization')[0] ?? null;
        $bearer = null;
        foreach ($case['tokens'] as $t) {
            if ($auth === 'Bearer '.$t['token']) {
                $bearer = $t['name'];
            }
        }
        $requests[] = ['method' => $request->method(), 'url' => $request->url(), 'token' => $bearer, 'body' => $request->body()];
    }
    $notifications = [];
    foreach ((fn () => $this->notifications)->call(Notification::getFacadeRoot()) as $byNotifiable) {
        foreach ($byNotifiable as $byKey) {
            foreach ($byKey as $class => $sent) {
                foreach ($sent as $entry) {
                    $n = $entry['notification'];
                    $notifications[] = ['class' => class_basename($class), 'hetznerServerId' => $n->hetznerServerId, 'errorMessage' => $n->errorMessage];
                }
            }
        }
    }

    return [
        'thrown' => $thrown,
        'requests' => $requests,
        'notifications' => $notifications,
        'serverDeleted' => Server::withTrashed()->find($server->id) === null,
    ];
}

$file = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = [];
Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
foreach ($file['cases'] as $case) {
    $full = $case + $file['defaults'];
    $full['args'] = ($case['args'] ?? []) + $file['defaults']['args'];
    DB::beginTransaction();
    try {
        $out[$case['id']] = run($full);
    } finally {
        DB::rollBack();
    }
}
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
