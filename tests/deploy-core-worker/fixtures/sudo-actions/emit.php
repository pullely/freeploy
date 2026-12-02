<?php
// Runs Coolify's own server actions (coollabsio/coolify@91b7e3e, Apache-2.0) for a server it reaches as the SSH user
// `deploy`, and prints what each sent to the server — nothing here is a port (DP-162). Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> > goldens.json
//
// The application is booted as Coolify's own test suite boots it (the `testing` connection: SQLite in memory and every
// migration). Each action gets a fresh team, server (user `deploy`), destination, project and application as real
// models, inside a transaction that is rolled back. No server is contacted: Process::fake() answers every SSH process
// with what ANSWERS scripts and records the script it was given (the remote side of Coolify's SSH command: the batch
// on the remote shell's stdin). Notifications, events and other queued jobs are Laravel's fakes; time stands still.
//
// Output: { "now": …, "actions": { "<id>": { "processes": [ { script, output?, exitCode? } ], "result": …, "thrown": … } } }

use App\Actions\Application\StopApplication;
use App\Actions\Proxy\StartProxy;
use App\Actions\Proxy\StopProxy;
use App\Actions\Server\InstallDocker;
use App\Actions\Server\InstallPrerequisites;
use App\Models\Application;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\Server;
use App\Models\StandaloneDocker;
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
use Illuminate\Support\Sleep;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$scratch = sys_get_temp_dir().'/freeploy-sudo-goldens-'.getmypid();
@mkdir($scratch, 0700, true);
config([
    // One SSH process per command batch, as on a server without connection sharing.
    'constants.ssh.mux_enabled' => false,
    'filesystems.disks.ssh-keys.root' => $scratch.'/keys',
    'filesystems.disks.ssh-mux.root' => $scratch.'/mux',
    'broadcasting.default' => 'null',
    'queue.default' => 'sync',
    'cache.default' => 'array',
]);

const NOW = '2026-11-20 10:11:12';
define('PRIVATE_KEY', file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh'));

/** What the faked server answers: the first rule whose text is in the script. */
const ANSWERS = [
    ['match' => 'cat /etc/os-release', 'output' => "PRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\nNAME=\"Ubuntu\"\nID=ubuntu\nID_LIKE=debian\n"],
    ['match' => 'command -v', 'output' => "/usr/bin/x\n"],
    ['match' => 'docker version --format json', 'output' => "{\"Client\":{\"Version\":\"27.3.1\"},\"Server\":{\"Version\":\"27.3.1\"}}\n"],
    ['match' => 'docker compose version --short', 'output' => "2.29.7\n"],
    ['match' => 'docker compose version', 'output' => "Docker Compose version v2.29.7\n"],
    ['match' => 'docker version', 'output' => "Client: Docker Engine\n"],
    ['match' => "label=coolify.applicationUuid", 'output' => "{\"ID\":\"c1\",\"Names\":\"app0000000000000000000001-20261119T090000\",\"State\":\"running\",\"Labels\":\"coolify.managed=true,coolify.pullRequestId=0\"}\n"],
];

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

/** The remote side of one faked SSH process: its batch on stdin, or its one remote command; null for the host key probe. */
function remoteSide(PendingProcess $process): ?array
{
    $command = is_array($process->command) ? implode(' ', $process->command) : (string) $process->command;
    $input = is_string($process->input) ? $process->input : null;
    if (str_ends_with($command, "exec bash -se; else exec sh -se; fi\"'")) {
        return ['script' => substr((string) $input, 0, -strlen(PHP_EOL)), 'input' => null];
    }
    if (preg_match("/ -- '[^']*'@'[^']*' (.*)\\z/s", $command, $match) !== 1) {
        throw new RuntimeException("Not an SSH process: {$command}");
    }
    if ($match[1] === 'true') {
        return null;
    }

    return ['script' => str_replace("'\\''", "'", substr($match[1], 1, -1)), 'input' => $input];
}

/** The world of one action: a team, its server reached as `deploy`, the server's destination and an application on it. */
function world(): array
{
    $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
    $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
    $server = make(Server::class, ['uuid' => 'srv0000000000000000000001', 'name' => 'srv', 'ip' => '10.0.0.5', 'user' => 'deploy', 'port' => 22, 'team_id' => $team->id, 'private_key_id' => $key->id, 'proxy' => ['type' => 'TRAEFIK', 'status' => 'running']]);
    $server->settings->forceFill(['is_reachable' => true, 'is_usable' => true, 'docker_version' => '27.3.1'])->save();
    // The CA certificate exists, so InstallDocker writes no new one (its content would be random).
    DB::table('ssl_certificates')->insert(['ssl_certificate' => 'CERT', 'ssl_private_key' => 'KEY', 'server_id' => $server->id, 'common_name' => 'Coolify CA Certificate', 'valid_until' => '2036-11-20 10:11:12', 'is_ca_certificate' => true, 'created_at' => NOW, 'updated_at' => NOW]);
    $destination = StandaloneDocker::where('server_id', $server->id)->firstOrFail();
    $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'name' => 'proj', 'team_id' => $team->id]);
    $environment = $project->environments()->first();
    $application = make(Application::class, ['uuid' => 'app0000000000000000000001', 'name' => 'app', 'build_pack' => 'dockerimage', 'docker_registry_image_name' => 'nginx', 'docker_registry_image_tag' => '1.27', 'ports_exposes' => '80', 'git_repository' => 'coollabsio/coolify', 'git_branch' => 'main', 'environment_id' => $environment->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass()]);

    return [Server::find($server->id), Application::find($application->id)];
}

/** Each action as the console or a job runs it, on a server reached as `deploy`. */
$actions = [
    // Server::validateConnection() and the validation's steps (ValidateAndInstall, ValidateServer).
    'server.validate-connection' => fn (Server $s) => $s->validateConnection(),
    'server.validate-os' => fn (Server $s) => $s->validateOS(),
    'server.validate-prerequisites' => fn (Server $s) => $s->validatePrerequisites(),
    'server.validate-docker-engine' => fn (Server $s) => $s->validateDockerEngine(),
    'server.validate-docker-compose' => fn (Server $s) => $s->validateDockerCompose(),
    'server.validate-docker-engine-version' => fn (Server $s) => $s->validateDockerEngineVersion(),
    // The installation (remote_process).
    'server.install-prerequisites' => fn (Server $s) => InstallPrerequisites::run($s) && null,
    'server.install-docker' => fn (Server $s) => InstallDocker::run($s) && null,
    // The proxy's stop and start (StopProxy, StartProxy without the queue).
    'proxy.stop' => fn (Server $s) => StopProxy::run($s),
    'proxy.start' => fn (Server $s) => StartProxy::run($s, async: false, force: true),
    // An application's stop (StopApplication, without the Docker cleanup).
    'application.stop' => fn (Server $s, Application $a) => StopApplication::run($a, false, false),
];

$out = ['now' => Carbon::parse(NOW, 'UTC')->toJSON(), 'actions' => []];
Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
foreach ($actions as $id => $action) {
    DB::beginTransaction();
    try {
        Server::flushIdentityMap();
        Cache::flush();
        Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
        // remote_process() runs its commands in a CoolifyTask job: that one runs (the sync queue), the others are faked.
        Queue::fake()->except([App\Jobs\CoolifyTask::class]);
        Notification::fake();
        Sleep::fake();
        Event::fake([App\Events\ServiceStatusChanged::class, App\Events\ApplicationConfigurationChanged::class, App\Events\ProxyStatusChanged::class, App\Events\ProxyStatusChangedUI::class]);
        [$server, $application] = world();
        $processes = [];
        Process::fake(function (PendingProcess $process) use (&$processes) {
            $remote = remoteSide($process);
            if ($remote === null) {
                return Process::result();
            }
            $answer = ['output' => '', 'exitCode' => 0];
            foreach (ANSWERS as $rule) {
                if (str_contains($remote['script'], $rule['match'])) {
                    $answer = ['output' => $rule['output'], 'exitCode' => 0];
                    break;
                }
            }
            $processes[] = array_filter($remote, fn ($v) => $v !== null) + array_filter($answer, fn ($v) => $v !== '' && $v !== 0);

            return Process::result(output: $answer['output'], exitCode: $answer['exitCode']);
        });
        $thrown = null;
        $result = null;
        try {
            $value = $action($server, $application);
            $result = is_scalar($value) || is_array($value) || $value === null ? $value : get_class($value);
        } catch (Throwable $e) {
            $thrown = get_class($e).': '.$e->getMessage();
        }
        $out['actions'][$id] = ['processes' => $processes, 'result' => $result, 'thrown' => $thrown];
    } finally {
        DB::rollBack();
    }
}
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), "\n";
