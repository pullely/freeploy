<?php
// Emits what coollabsio/coolify@91b7e3e (Apache-2.0) runs on a server when it starts a log drain (DP-179):
// StartLogDrain::run() for New Relic, Axiom (with and without a domain), a custom Fluent Bit configuration, CloudWatch
// (StopLogDrain), none, a refused custom configuration, a server reached as a non-root SSH user, and a server whose
// services join their destination's network (logDrainNetworkConnectCommands()). Nothing in here is a port. Usage:
//
//   php emit.php <coolify root with vendor/ and a .env> > goldens.json
//
// The application is booted as Coolify's test suite boots it (SQLite in memory, every migration); a team, a key, a
// server, a project and services are real rows. Process::fake() answers every SSH process and records the batch it was
// given on its stdin. The keys are fixed fake ones.
//
// Output: { cases: { <id>: { server, settings, services, batches, answer | error } } }.

use App\Actions\Server\StartLogDrain;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\Server;
use App\Models\Service;
use App\Models\StandaloneDocker;
use App\Models\Team;
use Illuminate\Process\PendingProcess;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Process;
use Illuminate\Support\Facades\Queue;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$scratch = sys_get_temp_dir().'/freeploy-log-drain-goldens-'.getmypid();
@mkdir($scratch, 0700, true);
config([
    'constants.ssh.mux_enabled' => false,
    'filesystems.disks.ssh-keys.root' => $scratch.'/keys',
    'filesystems.disks.ssh-mux.root' => $scratch.'/mux',
]);
Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
Queue::fake();

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

$team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
$key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh')]);
$project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'team_id' => $team->id, 'name' => 'P']);
$environment = $project->environments()->first();

$batches = [];
Process::fake(function (PendingProcess $process) use (&$batches) {
    $command = is_array($process->command) ? implode(' ', $process->command) : (string) $process->command;
    if (str_ends_with($command, "exec bash -se; else exec sh -se; fi\"'")) {
        $batches[] = substr((string) $process->input, 0, -strlen(PHP_EOL));
    }

    return Process::result();
});

const CUSTOM = "[INPUT]\n    Name forward\n[OUTPUT]\n    Name  stdout\n    Match *\n";
const PARSER = "[PARSER]\n    Name   json\n    Format json\n";

$cases = [
    'newrelic' => [[], ['is_logdrain_newrelic_enabled' => true, 'logdrain_newrelic_license_key' => 'fake-license-0001', 'logdrain_newrelic_base_uri' => 'https://log-api.eu.newrelic.com/log/v1'], []],
    'axiom' => [[], ['is_logdrain_axiom_enabled' => true, 'logdrain_axiom_dataset_name' => 'freeploy', 'logdrain_axiom_api_key' => 'fake-axiom-0001', 'logdrain_axiom_domain' => 'api.eu.axiom.co'], []],
    'axiomDefaultDomain' => [['name' => "prod server\t1"], ['is_logdrain_axiom_enabled' => true, 'logdrain_axiom_dataset_name' => 'freeploy', 'logdrain_axiom_api_key' => 'fake-axiom-0001', 'logdrain_axiom_domain' => '  '], []],
    'custom' => [[], ['is_logdrain_custom_enabled' => true, 'logdrain_custom_config' => CUSTOM, 'logdrain_custom_config_parser' => PARSER], []],
    'customRefused' => [[], ['is_logdrain_custom_enabled' => true, 'logdrain_custom_config' => "[INPUT]\n    Name exec\n    Command id\n", 'logdrain_custom_config_parser' => PARSER], []],
    'customParserRefused' => [[], ['is_logdrain_custom_enabled' => true, 'logdrain_custom_config' => CUSTOM, 'logdrain_custom_config_parser' => "[OUTPUT]\n    Name stdout\n"], []],
    'cloudwatch' => [[], ['is_logdrain_cloudwatch_enabled' => true, 'logdrain_cloudwatch_region' => 'eu-west-1', 'logdrain_cloudwatch_group' => 'freeploy'], []],
    'none' => [[], [], []],
    'networks' => [[], ['is_logdrain_newrelic_enabled' => true, 'logdrain_newrelic_license_key' => 'fake-license-0001', 'logdrain_newrelic_base_uri' => 'https://log-api.newrelic.com/log/v1'], [['net' => true], ['net' => true], ['net' => false]]],
    'nonroot' => [['user' => 'deploy'], ['is_logdrain_newrelic_enabled' => true, 'logdrain_newrelic_license_key' => 'fake-license-0001', 'logdrain_newrelic_base_uri' => 'https://log-api.newrelic.com/log/v1'], []],
];

$out = ['custom' => CUSTOM, 'parser' => PARSER, 'cases' => []];
$n = 0;
foreach ($cases as $id => [$attributes, $settings, $services]) {
    $n++;
    $server = make(Server::class, $attributes + ['uuid' => sprintf('srv%022d', $n), 'name' => "srv{$n}", 'ip' => '203.0.113.'.$n, 'user' => 'root', 'port' => 22, 'team_id' => $team->id, 'private_key_id' => $key->id]);
    $server->settings->forceFill(['is_reachable' => true, 'is_usable' => true] + $settings)->save();
    $destination = StandaloneDocker::where('server_id', $server->id)->firstOrFail();
    $networks = [];
    foreach ($services as $i => $service) {
        make(Service::class, [
            'uuid' => sprintf('svc%04d%018d', $n, $i), 'name' => "svc-{$i}", 'environment_id' => $environment->id, 'server_id' => $server->id,
            'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass(), 'connect_to_docker_network' => $service['net'],
            'docker_compose_raw' => "services:\n  web:\n    image: nginx\n",
        ]);
        $networks[] = ['network' => $destination->network, 'connect' => $service['net']];
    }
    $server = Server::findOrFail($server->id);
    $batches = [];
    $case = ['server' => ['name' => $server->name, 'user' => $server->user], 'settings' => $settings, 'services' => $networks];
    try {
        $case['answer'] = StartLogDrain::run($server);
    } catch (Throwable $e) {
        $case['error'] = $e->getMessage();
    }
    $case['batches'] = $batches;
    $out['cases'][$id] = $case;
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
