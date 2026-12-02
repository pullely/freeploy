<?php
// Runs Coolify's own runtime log helpers (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints
// goldens.json. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
//   select  App\Support\RuntimeLogTargets::select($servers, $deployment, $service, $groupDeployments)
//   merge   App\Livewire\Project\Shared\GetLogs::joinMergedLines($groups, $strip, $export) for the four combinations,
//           and stripDockerTimestamp() of each line (private: called by reflection on an instance without its
//           constructor)
//   sort    the sort of GetLogs::runLogCommand() for timestamped output — the one expression copied from it, as the
//           method itself runs the SSH process
//
// The application is booted as Coolify's own test suite boots it, so that its helpers (str(), data_get(),
// format_docker_labels_to_json()) are Coolify's.

use App\Livewire\Project\Shared\GetLogs;
use App\Support\RuntimeLogTargets;

[$root, $casesFile] = [$argv[1], $argv[2]];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$cases = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$out = ['select' => [], 'merge' => [], 'strip' => [], 'sort' => []];

foreach ($cases['select'] as $case) {
    $out['select'][$case['id']] = RuntimeLogTargets::select($case['servers'], $case['deployment'], $case['service'], $case['groupDeployments']);
}

$getLogs = (new ReflectionClass(GetLogs::class))->newInstanceWithoutConstructor();
$join = new ReflectionMethod(GetLogs::class, 'joinMergedLines');
$strip = new ReflectionMethod(GetLogs::class, 'stripDockerTimestamp');
foreach ($cases['merge'] as $case) {
    $results = [];
    foreach ([[false, false], [true, false], [false, true], [true, true]] as [$stripTimestamp, $export]) {
        $results[($stripTimestamp ? 'strip' : 'keep').'-'.($export ? 'export' : 'show')] = $join->invoke($getLogs, $case['groups'], $stripTimestamp, $export);
    }
    $out['merge'][$case['id']] = $results;
    foreach ($case['groups'] as $group) {
        foreach (explode("\n", $group['logs']) as $line) {
            $out['strip'][] = ['line' => $line, 'stripped' => $strip->invoke($getLogs, $line)];
        }
    }
}

foreach ($cases['sort'] as $case) {
    $logs = $case['logs'];
    // GetLogs::runLogCommand(), when $timestamped:
    $logs = str($logs)->split('/\n/')->sort(function ($a, $b) {
        return explode(' ', $a)[0] <=> explode(' ', $b)[0];
    })->join("\n");
    $out['sort'][$case['id']] = $logs;
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), "\n";
