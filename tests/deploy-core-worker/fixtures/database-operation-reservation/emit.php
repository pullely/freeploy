<?php
// Runs Coolify's own DatabaseOperationReservation (coollabsio/coolify@91b7e3e, Apache-2.0) and prints goldens.json —
// nothing here is a port. Usage:
//
//   php emit.php <coolify root with vendor/ and a .env> > goldens.json
//
// The application is booted as Coolify's test suite boots it, with the array cache. Printed: the messages and the
// lengths Freeploy takes over (ResourceStartActivity's and DatabaseOperationReservation's constants,
// CleanupDatabaseImportUploads::MAX_AGE_HOURS), and a trace of the reservation's rules — each call with what it
// answered: two requests for one database (the second is refused), the holder's renew, a stranger's renew and release
// (both without effect), isHeldByOther() for the holder and for anyone else, the release, a new acquire; then a
// reservation whose TTL passed (time travels past TTL_SECONDS): its renew fails, and a new request takes the database.

use App\Console\Commands\CleanupDatabaseImportUploads;
use App\Support\DatabaseOperationReservation as R;
use App\Support\ResourceStartActivity;
use Illuminate\Support\Carbon;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
config(['cache.default' => 'array']);
Carbon::setTestNow(Carbon::parse('2026-11-20 10:11:12', 'UTC'));

$db = 'db0000000000000000000001';
$trace = [];
$step = function (string $call, $answer) use (&$trace) {
    $trace[] = ['call' => $call, 'answer' => $answer];

    return $answer;
};
$first = $step('acquire', R::acquire($db));
$step('acquire again', R::acquire($db));
$step('renew by the holder', R::renew($db, $first));
$step('renew by a stranger', R::renew($db, 'not-the-token'));
R::release($db, 'not-the-token');
$step('isHeldByOther after a stranger\'s release', R::isHeldByOther($db));
$step('isHeldByOther for the holder', R::isHeldByOther($db, $first));
R::release($db, $first);
$step('isHeldByOther after the holder\'s release', R::isHeldByOther($db));
$second = $step('acquire after the release', R::acquire($db));
Carbon::setTestNow(Carbon::now()->addSeconds(R::TTL_SECONDS + 1));
$step('renew after the TTL', R::renew($db, $second));
$step('acquire after the TTL', R::acquire($db) !== null);

// Tokens are random: each is written as whether one was given.
foreach ($trace as &$t) {
    if (is_string($t['answer'])) {
        $t['answer'] = 'token';
    }
}

echo json_encode([
    'messages' => [
        'inProgress' => ResourceStartActivity::DATABASE_OPERATION_IN_PROGRESS_MESSAGE,
        'expired' => R::EXPIRED_MESSAGE,
    ],
    'seconds' => [
        'reservation' => R::TTL_SECONDS,
        'start' => ResourceStartActivity::DATABASE_START_LOCK_SECONDS,
        'import' => ResourceStartActivity::IMPORT_MIN_STALE_AFTER_SECONDS,
        'uploadMaxAge' => CleanupDatabaseImportUploads::MAX_AGE_HOURS * 3600,
    ],
    'key' => R::key($db),
    'trace' => $trace,
], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
