<?php
// Runs Coolify's own code (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints goldens.json —
// nothing here is a port. The GitLab, Gitea and Bitbucket webhooks and the Git import commands of repositories on
// those hosts (freeploy-coolify-parity DP-153). Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// Booted as Coolify's test suite boots it (the `testing` connection: SQLite in memory and every migration), time
// standing still at NOW. No server is contacted: Process::fake() answers every SSH process (CleanupPreviewDeployment's
// docker commands) with nothing, and every queued job is Queue::fake()'s.
//
// Case kinds:
//   "gitImports"  Application::generateGitImportCommands() of an application (its repository, branch, deploy key and Git
//                 settings) for a deployment, a pull request and its git type, a commit → { commands, branch, fullRepoUrl }
//   "webhooks"    a delivery to /webhooks/source/{gitlab,gitea,bitbucket}/events[/manual] through Laravel's HTTP kernel,
//                 with the team, servers, applications and GitLab or Gitea App it is for → the answer (status, content
//                 type, body), the previews and deployment rows it left, the jobs it queued
//
// A random value Coolify makes (new_public_id(), a preview's random domain part) is written as <uuid:n> where it
// occurs, numbered by first appearance in the case.

use App\Models\Application;
use App\Models\ApplicationDeploymentQueue;
use App\Models\ApplicationPreview;
use App\Models\GiteaApp;
use App\Models\GitlabApp;
use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\Project;
use App\Models\Server;
use App\Models\StandaloneDocker;
use App\Models\Team;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Process;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Facades\RateLimiter;

[$root, $casesFile] = [$argv[1], $argv[2]];
$only = $argv[3] ?? '';
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$kernel = $app->make(Illuminate\Contracts\Http\Kernel::class);
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
$scratch = sys_get_temp_dir().'/freeploy-git-host-goldens-'.getmypid();
@mkdir($scratch, 0700, true);
config([
    'broadcasting.default' => 'null',
    'queue.default' => 'sync',
    'cache.default' => 'array',
    'app.url' => 'https://app.example.test',
    'constants.ssh.mux_enabled' => false,
    'filesystems.disks.ssh-keys.root' => $scratch.'/keys',
    'filesystems.disks.ssh-mux.root' => $scratch.'/mux',
]);

const NOW = '2026-11-20 10:11:12';

/** A model saved with exactly these attributes, guarded or not. */
function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

/** Replace each random value by a stable placeholder, numbered by first appearance. */
final class Masker
{
    private array $seen = [];

    public function mask(mixed $value, array $randoms): mixed
    {
        if (is_array($value)) {
            $masked = [];
            foreach ($value as $key => $item) {
                $masked[is_string($key) ? $this->mask($key, $randoms) : $key] = $this->mask($item, $randoms);
            }

            return $masked;
        }
        if (! is_string($value)) {
            return $value;
        }
        foreach ($randoms as $random) {
            if ($random === '' || ! str_contains($value, $random)) {
                continue;
            }
            $this->seen[$random] ??= '<uuid:'.(count($this->seen) + 1).'>';
            $value = str_replace($random, $this->seen[$random], $value);
        }

        return $value;
    }
}

function migrateFresh(): void
{
    Artisan::call('migrate:fresh', ['--force' => true]);
    InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
    DB::table('instance_settings')->where('id', 0)->update(['fqdn' => 'https://app.example.test']);
}

/** The team, its servers (functional unless the case says so), the GitLab or Gitea App and the applications of a case. */
function world(array $setup): array
{
    $team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
    $key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => $setup['serverKey']]);
    $servers = [];
    foreach ($setup['servers'] as $index => $server) {
        $row = make(Server::class, ['uuid' => 'srv'.str_pad((string) ($index + 1), 22, '0', STR_PAD_LEFT), 'name' => $server['name'], 'ip' => $server['ip'] ?? '10.0.0.'.($index + 2), 'team_id' => $team->id, 'private_key_id' => $key->id]);
        $row->settings->forceFill(['is_reachable' => $server['functional'], 'is_usable' => $server['functional'], 'force_disabled' => false])->save();
        $servers[] = $row;
    }
    Server::flushIdentityMap();
    $project = make(Project::class, ['uuid' => 'prj0000000000000000000001', 'team_id' => $team->id, 'name' => 'Project']);
    $environment = $project->environments()->first();
    $environment->forceFill(['uuid' => 'env0000000000000000000001'])->save();
    $source = null;
    if (isset($setup['gitlabApp'])) {
        $source = make(GitlabApp::class, $setup['gitlabApp'] + ['uuid' => 'glb0000000000000000000001', 'name' => 'GitLab', 'team_id' => $team->id, 'api_url' => 'https://gitlab.com/api/v4', 'html_url' => 'https://gitlab.com']);
    }
    if (isset($setup['giteaApp'])) {
        $source = make(GiteaApp::class, $setup['giteaApp'] + ['uuid' => 'gte0000000000000000000001', 'name' => 'Gitea', 'team_id' => $team->id, 'api_url' => 'https://gitea.example.com/api/v1', 'html_url' => 'https://gitea.example.com']);
    }
    $applications = [];
    foreach ($setup['applications'] as $index => $spec) {
        $destination = StandaloneDocker::where('server_id', $servers[$spec['server'] ?? 0]->id)->firstOrFail();
        $sourceColumns = ($spec['source'] ?? null) === 'app' ? ['source_id' => $source->id, 'source_type' => $source->getMorphClass()] : [];
        $application = make(Application::class, array_diff_key($spec, ['server' => 1, 'source' => 1, 'settings' => 1]) + $sourceColumns + [
            'uuid' => 'app'.str_pad((string) ($index + 1), 22, '0', STR_PAD_LEFT),
            'environment_id' => $environment->id,
            'destination_id' => $destination->id,
            'destination_type' => $destination->getMorphClass(),
            'build_pack' => 'nixpacks',
            'ports_exposes' => '3000',
        ]);
        $application->settings->forceFill($spec['settings'] ?? [])->save();
        $applications[] = $application;
    }
    foreach ($setup['previews'] ?? [] as $index => $preview) {
        make(ApplicationPreview::class, ['uuid' => 'prv'.str_pad((string) ($index + 1), 22, '0', STR_PAD_LEFT), 'application_id' => $applications[$preview['application']]->id] + array_diff_key($preview, ['application' => 1]));
    }
    foreach ($setup['deployments'] ?? [] as $index => $deployment) {
        $application = $applications[$deployment['application']];
        make(ApplicationDeploymentQueue::class, ['deployment_uuid' => 'dep'.str_pad((string) ($index + 1), 22, '0', STR_PAD_LEFT), 'application_id' => $application->id, 'server_id' => $application->destination->server_id] + array_diff_key($deployment, ['application' => 1]));
    }

    return $applications;
}

function webhook(array $case, $kernel): array
{
    Cache::flush();
    RateLimiter::clear('x');
    Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
    Queue::fake();
    Process::fake();
    $applications = world($case['setup']);
    $headers = [];
    foreach ($case['headers'] as $name => $value) {
        $headers['HTTP_'.strtoupper(str_replace('-', '_', $name))] = $value;
    }
    if (isset($case['headers']['Content-Type'])) {
        $headers['CONTENT_TYPE'] = $case['headers']['Content-Type'];
    }
    $headers['REMOTE_ADDR'] = '192.0.2.10';
    $fields = [];
    if (($case['headers']['Content-Type'] ?? '') === 'application/x-www-form-urlencoded') {
        parse_str($case['body'], $fields);
    }
    $request = Illuminate\Http\Request::create($case['path'], 'POST', $fields, [], [], $headers, $case['body']);
    $response = $kernel->handle($request);
    $kernel->terminate($request, $response);
    $uuids = array_map(fn ($a) => $a->uuid, $applications);
    $previews = DB::table('application_previews')->orderBy('id')->get()->map(fn ($p) => [
        'application' => array_search(Application::find($p->application_id)?->uuid, $uuids, true),
        'pull_request_id' => $p->pull_request_id,
        'pull_request_html_url' => $p->pull_request_html_url,
        'fqdn' => $p->fqdn,
        'domain_port_overrides' => $p->domain_port_overrides === null ? null : json_decode($p->domain_port_overrides, true),
        'git_type' => $p->git_type,
        'is_same_repository' => (bool) $p->is_same_repository,
        'deleted' => $p->deleted_at !== null,
        'uuid' => $p->uuid,
    ])->all();
    $deployments = DB::table('application_deployment_queues')->orderBy('id')->get()->map(fn ($d) => [
        'application' => array_search(Application::find($d->application_id)?->uuid, $uuids, true),
        'status' => $d->status,
        'pull_request_id' => $d->pull_request_id,
        'commit' => $d->commit,
        'git_type' => $d->git_type,
        'is_webhook' => (bool) $d->is_webhook,
        'deployment_uuid' => $d->deployment_uuid,
    ])->all();
    $jobs = [];
    foreach (Queue::pushedJobs() as $class => $pushed) {
        $jobs[] = [$class, count($pushed)];
    }
    $randoms = array_merge(
        array_column($previews, 'uuid'),
        array_column($deployments, 'deployment_uuid'),
        ...array_map(fn ($p) => preg_match_all('#(?<![a-z0-9])[a-z0-9]{24}(?![a-z0-9])#', (string) $p['fqdn'], $m) > 0 ? $m[0] : [], $previews),
    );

    return (new Masker)->mask([
        'status' => $response->getStatusCode(),
        'contentType' => $response->headers->get('Content-Type'),
        'retryAfter' => $response->headers->get('Retry-After'),
        'body' => $response->getContent(),
        'previews' => array_map(fn ($p) => array_diff_key($p, ['uuid' => 1]), $previews),
        'deployments' => array_map(fn ($d) => array_diff_key($d, ['deployment_uuid' => 1]), $deployments),
        'jobs' => $jobs,
    ], array_values(array_filter($randoms)));
}

function gitImport(array $case): array
{
    Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
    $spec = $case['application'];
    $applications = world(['serverKey' => $case['serverKey'], 'servers' => [['name' => 'server', 'functional' => true]], 'applications' => [array_diff_key($spec, ['deployKey' => 1])]]);
    $application = $applications[0];
    if (isset($spec['deployKey'])) {
        $deployKey = make(PrivateKey::class, ['uuid' => 'key0000000000000000000009', 'name' => 'deploy', 'team_id' => $application->environment->project->team_id, 'private_key' => $spec['deployKey'], 'is_git_related' => true]);
        $application->forceFill(['private_key_id' => $deployKey->id])->save();
    }
    $application = Application::find($application->id);
    $a = $case['args'];
    try {
        $result = $application->generateGitImportCommands(deployment_uuid: $a['deploymentUuid'], pull_request_id: $a['pullRequestId'] ?? 0, git_type: $a['gitType'] ?? null, commit: $a['commit'] ?? null);
    } catch (Throwable $e) {
        return ['ok' => false, 'error' => get_class($e).': '.$e->getMessage()];
    }
    $commands = $result['commands'];
    if (! is_string($commands)) {
        $commands = collect($commands)->map(fn ($c) => is_string($c) ? ['command' => $c] : [
            'command' => $c['command'] ?? $c[0] ?? json_encode($c),
            'hidden' => (bool) ($c['hidden'] ?? false),
            'skip_command_log' => (bool) ($c['skip_command_log'] ?? false),
        ])->values()->all();
    }

    return ['ok' => true, 'commands' => $commands, 'branch' => $result['branch'], 'fullRepoUrl' => $result['fullRepoUrl']];
}

$cases = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = ['now' => Carbon::parse(NOW, 'UTC')->toJSON(), 'gitImports' => [], 'webhooks' => []];
migrateFresh();
foreach (['gitImports' => 'gitImport', 'webhooks' => 'webhook'] as $group => $runner) {
    foreach ($cases[$group] ?? [] as $case) {
        if ($only !== '' && ! str_starts_with($case['id'], $only)) {
            continue;
        }
        DB::beginTransaction();
        try {
            $out[$group][$case['id']] = $runner === 'webhook' ? webhook($case, $kernel) : gitImport($case);
        } finally {
            DB::rollBack();
        }
    }
}
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), "\n";
