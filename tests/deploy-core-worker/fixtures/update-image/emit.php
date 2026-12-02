<?php
// Runs Coolify's own UpdateResourceImage (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints
// goldens.json — nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// The application is booted as Coolify's test suite boots it (the `testing` connection: SQLite in memory, every
// migration). Each case's resource, its scans and its variables are made as real rows on a functional server with
// scanning on; RestartDatabase and RestartService answer as the case scripts them (Coolify's own tests mock them the
// same way); UpdateResourceImage::run() or handleParts() runs as a team admin; then what it changed is read back.

use App\Actions\Database\RestartDatabase;
use App\Actions\ImageScan\UpdateResourceImage;
use App\Actions\Service\RestartService;
use App\Models\Application;
use App\Models\ApplicationDeploymentQueue;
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
use App\Models\User;
use App\Services\ImageScan\ImageStartPin;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Notification;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Once;
use Illuminate\Support\Str;
use Spatie\Activitylog\Models\Activity;
use Symfony\Component\Yaml\Yaml;

[$root, $casesFile] = [$argv[1], $argv[2]];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
config(['broadcasting.default' => 'null', 'queue.default' => 'sync', 'cache.default' => 'array', 'app.maintenance.store' => 'array']);

const NOW = '2026-11-20 10:11:12';
define('PRIVATE_KEY', file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh'));

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

$file = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = ['now' => Carbon::parse(NOW, 'UTC')->toIso8601String(), 'runs' => []];

Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));

/** A completed scan of the owner's image with the case's candidate entries. */
function scan(Model $owner, int $serverId, array $spec): void
{
    static $n = 0;
    $n++;
    make(ImageScan::class, [
        'uuid' => 'scan'.str_pad((string) $n, 20, '0', STR_PAD_LEFT), 'image_id' => 'sha256:'.str_repeat('c', 64), 'status' => 'completed', 'builds_image' => false, 'is_baseline' => false,
        'server_id' => $serverId,
        'resource_type' => $owner->getMorphClass(),
        'resource_id' => $owner->getKey(),
        'image_ref' => $spec['ref'],
        'repo_digest' => 'sha256:'.str_repeat('a', 64),
        'findings' => [],
        'summary' => ['truncated' => false, 'eol_distro' => null],
        'candidates' => ['status' => 'ok', 'checked_at' => now()->toIso8601String(), 'error' => null, 'tags_truncated' => false, 'entries' => array_map(fn (array $e) => [
            'digest' => null, 'fixed_ids' => [], 'fixes' => ['critical' => 1], 'left' => [], 'eol' => null, 'scanned_at' => now()->toIso8601String(), ...$e,
        ], $spec['entries'])],
        'scanned_at' => now(),
    ]);
}

final class FakeRestart
{
    public static ?Closure $answer = null;
}

final class FakeRestartDatabase extends RestartDatabase
{
    public function handle(App\Models\StandaloneRedis|StandalonePostgresql|App\Models\StandaloneMongodb|App\Models\StandaloneMysql|App\Models\StandaloneMariadb|App\Models\StandaloneKeydb|App\Models\StandaloneDragonfly|App\Models\StandaloneClickhouse|App\Models\StandaloneSqlite $database, ?string $reservation = null)
    {
        return (FakeRestart::$answer)();
    }
}

final class FakeRestartService extends RestartService
{
    public function handle(Service $service, bool $pullLatestImages)
    {
        return (FakeRestart::$answer)();
    }
}

/** @return array<string, ?string> */
function variablesOf(Model $resource): array
{
    return $resource->environment_variables()->where('is_preview', false)->orderBy('key')->get()->mapWithKeys(fn ($v) => [$v->key => $v->value])->all();
}

foreach ($file['runs'] as $case) {
    DB::beginTransaction();
    try {
        Once::flush();
        Server::flushIdentityMap();
        Cache::flush();
        Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
        Queue::fake();
        Notification::fake();
        Event::fake([App\Events\ServerPatchCheckFinished::class]);

        $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
        $admin = make(User::class, ['name' => 'Admin', 'email' => 'admin@example.com', 'password' => 'x']);
        $admin->teams()->attach($team, ['role' => 'admin']);
        $admin = $admin->fresh();
        $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => PRIVATE_KEY]);
        $server = make(Server::class, ['uuid' => 'srv0000000000000000000001', 'name' => 'main-server', 'ip' => '203.0.113.10', 'team_id' => $team->id, 'private_key_id' => $key->id, 'server_metadata' => ($case['transferred'] ?? false) ? ['transfer' => ['status' => 'transferred']] : null]);
        $server->settings->forceFill(['is_image_scan_enabled' => true, 'is_reachable' => true, 'is_usable' => true])->saveQuietly();
        $destination = StandaloneDocker::query()->where('server_id', $server->id)->firstOrFail();
        $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'team_id' => $team->id, 'name' => 'P']);
        $environment = $project->environments()->first();
        $place = ['environment_id' => $environment->id, 'destination_id' => $destination->id, 'destination_type' => $destination->getMorphClass()];
        $appBase = ['uuid' => 'app0000000000000000000001', 'git_repository' => 'coollabsio/coolify', 'git_branch' => 'main', 'ports_exposes' => '80'];

        $owners = [];
        $resource = null;
        $pinTarget = null;
        if (isset($case['app'])) {
            $resource = make(Application::class, [...$place, ...$appBase, 'name' => 'app', 'build_pack' => $case['app']['buildPack'], 'docker_registry_image_name' => $case['app']['image'], 'docker_registry_image_tag' => $case['app']['tag']]);
            $owners['app'] = $resource;
        } elseif (isset($case['compose'])) {
            $c = $case['compose'];
            $compose = ['services' => []];
            foreach ($c['services'] as $name => $image) {
                $compose['services'][$name] = ['image' => $image, ...(isset($c['environment'][$name]) ? ['environment' => $c['environment'][$name]] : [])];
            }
            $resource = make(Application::class, [...$place, ...$appBase, 'name' => 'app', 'build_pack' => 'dockercompose', 'docker_compose_raw' => Yaml::dump($compose, 10, 2), 'compose_parsing_version' => $c['parsingVersion'] ?? '5', 'docker_compose_custom_start_command' => $c['startCommand'] ?? null]);
            // The model's hooks set the parser version of a new app; the case's goes in afterwards.
            DB::table('applications')->where('id', $resource->id)->update(['compose_parsing_version' => $c['parsingVersion'] ?? '5']);
            if ($c['raw'] ?? false) {
                $resource->settings->forceFill(['is_raw_compose_deployment_enabled' => true])->save();
            }
            $resource = $resource->fresh();
            $owners['app'] = $resource;
        } elseif (isset($case['database'])) {
            $resource = make(StandalonePostgresql::class, [...$place, 'uuid' => 'pg00000000000000000000001', 'name' => 'pg', 'postgres_password' => 'secret', 'image' => $case['database']['image']]);
            $owners['database'] = $resource;
        } else {
            $compose = ['services' => []];
            foreach ($case['service']['parts'] as $name => $part) {
                $compose['services'][$name] = ['image' => $part['compose'] ?? $part['image']];
            }
            $resource = make(Service::class, [...$place, 'uuid' => 'svc0000000000000000000001', 'server_id' => $server->id, 'name' => 'svc', 'docker_compose_raw' => Yaml::dump($compose, 10, 2)]);
            foreach ($case['service']['parts'] as $name => $part) {
                $class = ($part['database'] ?? false) ? ServiceDatabase::class : ServiceApplication::class;
                $owners[$name] = $class::forceCreate(['uuid' => (string) Str::uuid(), 'service_id' => $resource->id, 'name' => $name, 'image' => $part['image']]);
            }
            $resource = $resource->fresh();
        }
        foreach ($case['variables'] ?? [] as $key => $value) {
            $resource->environment_variables()->create(['key' => $key, 'value' => $value, 'is_preview' => false, 'is_shown_once' => in_array($key, $case['locked'] ?? [], true)]);
        }
        foreach ($case['scans'] as $spec) {
            scan($owners[$spec['owner']], $server->id, $spec);
        }

        $restarts = 0;
        $answer = function () use ($case, &$restarts) {
            $restarts++;
            $restart = $case['restart'] ?? 'ok';
            if ($restart === 'throw') {
                throw new RuntimeException('ssh: connect to host failed');
            }

            return $restart === 'ok' ? new Activity : $restart;
        };
        // Mockery is a dev dependency; the actions resolve from the container (AsAction::make()), so a subclass stands in.
        FakeRestart::$answer = $answer;
        app()->instance(RestartDatabase::class, new FakeRestartDatabase);
        app()->instance(RestartService::class, new FakeRestartService);

        $thrown = null;
        try {
            if (array_key_exists('parts', $case)) {
                UpdateResourceImage::make()->handleParts($resource, array_map(fn (array $p) => ['owner' => $owners[$p['owner']], 'ref' => $p['ref']], $case['parts']), $admin);
            } else {
                UpdateResourceImage::run(isset($case['target']) ? $owners[$case['target']] : $resource, $case['ref'], $admin);
            }
        } catch (Throwable $e) {
            $thrown = class_basename($e).': '.$e->getMessage();
        }

        $fresh = $resource->fresh();
        $state = ['thrown' => $thrown, 'restarts' => $restarts];
        if ($fresh instanceof Application) {
            $state['tag'] = $fresh->docker_registry_image_tag;
            $state['overrides'] = $fresh->docker_compose_image_overrides;
            $state['deployments'] = ApplicationDeploymentQueue::query()->where('application_id', $fresh->id)->count();
            $state['variables'] = variablesOf($fresh);
        } elseif ($fresh instanceof Service) {
            $state['compose'] = $fresh->docker_compose_raw;
            $state['images'] = collect($owners)->map(fn (Model $o) => $o->fresh()->image)->all();
            $state['variables'] = variablesOf($fresh);
        } else {
            $state['image'] = $fresh->image;
        }
        $state['pins'] = ImageStartPin::take($fresh);
        $out['runs'][$case['id']] = $state;
    } finally {
        DB::rollBack();
    }
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
