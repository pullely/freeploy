<?php
// Loads and parses the Compose file of each case the way Coolify does for a Docker Compose application, and prints
// what its parser made of it — Coolify's own code (coollabsio/coolify@91b7e3e, Apache-2.0), nothing here is a port.
// Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// Database: Coolify's `testing` connection (SQLite in memory) with all of Coolify's migrations, as its own test
// suite uses. Each case runs in a transaction that is rolled back, so every application has id 1.
//
// Per case:
//   "load":   Application::loadComposeFile() after it read the file from the repository: docker_compose_raw set
//             and saved, $application->parse(), and reconcileDockerComposeDomains() when the application has
//             domains.
//   "deploy": what a deployment does next (ApplicationDeploymentJob::deploy_docker_compose_buildpack):
//             loadComposeFile() once more, then parse(commit: <the case's commit>). "same" when the rows are those
//             of "load".
// Each state is the rows as they are in the database: the application's Compose columns and fqdn, its
// environment variables (values decrypted; production and preview), local_persistent_volumes and
// local_file_volumes (content decrypted), and the volume warnings. An exception is emitted as "<class>: <message>".
//
// What is fixed: the fixture below and the clock (2026-01-01T00:00:00Z, which the container name carries).
// What is random and stays random: the generated values of SERVICE_PASSWORD_*, SERVICE_USER_*, SERVICE_BASE64_*,
// SERVICE_HEX_*, SERVICE_REALBASE64_* (Str::password and random_bytes cannot be seeded). The test hands each of
// them to the port and checks its shape.

use App\Models\Application;
use App\Models\ApplicationPreview;
use App\Models\Environment;
use App\Models\EnvironmentVariable;
use App\Models\InstanceSettings;
use App\Models\LocalFileVolume;
use App\Models\LocalPersistentVolume;
use App\Models\Project;
use App\Models\Server;
use App\Models\StandaloneDocker;
use App\Models\Team;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Bus;
use Illuminate\Support\Facades\Crypt;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Queue;

[$root, $casesFile] = [$argv[1], $argv[2]];
$only = $argv[3] ?? '';
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'CACHE_DRIVER' => 'array', 'CACHE_STORE' => 'array', 'QUEUE_CONNECTION' => 'sync', 'SESSION_DRIVER' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $key => $value) {
    putenv("$key=$value");
    $_ENV[$key] = $_SERVER[$key] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

Artisan::call('migrate', ['--force' => true]);
Bus::fake();
Queue::fake();
Event::fake([App\Events\ServiceStatusChanged::class, App\Events\ApplicationConfigurationChanged::class]);
Carbon::setTestNow(Carbon::parse('2026-01-01T00:00:00Z'));
\Carbon\CarbonImmutable::setTestNow(\Carbon\CarbonImmutable::parse('2026-01-01T00:00:00Z'));

const VARIANTS = [
    'default' => null,
    'traefik-exact' => ['proxy' => 'TRAEFIK', 'generate_exact_labels' => true, 'wildcard_domain' => null],
    'caddy-exact' => ['proxy' => 'CADDY', 'generate_exact_labels' => true, 'wildcard_domain' => null],
    'wildcard' => ['proxy' => null, 'generate_exact_labels' => false, 'wildcard_domain' => 'https://apps.example.com'],
];
// Left out of every row: timestamps, and the random uuid of a variable or a volume, which nothing refers to.
const SKIP = ['created_at', 'updated_at', 'deleted_at', 'uuid'];

$cases = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$defaults = $cases['defaults'];

InstanceSettings::forceCreate(['id' => 0]);

function rows(string $table, array $where, array $encrypted = []): array
{
    $query = DB::table($table)->orderBy('id');
    foreach ($where as $column => $value) {
        $query->where($column, $value);
    }

    return $query->get()->map(function ($row) use ($encrypted) {
        $row = (array) $row;
        foreach (SKIP as $column) {
            unset($row[$column]);
        }
        foreach ($encrypted as $column) {
            if (isset($row[$column])) {
                $row[$column] = $column === 'value' ? Crypt::decrypt($row[$column]) : Crypt::decryptString($row[$column]);
            }
        }

        return $row;
    })->all();
}

function state(Application $application): array
{
    $row = (array) DB::table('applications')->where('id', $application->id)->first(['fqdn', 'docker_compose_raw', 'docker_compose', 'docker_compose_domains', 'domain_port_overrides', 'noindex_domains', 'docker_compose_image_overrides']);

    return [
        'application' => $row,
        'environment_variables' => array_map(
            fn ($row) => array_intersect_key($row, array_flip(['id', 'key', 'value', 'is_preview', 'is_required', 'is_shared', 'is_literal', 'is_multiline', 'is_runtime', 'is_buildtime', 'is_shown_once', 'comment', 'version', 'preserve_compose_null', 'order'])),
            rows('environment_variables', ['resourceable_type' => Application::class, 'resourceable_id' => $application->id], ['value']),
        ),
        'persistent_volumes' => array_map(
            fn ($row) => array_intersect_key($row, array_flip(['id', 'name', 'mount_path', 'host_path', 'ignores_compose_driver_options'])),
            rows('local_persistent_volumes', ['resource_type' => Application::class, 'resource_id' => $application->id]),
        ),
        'file_volumes' => array_map(
            fn ($row) => array_intersect_key($row, array_flip(['id', 'fs_path', 'mount_path', 'content', 'is_directory', 'is_host_file', 'variable_fs_path', 'is_preview_suffix_enabled'])),
            rows('local_file_volumes', ['resource_type' => Application::class, 'resource_id' => $application->id], ['content']),
        ),
        'warnings' => $application->composeVolumeWarnings(),
    ];
}

/** Application::loadComposeFile() from the point where the file was read from the repository. */
function loadComposeFile(Application $application, string $content): void
{
    $workdir = rtrim($application->base_directory, '/');
    $composeFile = $application->docker_compose_location;
    if (! $content) {
        throw new RuntimeException("Docker Compose file at $workdir$composeFile (branch: {$application->git_branch}) is empty.<br><br>Check that the file in the repository has content and that your changes are committed and pushed.");
    }
    try {
        validateDockerComposeForInjection($content);
    } catch (\Exception $e) {
        throw new App\Exceptions\DeploymentException(e("The Docker Compose file at {$workdir}{$composeFile} (branch: {$application->git_branch}) is not safe to use, so Coolify did not load it. {$e->getMessage()}"));
    }
    $application->docker_compose_raw = $content;
    $application->save();
    $parsedServices = $application->parse();
    if ($application->docker_compose_domains) {
        (fn () => $this->reconcileDockerComposeDomains($parsedServices))->call($application);
    }
}

/** The preview's columns that the parser and generate_preview_fqdn_compose() read and write. */
function previewRow(ApplicationPreview $preview): array
{
    return (array) DB::table('application_previews')->where('id', $preview->id)->first(['fqdn', 'docker_compose_domains', 'domain_port_overrides']);
}

/**
 * DP-149, a preview of the case's application, after its "deploy": the preview row and its preview variables are
 * created, then
 *   "domains": generate_preview_fqdn_compose() with the case's flags (what the webhook, the Previews page and the job's
 *              constructor run);
 *   "parse":   the deployment's pull request parse, parse(pull_request_id, preview_id, commit) — with the Compose file
 *              of the pull request (usesPullRequestComposeFile) when the case gives one — and the file it returns, as
 *              Yaml::dump(…, 10, 2), the rows it left, and previewSharedNetworkHostnameWarnings();
 *   "cleanup": the volumes the preview's forceDeleting hook removes (generatedComposeVolumeNames() of a pull request parse).
 */
function preview(Application $application, array $input, string $commit): array
{
    $preview = ApplicationPreview::forceCreate([
        'uuid' => 'prv0uuid0000000000000001',
        'application_id' => $application->id,
        'pull_request_id' => $input['pull_request_id'],
        'pull_request_html_url' => 'https://github.com/example/compose-app/pull/'.$input['pull_request_id'],
        'git_type' => 'github',
        'fqdn' => $input['fqdn'] ?? null,
        'docker_compose_domains' => $input['docker_compose_domains'] ?? null,
        'domain_port_overrides' => $input['domain_port_overrides'] ?? null,
        'keeps_production_values' => $input['keeps_production_values'] ?? false,
    ]);
    foreach ($input['variables'] ?? [] as $variable) {
        $existing = EnvironmentVariable::where('resourceable_type', Application::class)->where('resourceable_id', $application->id)->where('is_preview', true)->where('key', $variable['key'])->first();
        if ($existing) {
            $existing->update($variable);
        } else {
            EnvironmentVariable::create(['resourceable_type' => Application::class, 'resourceable_id' => $application->id, 'is_preview' => true] + $variable);
        }
    }
    $result = ['before' => ['state' => state($application->fresh()), 'preview' => previewRow($preview)]];
    try {
        $preview = $preview->fresh();
        $preview->generate_preview_fqdn_compose(generateWithoutApplicationDomain: $input['generateWithoutApplicationDomain'] ?? false, keepExistingDomains: $input['keepExistingDomains'] ?? false);
        $result['domains'] = ['state' => state($application->fresh()), 'preview' => previewRow($preview)];
    } catch (Throwable $e) {
        return $result + ['domains' => ['thrown' => get_class($e).': '.$e->getMessage()]];
    }
    try {
        $application = $application->fresh();
        if (isset($input['compose'])) {
            $application->docker_compose_raw = $input['compose'];
            $application->syncOriginalAttribute('docker_compose_raw');
            $application->usesPullRequestComposeFile = true;
        }
        $parsed = $application->parse(pull_request_id: $input['pull_request_id'], preview_id: $preview->id, commit: $commit);
        $result['parse'] = [
            'compose' => Symfony\Component\Yaml\Yaml::dump(convertToArray($parsed), 10, 2),
            'state' => state($application),
            'preview' => previewRow($preview),
            'shared_network_warnings' => $application->previewSharedNetworkHostnameWarnings(),
        ];
    } catch (Throwable $e) {
        return $result + ['parse' => ['thrown' => get_class($e).': '.$e->getMessage()]];
    }
    $application = $application->fresh();
    $preview = $preview->fresh();
    $volumes = collect(data_get($application->parse(pull_request_id: $input['pull_request_id']), 'volumes', []));
    $result['cleanup'] = ['volumes' => (fn () => $this->generatedComposeVolumeNames($application, $volumes))->call($preview), 'state' => state($application->fresh())];

    return $result;
}

$out = ['fixture' => ['now' => '2026-01-01T00:00:00Z', 'coolify_version' => config('constants.coolify.version'), 'base_configuration_dir' => base_configuration_dir()], 'variants' => [], 'cases' => []];

foreach ($cases['cases'] as $case) {
    if ($only !== '' && ! str_starts_with($case['id'], $only)) {
        continue;
    }
    $case = array_replace($defaults, $case, ['application' => ($case['application'] ?? []) + $defaults['application']]);
    $variant = VARIANTS[$case['server']];
    // Every case has server id 1: the identity map must not hand out the server of the case before.
    Server::flushIdentityMap();
    DB::beginTransaction();
    try {
        $team = Team::forceCreate(['name' => 'Fixture Team', 'personal_team' => false, 'show_boarding' => false]);
        $server = Server::forceCreate(['uuid' => 'srv0uuid0000000000000001', 'name' => 'fixture-server', 'ip' => '203.0.113.10', 'team_id' => $team->id, 'private_key_id' => 1]);
        if ($variant !== null) {
            if ($variant['proxy'] !== null) {
                $server->proxy->type = $variant['proxy'];
                $server->save();
            }
            $server->settings->generate_exact_labels = $variant['generate_exact_labels'];
            $server->settings->wildcard_domain = $variant['wildcard_domain'];
            $server->settings->save();
            $server = $server->fresh();
        }
        $destination = StandaloneDocker::where('server_id', $server->id)->firstOrFail();
        $project = Project::forceCreate(['uuid' => 'prj0uuid0000000000000001', 'name' => 'Fixture Project', 'team_id' => $team->id]);
        $environment = Environment::where('project_id', $project->id)->firstOrFail();
        $application = new Application;
        $application->forceFill($case['application'] + [
            'environment_id' => $environment->id,
            'destination_id' => $destination->id,
            'destination_type' => $destination->getMorphClass(),
            'docker_compose_domains' => $case['domains'],
        ])->save();
        $application = $application->fresh();
        if ($case['settings']) {
            $application->settings->forceFill($case['settings'])->save();
        }
        foreach ($case['variables'] as $index => $variable) {
            EnvironmentVariable::create(['resourceable_type' => Application::class, 'resourceable_id' => $application->id, 'is_preview' => false, 'order' => $index + 1] + $variable);
        }
        foreach ($case['persistentStorages'] as $storage) {
            LocalPersistentVolume::create(['resource_type' => Application::class, 'resource_id' => $application->id] + $storage);
        }
        foreach ($case['fileStorages'] as $storage) {
            LocalFileVolume::create(['resource_type' => Application::class, 'resource_id' => $application->id] + $storage);
        }
        $application = $application->fresh();
        if (! isset($out['variants'][$case['server']])) {
            $out['variants'][$case['server']] = [
                'ip' => $server->ip,
                'wildcard_domain' => $server->settings->wildcard_domain,
                'proxy_type' => $server->proxyType(),
                'generate_exact_labels' => (bool) $server->settings->generate_exact_labels,
                'traefik_certificate_resolver' => $server->traefikCertificateResolver(),
                'is_traffic_analytics_enabled' => (bool) $server->isTrafficAnalyticsEnabled(),
                'caddy_supports_log_append' => (bool) $server->caddySupportsLogAppend(),
                'is_log_drain_enabled' => (bool) $server->isLogDrainEnabled(),
                'network' => $destination->network,
                'project' => $project->name,
                'environment' => $environment->name,
            ];
        }
        $before = state($application);
        $result = ['before' => $before];
        try {
            loadComposeFile($application, $case['compose']);
            $result['load'] = state($application);
        } catch (Throwable $e) {
            $result['load'] = ['thrown' => get_class($e).': '.$e->getMessage(), 'state' => state($application->fresh())];
            $out['cases'][$case['id']] = $result;
            continue;
        }
        try {
            $application = $application->fresh();
            loadComposeFile($application, $case['compose']);
            $application = $application->fresh();
            $application->parse(commit: $case['commit']);
            $deploy = state($application);
            $result['deploy'] = $deploy == $result['load'] ? 'same' : $deploy;
        } catch (Throwable $e) {
            $result['deploy'] = ['thrown' => get_class($e).': '.$e->getMessage()];
        }
        if (isset($case['preview']) && ! isset($result['deploy']['thrown'])) {
            $result['preview'] = preview($application->fresh(), $case['preview'], $case['commit']);
        }
        $out['cases'][$case['id']] = $result;
    } finally {
        DB::rollBack();
    }
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR)."\n";
