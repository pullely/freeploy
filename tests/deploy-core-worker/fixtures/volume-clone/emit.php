<?php
// Runs Coolify's own VolumeCloneJob helpers (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints
// goldens.json. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> cases.json > goldens.json
//
// Each case's volume configuration goes through VolumeCloneJob::createTargetVolumeCommand() and isBindVolume()
// (protected: called by reflection on a job made without its constructor), with the target volume's name and a
// persistent volume whose resource is an application (its uuid the Compose project), a service application (its
// service's uuid), or none. The application is booted as Coolify's own test suite boots it.

use App\Jobs\VolumeCloneJob;
use App\Models\Application;
use App\Models\LocalPersistentVolume;
use App\Models\Service;
use App\Models\ServiceApplication;

[$root, $casesFile] = [$argv[1], $argv[2]];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$cases = json_decode(file_get_contents($casesFile), true, flags: JSON_THROW_ON_ERROR);
$class = new ReflectionClass(VolumeCloneJob::class);
$out = [];
foreach ($cases as $case) {
    $job = $class->newInstanceWithoutConstructor();
    $class->getProperty('targetVolume')->setValue($job, $case['target']);
    $volume = new LocalPersistentVolume;
    $volume->forceFill(['name' => $case['target']]);
    $resource = null;
    if (($case['owner'] ?? null) === 'application') {
        $resource = (new Application)->forceFill(['uuid' => $case['project']]);
    } elseif (($case['owner'] ?? null) === 'service') {
        $service = (new Service)->forceFill(['uuid' => $case['project']]);
        $resource = (new ServiceApplication)->forceFill(['name' => 'web']);
        $resource->setRelation('service', $service);
    }
    $volume->setRelation('resource', $resource);
    $class->getProperty('persistentVolume')->setValue($job, $volume);
    $configuration = ['driver' => $case['driver'], 'options' => $case['options']];
    $out[$case['id']] = [
        'command' => $class->getMethod('createTargetVolumeCommand')->invoke($job, $configuration),
        'bind' => $class->getMethod('isBindVolume')->invoke($job, $configuration),
    ];
}
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), "\n";
