<?php
// Runs Coolify's own code (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints goldens.json — nothing
// here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/> cases.json > goldens.json
//
// It boots the Laravel application as Coolify's test suite does (sqlite in memory, the migrations run), builds each
// case's team, server (its proxy, settings and custom error page), destination and the applications and services in
// maintenance as real models, answers every SSH process with Process::fake() — recording each batch's script and
// each scp upload's destination and content — and runs one of:
//   setupDefaultRedirect, setupMaintenancePages, setupDynamicProxyConfiguration   (Server)
//   listener      ProxyStatusChangedNotification::handle() (the queued jobs and events faked and recorded)
//   traefikCheck  CheckTraefikVersionForServerJob::handle() with get_traefik_versions() (upstream.json)
//   traefikJob    CheckTraefikVersionJob::handle() over several servers
//   dynamicLoad   DynamicConfigurations::loadDynamicConfigurations()
//   dynamicSave   NewDynamicConfiguration::addDynamicConfiguration()
//   dynamicDelete DynamicConfigurationNavbar::delete()
// The Livewire components are instantiated directly, their dispatched events read from Livewire's store; the gate
// allows `view` and allows `update` as the case says. Also printed: the default error and maintenance pages.
use App\Jobs\CheckTraefikVersionForServerJob;
use App\Jobs\CheckTraefikVersionJob;
use App\Listeners\ProxyStatusChangedNotification;
use App\Events\ProxyStatusChanged;
use App\Livewire\Server\Proxy\DynamicConfigurationNavbar;
use App\Livewire\Server\Proxy\DynamicConfigurations;
use App\Livewire\Server\Proxy\NewDynamicConfiguration;
use App\Models\Application;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\Server;
use App\Models\Service;
use App\Models\ServiceApplication;
use App\Models\StandaloneDocker;
use App\Models\Team;
use App\Models\User;
use Illuminate\Process\PendingProcess;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Gate;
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

$scratch = sys_get_temp_dir().'/freeploy-proxy-files-goldens-'.getmypid();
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

/** The script of an SSH batch, ['upload' => dest, 'content' => …] of an scp, or null for the connection check. */
function remoteProcess(PendingProcess $process): ?array
{
    $command = is_array($process->command) ? implode(' ', $process->command) : (string) $process->command;
    $input = is_string($process->input) ? $process->input : null;
    if (str_ends_with($command, "exec bash -se; else exec sh -se; fi\"'")) {
        return ['script' => preg_replace('/coolify-upload-[0-9a-f]{16}/', 'coolify-upload-X', substr((string) $input, 0, -strlen(PHP_EOL)))];
    }
    if (preg_match("/ scp .* -- '([^']*)' '[^']*'@'[^']*':'([^']*)'\\z/s", $command, $m) === 1) {
        return ['upload' => preg_replace('/coolify-upload-[0-9a-f]{16}/', 'coolify-upload-X', $m[2]), 'content' => file_get_contents($m[1])];
    }
    if (preg_match("/ -- '[^']*'@'[^']*' (.*)\\z/s", $command, $match) === 1 && $match[1] === 'true') {
        return null;
    }
    throw new RuntimeException("Not an SSH command batch: {$command}");
}

function answer(array $responses, string $script, array &$matched): array
{
    $answer = ['output' => '', 'errorOutput' => '', 'exitCode' => 0];
    foreach ($responses as $index => $rule) {
        if (! str_contains($script, $rule['match'])) {
            continue;
        }
        $matched[$index] = ($matched[$index] ?? 0) + 1;
        $given = isset($rule['sequence']) ? ($rule['sequence'][$matched[$index] - 1] ?? end($rule['sequence'])) : $rule;
        if (isset($given['outputRepeat'])) {
            $given['output'] = str_repeat($given['outputRepeat'][0], $given['outputRepeat'][1]);
        }
        $answer = array_merge($answer, array_intersect_key($given, $answer));
        break;
    }

    return $answer;
}

/** A server of the team with its settings, proxy and destination. */
function serverOf(Team $team, PrivateKey $key, array $s, int $n): Server
{
    $server = make(Server::class, [
        'uuid' => sprintf('s%dparityserveruuid00000%d', $n, $n), 'name' => "parity-server-{$n}", 'ip' => "203.0.113.1{$n}", 'team_id' => $team->id, 'private_key_id' => $key->id,
        'user' => $s['user'], 'proxy' => $s['proxy'], 'proxy_error_page' => $s['proxy_error_page'],
        'detected_traefik_version' => $s['detected_traefik_version'] ?? null, 'traefik_outdated_info' => $s['traefik_outdated_info'] ?? null,
    ]);
    $server->settings->forceFill($s['settings'] + ['is_reachable' => true, 'is_usable' => true])->save();

    return Server::findOrFail($server->id);
}

function resources(Server $server, Team $team, array $resources): void
{
    $destination = StandaloneDocker::where('server_id', $server->id)->firstOrFail();
    $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'team_id' => $team->id, 'name' => 'P']);
    $environment = $project->environments()->first();
    foreach ($resources as $r) {
        if ($r['kind'] === 'application') {
            $application = make(Application::class, [
                'uuid' => $r['uuid'], 'name' => $r['uuid'], 'environment_id' => $environment->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(),
                'git_repository' => 'coollabsio/coolify', 'git_branch' => 'main', 'build_pack' => $r['build_pack'] ?? 'nixpacks', 'ports_exposes' => '80',
                'fqdn' => $r['fqdn'] ?? null, 'docker_compose_domains' => $r['docker_compose_domains'] ?? null, 'custom_labels' => $r['custom_labels'] ?? null,
                'is_maintenance_enabled' => $r['is_maintenance_enabled'] ?? true, 'maintenance_page' => $r['maintenance_page'] ?? null,
            ]);
            $application->settings->forceFill([
                'is_force_https_enabled' => $r['is_force_https_enabled'] ?? false,
                'is_container_label_readonly_enabled' => $r['is_container_label_readonly_enabled'] ?? true,
            ])->save();
        } else {
            $service = make(Service::class, [
                'uuid' => $r['uuid'], 'name' => $r['uuid'], 'environment_id' => $environment->id, 'server_id' => $server->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(),
                'docker_compose_raw' => "services:\n  web:\n    image: nginx:alpine\n", 'is_maintenance_enabled' => $r['is_maintenance_enabled'] ?? true, 'maintenance_page' => $r['maintenance_page'] ?? null,
            ]);
            foreach ($r['apps'] as $i => $part) {
                make(ServiceApplication::class, [
                    'uuid' => sprintf('%spart%d', substr($r['uuid'], 0, 19), $i + 1), 'name' => "web{$i}", 'service_id' => $service->id, 'image' => 'nginx:alpine',
                    'fqdn' => $part['fqdn'], 'is_force_https_enabled' => $part['is_force_https_enabled'] ?? false,
                ]);
            }
        }
    }
}

/** The events a Livewire component dispatched: [name, ...params]. */
function dispatched($component): array
{
    return array_map(function ($event) {
        $name = (new ReflectionProperty($event, 'name'))->getValue($event);
        $params = (new ReflectionProperty($event, 'params'))->getValue($event);

        return [$name, ...array_values($params)];
    }, \Livewire\store($component)->get('dispatched') ?? []);
}

function serverState(Server $server): array
{
    $fresh = Server::findOrFail($server->id);

    return [
        'proxy' => $fresh->proxy->toArray(),
        'detected_traefik_version' => $fresh->detected_traefik_version,
        'traefik_outdated_info' => $fresh->traefik_outdated_info,
    ];
}

function run(array $case): array
{
    Server::flushIdentityMap();
    Cache::flush();
    Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
    Queue::fake();
    Notification::fake();
    Sleep::fake();
    Event::fake([App\Events\ProxyStatusChangedUI::class]);

    $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
    // A channel with the event on, so that the notification is sent (getEnabledChannels('traefik_outdated')).
    DB::table('discord_notification_settings')->where('team_id', $team->id)->update(['discord_enabled' => true, 'discord_webhook_url' => 'https://discord.com/api/webhooks/1/x', 'traefik_outdated_discord_notifications' => true]);
    $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
    $servers = [];
    foreach ($case['servers'] ?? [$case['server']] as $n => $s) {
        $servers[] = serverOf($team, $key, merged($case['server'], $s), $n + 1);
    }
    $server = $servers[0];
    resources($server, $team, $case['resources']);

    $user = make(User::class, ['name' => 'u', 'email' => 'u@example.com', 'password' => 'x']);
    Auth::setUser($user);
    $GLOBALS['canUpdate'] = $case['canUpdate'] ?? true;

    $processes = [];
    $matched = [];
    Process::fake(function (PendingProcess $process) use (&$processes, &$matched, $case) {
        $p = remoteProcess($process);
        if ($p === null) {
            return Process::result();
        }
        if (isset($p['upload'])) {
            $processes[] = $p;

            return Process::result();
        }
        $answer = answer($case['responses'], $p['script'], $matched);
        $processes[] = $p + array_filter($answer, fn ($value) => $value !== '' && $value !== 0 && strlen((string) $value) < 2000);

        return Process::result(output: $answer['output'], errorOutput: $answer['errorOutput'], exitCode: $answer['exitCode']);
    });

    $thrown = null;
    $events = null;
    $value = null;
    $args = $case['args'] ?? [];
    try {
        switch ($case['call']) {
            case 'setupDefaultRedirect':
            case 'setupMaintenancePages':
            case 'setupDynamicProxyConfiguration':
                $server->{$case['call']}();
                break;
            case 'listener':
                (new ProxyStatusChangedNotification)->handle(new ProxyStatusChanged(['server_id' => $server->id, 'team_id' => $team->id]));
                break;
            case 'traefikCheck':
                (new CheckTraefikVersionForServerJob($server, get_traefik_versions()))->handle();
                break;
            case 'traefikJob':
                (new CheckTraefikVersionJob)->handle();
                break;
            case 'dynamicLoad':
                $c = new DynamicConfigurations;
                $c->server = $server;
                $c->loadDynamicConfigurations();
                $value = $c->contents->all();
                $events = dispatched($c);
                break;
            case 'dynamicSave':
                $c = new NewDynamicConfiguration;
                $c->server = $server;
                $c->server_id = $server->id;
                $c->fileName = $args['fileName'];
                $c->value = $args['value'];
                $c->newFile = $args['newFile'];
                $c->addDynamicConfiguration();
                $value = ['fileName' => $c->fileName, 'value' => $c->value];
                $events = dispatched($c);
                break;
            case 'dynamicDelete':
                $c = new DynamicConfigurationNavbar;
                $c->server = $server;
                $c->delete($args['fileName']);
                $events = dispatched($c);
                break;
            default:
                throw new RuntimeException($case['call']);
        }
    } catch (Throwable $e) {
        $thrown = get_class($e).': '.$e->getMessage();
    }

    $notifications = [];
    foreach ((fn () => $this->notifications)->call(Notification::getFacadeRoot()) as $byNotifiable) {
        foreach ($byNotifiable as $byKey) {
            foreach ($byKey as $class => $sent) {
                foreach ($sent as $entry) {
                    $n = $entry['notification'];
                    $notifications[] = ['class' => class_basename($class), 'servers' => $n->servers->map(fn ($s) => ['uuid' => $s->uuid, 'outdatedInfo' => $s->outdatedInfo ?? null])->all()];
                }
            }
        }
    }
    $jobs = [];
    foreach (Queue::pushedJobs() as $class => $pushed) {
        foreach ($pushed as $p) {
            $jobs[] = class_basename($class).(property_exists($p['job'], 'server') ? ':'.$p['job']->server->uuid : '');
        }
    }

    return array_filter([
        'thrown' => $thrown,
        'processes' => $processes,
        'value' => $value,
        'events' => $events,
        'servers' => array_map('serverState', $servers),
        'notifications' => $notifications,
        'jobs' => $jobs,
    ], fn ($v) => $v !== null);
}

$file = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = ['pages' => [], 'runs' => []];
Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
Gate::before(fn ($u, $ability) => $ability === 'update' ? $GLOBALS['canUpdate'] : true);
$out['pages'] = ['error' => view('proxy.error-page')->render(), 'maintenance' => view('proxy.maintenance-page')->render()];
foreach ($file['runs'] as $case) {
    if (! str_starts_with($case['id'], $only)) {
        continue;
    }
    $full = merged($file['defaults'], $case);
    DB::beginTransaction();
    try {
        $out['runs'][$case['id']] = run($full);
    } finally {
        DB::rollBack();
    }
}
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
