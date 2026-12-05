<?php
// Calls Coolify's real MCP server — coollabsio/coolify@91b7e3e (Apache-2.0); nothing in here is a port — and prints
// what its list methods answer, so that Freeploy's /mcp can be compared with it (see README.md).
//
//   DB_HOST=127.0.0.1 DB_PORT=5432 DB_DATABASE=… DB_USERNAME=… DB_PASSWORD=… \
//     php emit.php <coolify root with vendor/ and a .env> <cases.json> > goldens.json
//
// Database: PostgreSQL with all of Coolify's migrations (`migrate:fresh`), as the /api/v1 emitter's
// (../../../deploy-core-worker/fixtures/api/emit.php). The fixture is one team with the MCP server enabled, its owner
// and the tokens of cases.json; every case runs in a transaction that is rolled back. Each request is a JSON-RPC POST
// to /mcp through Laravel's HTTP kernel, with every middleware of routes/ai.php. A list answered in pages is followed
// through its nextCursor, and every page is printed.
//
// Fixed: the clock (2026-01-01T00:00:00Z), every id of the fixture, the tokens' plain text.

use App\Models\GithubApp;
use App\Models\InstanceSettings;
use App\Models\PersonalAccessToken;
use App\Models\Team;
use App\Models\User;
use Illuminate\Contracts\Http\Kernel as HttpKernel;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Bus;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Notification;
use Illuminate\Support\Facades\Queue;

$root = $argv[1];
$cases = json_decode(file_get_contents($argv[2]), true, 512, JSON_THROW_ON_ERROR);

foreach (['DB_CONNECTION' => 'pgsql', 'CACHE_DRIVER' => 'array', 'CACHE_STORE' => 'array', 'QUEUE_CONNECTION' => 'sync', 'SESSION_DRIVER' => 'array', 'APP_DEBUG' => 'false', 'APP_MAINTENANCE_STORE' => 'array', 'LOG_CHANNEL' => 'null'] as $key => $value) {
    putenv("$key=$value");
    $_ENV[$key] = $_SERVER[$key] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
ob_start();
Artisan::call('migrate:fresh', ['--force' => true]);
ob_end_clean();
Bus::fake();
Queue::fake();
Notification::fake();
Carbon::setTestNow(Carbon::parse('2026-01-01T00:00:00Z'));
\Carbon\CarbonImmutable::setTestNow(\Carbon\CarbonImmutable::parse('2026-01-01T00:00:00Z'));

$fixture = $cases['fixture'];

// ── the fixture ─────────────────────────────────────────────────────────────
InstanceSettings::unguarded(fn () => InstanceSettings::query()->updateOrCreate(['id' => 0], ['is_api_enabled' => true, 'is_mcp_server_enabled' => true, 'allowed_ips' => null]));
$t = $fixture['team'];
Team::unguarded(fn () => Team::query()->forceCreate(['id' => $t['id'], 'name' => $t['name'], 'personal_team' => false, 'is_mcp_server_enabled' => true]));
// The user's created hook makes a personal team: its id follows the fixture's.
DB::statement("SELECT setval(pg_get_serial_sequence('teams', 'id'), (SELECT MAX(id) FROM teams))");
$u = $fixture['user'];
$user = User::unguarded(fn () => User::query()->forceCreate(['id' => $u['id'], 'name' => $u['name'], 'email' => $u['email'], 'password' => bcrypt('password'), 'current_team_id' => $t['id']]));
$user->teams()->attach($t['id'], ['role' => $u['role']]);
foreach ($fixture['tokens'] as $k) {
    PersonalAccessToken::unguarded(fn () => PersonalAccessToken::query()->forceCreate([
        'id' => $k['id'],
        'tokenable_type' => User::class,
        'tokenable_id' => $u['id'],
        'name' => $k['key'],
        'token' => hash('sha256', $k['secret']),
        'abilities' => $k['abilities'],
        'team_id' => $t['id'],
    ]));
}
foreach (['teams', 'users', 'personal_access_tokens'] as $table) {
    DB::statement("SELECT setval(pg_get_serial_sequence('{$table}', 'id'), GREATEST((SELECT COALESCE(MAX(id), 0) FROM {$table}), 1))");
}

// ── the requests ────────────────────────────────────────────────────────────
$kernel = $app->make(HttpKernel::class);
$tokens = collect($fixture['tokens'])->keyBy('key');

$post = function (string $token, array $payload) use ($kernel, $tokens, $app): array {
    $server = [
        'HTTP_ACCEPT' => 'application/json, text/event-stream',
        'CONTENT_TYPE' => 'application/json',
        'REMOTE_ADDR' => '127.0.0.1',
        'HTTP_AUTHORIZATION' => 'Bearer '.$tokens[$token]['id'].'|'.$tokens[$token]['secret'],
    ];
    $content = json_encode($payload, JSON_UNESCAPED_SLASHES);
    $request = Request::createFromBase(\Symfony\Component\HttpFoundation\Request::create('/mcp', 'POST', [], [], [], $server, $content));
    $app['auth']->forgetGuards();
    $response = $kernel->handle($request);
    $kernel->terminate($request, $response);

    return ['status' => $response->getStatusCode(), 'content-type' => $response->headers->get('content-type'), 'text' => $response->getContent()];
};

$out = [];
foreach ($cases['cases'] as $case) {
    DB::beginTransaction();
    Cache::flush();
    if ($case['githubApp'] ?? false) {
        GithubApp::unguarded(fn () => GithubApp::query()->forceCreate(['id' => 1, 'uuid' => 'mcp-parity-github-app', 'name' => 'Parity App', 'api_url' => 'https://api.github.com', 'html_url' => 'https://github.com', 'custom_user' => 'git', 'custom_port' => 22, 'is_public' => true, 'is_system_wide' => false, 'team_id' => $fixture['team']['id']]));
    }
    $pages = [];
    $cursor = null;
    $id = 1;
    do {
        $params = $cursor === null ? new \stdClass : ['cursor' => $cursor];
        $answer = $post($case['token'], ['jsonrpc' => '2.0', 'id' => $id++, 'method' => $case['method'], 'params' => $params]);
        $pages[] = $answer;
        $json = json_decode($answer['text'], true);
        $cursor = $json['result']['nextCursor'] ?? null;
    } while ($cursor !== null && count($pages) < 20);
    DB::rollBack();
    $out[] = ['name' => $case['name'], 'pages' => $pages];
}

echo json_encode(['source' => 'coollabsio/coolify@91b7e3e509dee1eb5cee7c41fe151be03b03092e', 'cases' => $out], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
