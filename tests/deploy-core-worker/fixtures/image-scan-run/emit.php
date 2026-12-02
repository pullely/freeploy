<?php
// Calls Coolify's own image scanning commands and parsers — coollabsio/coolify@91b7e3e (Apache-2.0); nothing in here is
// a port — over cases.json and prints goldens.json (see README.md):
//
//   php emit.php <coolify root with vendor/> cases.json > goldens.json
//
// No database and no server: each server is an unsaved Server with its user, server_metadata and an unsaved
// ServerSetting as its `settings` relation.
//
// Output: {
//   "limits":   { "<server>": syftTimeout, grypeTimeout, saveTimeout, cpus, memoryOptionsMb, cpuOptions, lockTtl,
//                 sbomStepTimeout, registrySbomStepTimeout, grypeStepTimeout, gateScanReserveSeconds },
//   "commands": { "<case id>": { "commands": [...] } | { "thrown": "<class>: <message>" } },
//   "parseOutput": { "<case id>": ScannerCommands::parseOutput() },
//   "readPayload": { "<case id>": ScanImage::readPayload() },
//   "grype":    { "<case id>": GrypeReportParser::parse() with each finding's toArray() },
//   "syft":     { "<case id>": SyftPackageParser::parse() with each package's toArray() },
//   "titles":   { "<case id>": ScannerText::title() },
//   "buildsImage": not emitted (it reads the application's models)
// }

use App\Actions\ImageScan\ScanImage;
use App\Models\Server;
use App\Models\ServerSetting;
use App\Services\ImageScan\Finding;
use App\Services\ImageScan\GrypeReportParser;
use App\Services\ImageScan\Package;
use App\Services\ImageScan\ScannerCommands;
use App\Services\ImageScan\ScannerText;
use App\Services\ImageScan\SyftPackageParser;

$root = $argv[1];
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$cases = json_decode(file_get_contents($argv[2]), true, 512, JSON_THROW_ON_ERROR);

$servers = [];
foreach ($cases['servers'] as $name => $spec) {
    $server = new Server;
    $server->forceFill(['user' => $spec['user'] ?? 'root', 'name' => $name]);
    $server->setAttribute('server_metadata', $spec['metadata'] ?? null);
    $settings = new ServerSetting;
    $settings->forceFill($spec['settings'] ?? []);
    $server->setRelation('settings', $settings);
    $servers[$name] = $server;
}

$out = ['limits' => [], 'commands' => [], 'parseOutput' => [], 'readPayload' => [], 'grype' => [], 'syft' => [], 'titles' => []];

foreach ($servers as $name => $server) {
    $out['limits'][$name] = [
        'syftTimeout' => ScannerCommands::syftTimeout($server),
        'grypeTimeout' => ScannerCommands::grypeTimeout($server),
        'saveTimeout' => ScannerCommands::saveTimeout($server),
        'cpus' => ScannerCommands::cpus($server),
        'memoryOptionsMb' => ScannerCommands::memoryOptionsMb($server),
        'cpuOptions' => ScannerCommands::cpuOptions($server),
        'lockTtl' => ScanImage::lockTtl($server),
        'sbomStepTimeout' => ScanImage::sbomStepTimeout($server),
        'registrySbomStepTimeout' => ScanImage::registrySbomStepTimeout($server),
        'grypeStepTimeout' => ScanImage::grypeStepTimeout($server),
        'gateScanReserveSeconds' => ScanImage::gateScanReserveSeconds($server),
    ];
}
$out['maxLockTtl'] = ScanImage::MAX_LOCK_TTL;

foreach ($cases['commands'] as $case) {
    try {
        $commands = new ScannerCommands($servers[$case['server']], $case['runId']);
        $out['commands'][$case['id']] = ['commands' => $commands->{$case['method']}(...($case['args'] ?? []))];
    } catch (Throwable $e) {
        $out['commands'][$case['id']] = ['thrown' => get_class($e).': '.$e->getMessage()];
    }
}

foreach ($cases['parseOutput'] as $case) {
    $out['parseOutput'][$case['id']] = ScannerCommands::parseOutput($case['output']);
}

foreach ($cases['readPayload'] as $case) {
    $out['readPayload'][$case['id']] = ScanImage::readPayload($case['result']);
}

$ndjson = fn (array $case): string => array_key_exists('ndjson', $case)
    ? $case['ndjson']
    : implode("\n", array_map(fn ($row) => is_string($row) ? $row : json_encode($row, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), $case['rows']));

foreach ($cases['grype'] as $case) {
    $parsed = (new GrypeReportParser)->parse($ndjson($case), ...(isset($case['limit']) ? [$case['limit']] : []));
    $out['grype'][$case['id']] = [
        'findings' => array_map(fn (Finding $f) => $f->toArray(), $parsed['findings']),
        'truncated' => $parsed['truncated'],
        'eol' => $parsed['eol'],
    ];
}

foreach ($cases['syft'] as $case) {
    $parsed = (new SyftPackageParser)->parse($ndjson($case), ...(isset($case['limit']) ? [$case['limit']] : []));
    $out['syft'][$case['id']] = [
        'packages' => array_map(fn (Package $p) => $p->toArray(), $parsed['packages']),
        'truncated' => $parsed['truncated'],
    ];
}

foreach ($cases['titles'] as $case) {
    $out['titles'][$case['id']] = ScannerText::title($case['description'], $case['related'], $case['package'], $case['version'], $case['severity']);
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION | JSON_THROW_ON_ERROR), "\n";
