<?php
// DP-251: runs Coolify's own code (coollabsio/coolify@91b7e3e, Apache-2.0) for the scheduled patch check and the
// Patching page's settings, and prints goldens.json — nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/> > goldens.json
//
// The Laravel application is booted as fixtures/swarm/emit.php boots it. Recorded:
//   cron         ServerManagerJob::patchCheckCron($server) for servers of several ids and patch_check_frequency values
//   due          shouldRunCronNow() of each cron at a few instants and server time zones, with no earlier run
//   frequencies  Patches::isValidPatchCheckFrequency() of check frequencies (the page's validation), at NOW
//   times        preg_match(ConfigureAutomaticSecurityUpdates::TIME_PATTERN) of times
//   commands     ConfigureAutomaticSecurityUpdates::commands() for apt and dnf, on and off, and supportFor()
//   handle       ConfigureAutomaticSecurityUpdates::handle()'s refusals (an invalid time, an unsupported manager)

use App\Actions\Server\ConfigureAutomaticSecurityUpdates;
use App\Jobs\ServerManagerJob;
use App\Livewire\Server\Security\Patches;
use App\Models\Server;
use App\Models\ServerSetting;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Cache;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
config(['cache.default' => 'array']);

const NOW = '2026-11-20 10:11:12';
Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));

/** A server as patchCheckCron() reads it: its id and its settings' patch_check_frequency (no database). */
function server(int $id, ?string $frequency): Server
{
    $server = new Server;
    $server->forceFill(['id' => $id]);
    $settings = new ServerSetting;
    $settings->forceFill(['patch_check_frequency' => $frequency]);
    $server->setRelation('settings', $settings);

    return $server;
}

$out = ['now' => NOW, 'cron' => [], 'due' => [], 'frequencies' => [], 'times' => [], 'commands' => [], 'supportFor' => [], 'handle' => []];

foreach ([1, 2, 59, 60, 61, 119, 1199, 1200, 1201, 1234, 4321] as $id) {
    foreach ([null, '', 'weekly', 'daily', 'monthly', '0 3 * * 1', '*/90 * * * *'] as $frequency) {
        $out['cron'][] = ['id' => $id, 'frequency' => $frequency, 'cron' => ServerManagerJob::patchCheckCron(server($id, $frequency))];
    }
}

$instants = ['2026-11-22 04:01:00', '2026-11-22 04:00:30', '2026-11-22 05:34:00', '2026-11-22 23:59:00', '2026-11-23 00:00:00', '2026-11-20 10:11:12', '2026-11-21 00:00:00', '2026-12-01 00:00:00'];
foreach (['1 4 * * 0', '34 5 * * 0', '59 23 * * 0', '0 0 * * *', '0 0 * * 0', '0 0 1 * *', '0 3 * * 1'] as $cron) {
    foreach ($instants as $instant) {
        foreach (['UTC', 'Europe/Berlin', 'America/New_York'] as $tz) {
            Cache::flush();
            $out['due'][] = ['cron' => $cron, 'at' => $instant, 'timezone' => $tz, 'due' => shouldRunCronNow($cron, $tz, 'k', Carbon::parse($instant, 'UTC'))];
        }
    }
}

foreach (['daily', 'weekly', 'monthly', 'hourly', 'yearly', 'annually', 'every_minute', '0 * * * *', '15 3 * * *', '*/30 * * * *', '0,30 * * * *', '0 */2 * * *', '* 3 * * *', '0 3-4 * * *', '5,10 4 * * 0', '0 0 29 2 *', '59 23 31 12 *', 'bogus', '61 * * * *', '0 24 * * *', '0 3 * *', '0 3 * * 7', ' 0 3 * * * '] as $frequency) {
    try {
        $valid = Patches::isValidPatchCheckFrequency($frequency);
    } catch (Throwable $e) {
        $valid = get_class($e).': '.$e->getMessage();
    }
    $out['frequencies'][] = ['frequency' => $frequency, 'valid' => $valid];
}

foreach (['03:00', '00:00', '23:59', '24:00', '3:00', '03:60', '12:5', 'ab:cd', '', ' 03:00', '03:00 ', "03:00\n", '19:30', '20:00', '09:09'] as $time) {
    $out['times'][] = ['time' => $time, 'valid' => preg_match(ConfigureAutomaticSecurityUpdates::TIME_PATTERN, $time) === 1];
}

foreach (['apt', 'dnf'] as $manager) {
    foreach ([true, false] as $enabled) {
        foreach (['03:00', '23:45'] as $time) {
            $out['commands'][] = ['packageManager' => $manager, 'enabled' => $enabled, 'time' => $time, 'commands' => ConfigureAutomaticSecurityUpdates::commands($manager, $enabled, $time)];
        }
    }
}
foreach (['apt', 'dnf', 'zypper', 'pacman', 'apk', '', null] as $manager) {
    $out['supportFor'][] = ['packageManager' => $manager, 'supported' => ConfigureAutomaticSecurityUpdates::supportFor($manager)];
}
foreach ([['apt', '25:00'], ['zypper', '03:00'], ['', '03:00']] as [$manager, $time]) {
    try {
        (new ConfigureAutomaticSecurityUpdates)->handle(server(1, null), $manager, true, $time);
        $thrown = null;
    } catch (Throwable $e) {
        $thrown = get_class($e).': '.$e->getMessage();
    }
    $out['handle'][] = ['packageManager' => $manager, 'time' => $time, 'thrown' => $thrown];
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), "\n";
