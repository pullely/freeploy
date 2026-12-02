<?php
// Emits what coollabsio/coolify@91b7e3e (Apache-2.0) does for an S3 storage whose endpoint has a path, which the MinIO
// client cannot use (DP-167): S3Storage::usesCurlTransfer() for a list of endpoints, and prepareCurlUpload() /
// prepareCurlDownload() — the presigned URL of the disk (temporaryUploadUrl / temporaryUrl), the curl config written
// into the helper container through the stdin of one SSH process, and the command that runs the transfer. Nothing in
// here is a port. Usage:
//
//   php curl-transfer-emit.php <coolify root with vendor/ and a .env> > curl-transfer-goldens.json
//
// The application is booted as Coolify's test suite boots it (SQLite in memory, every migration); Process::fake()
// answers every SSH process and records its remote command and stdin. Time stands still at NOW, and aws-clock.php makes
// the SDK's signer read that clock, so the presigned URLs are the same in every run. Host names resolve through
// SafeWebhookUrl::resolveHostsUsing() to one documentation address (no DNS is asked).
//
// Output: { now, usesCurlTransfer: { <endpoint>: bool }, transfers: [ { case, direction, endpoint, usePathStyleEndpoint,
//   skipTlsVerification, nonRoot, key, path, container, command, processes: [ { script, stdin } ] } ] }

require __DIR__.'/aws-clock.php';

use App\Models\InstanceSettings;
use App\Models\PrivateKey;
use App\Models\S3Storage;
use App\Models\Server;
use App\Models\Team;
use App\Rules\SafeWebhookUrl;
use Illuminate\Process\PendingProcess;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Process;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$scratch = sys_get_temp_dir().'/freeploy-curl-transfer-goldens-'.getmypid();
@mkdir($scratch, 0700, true);
config([
    'constants.ssh.mux_enabled' => false,
    'filesystems.disks.ssh-keys.root' => $scratch.'/keys',
    'filesystems.disks.ssh-mux.root' => $scratch.'/mux',
]);

const NOW = '2026-11-20 10:11:12';
Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
Artisan::call('migrate:fresh', ['--force' => true]);
InstanceSettings::unguarded(fn () => InstanceSettings::firstOrCreate(['id' => 0]));
SafeWebhookUrl::resolveHostsUsing(fn (string $host): array => ['93.184.216.34']);

function make(string $class, array $attributes)
{
    $model = new $class;
    $model->forceFill($attributes)->save();

    return $model->fresh();
}

/** The remote command and the stdin of one faked SSH process (generateSshStdinCommand), as the server receives them. */
function remoteSide(PendingProcess $process): ?array
{
    $command = is_array($process->command) ? implode(' ', $process->command) : (string) $process->command;
    if (preg_match("/ -- '[^']*'@'[^']*' (.*)\\z/s", $command, $match) !== 1) {
        throw new RuntimeException("Not an SSH command: {$command}");
    }
    if ($match[1] === 'true') {
        return null;
    }

    return ['script' => str_replace("'\\''", "'", substr($match[1], 1, -1)), 'stdin' => is_string($process->input) ? $process->input : null];
}

$team = make(Team::class, ['name' => 'Team', 'personal_team' => false]);
$key = make(PrivateKey::class, ['uuid' => 'key0000000000000000000001', 'name' => 'key', 'team_id' => $team->id, 'private_key' => file_get_contents(__DIR__.'/../ssh-keys/ed25519.openssh')]);
$servers = [
    'root' => make(Server::class, ['uuid' => 'srv0000000000000000000001', 'name' => 'srv', 'ip' => '10.0.0.5', 'user' => 'root', 'port' => 22, 'team_id' => $team->id, 'private_key_id' => $key->id]),
    'non-root' => make(Server::class, ['uuid' => 'srv0000000000000000000002', 'name' => 'srv2', 'ip' => '10.0.0.6', 'user' => 'deploy', 'port' => 22, 'team_id' => $team->id, 'private_key_id' => $key->id]),
];

$endpoints = [
    'https://abc.supabase.co/storage/v1/s3',
    'https://abc.supabase.co/storage/v1/s3/',
    'https://s3.eu-central-1.amazonaws.com',
    'https://s3.eu-central-1.amazonaws.com/',
    'http://203.0.113.10:9000/minio',
    'https://storage.example.com:8443/a/b%20c',
    '',
];
$uses = [];
foreach ($endpoints as $endpoint) {
    $uses[$endpoint] = (new S3Storage)->forceFill(['type' => 's3', 'endpoint' => $endpoint])->usesCurlTransfer();
}

$cases = [
    ['case' => 'supabase', 'endpoint' => 'https://abc.supabase.co/storage/v1/s3', 'usePathStyleEndpoint' => true, 'skipTlsVerification' => false, 'server' => 'root'],
    ['case' => 'ip-port-virtual-insecure', 'endpoint' => 'http://93.184.216.34:9000/minio/', 'usePathStyleEndpoint' => false, 'skipTlsVerification' => true, 'server' => 'root'],
    ['case' => 'encoded-path-non-root', 'endpoint' => 'https://storage.example.com:8443/a/b%20c', 'usePathStyleEndpoint' => true, 'skipTlsVerification' => false, 'server' => 'non-root'],
];
$transfers = [];
foreach ($cases as $i => $c) {
    $storage = make(S3Storage::class, ['uuid' => sprintf('st%022d', $i + 1), 'name' => 'Backups', 'team_id' => $team->id, 'type' => 's3', 'region' => 'eu-central-1', 'key' => 'AKIAEXAMPLEKEY', 'secret' => 's3cr3tS3cr3tS3cr3t', 'bucket' => 'freeploy-backups', 'endpoint' => $c['endpoint'], 'use_path_style_endpoint' => $c['usePathStyleEndpoint'], 'skip_tls_verification' => $c['skipTlsVerification'], 'is_usable' => true]);
    foreach (['upload', 'download'] as $direction) {
        $processes = [];
        Process::fake(function (PendingProcess $process) use (&$processes) {
            $side = remoteSide($process);
            if ($side !== null) {
                $processes[] = $side;
            }

            return Process::result();
        });
        $objectKey = 'data/coolify/backups/databases/team-1/pg-db0000000000000000000001/pg-dump-postgres-1763633472.dmp';
        $local = '/'.$objectKey;
        $container = $direction === 'upload' ? 'backup-of-ex0000000000000000000001' : 's3-restore-0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11';
        $command = $direction === 'upload'
            ? $storage->prepareCurlUpload($servers[$c['server']], $container, $local, $objectKey)
            : $storage->prepareCurlDownload($servers[$c['server']], $container, $objectKey, '/tmp/restore');
        $transfers[] = [
            'case' => $c['case'],
            'direction' => $direction,
            'endpoint' => $c['endpoint'],
            'usePathStyleEndpoint' => $c['usePathStyleEndpoint'],
            'skipTlsVerification' => $c['skipTlsVerification'],
            'nonRoot' => $c['server'] === 'non-root',
            'key' => $objectKey,
            'path' => $direction === 'upload' ? $local : '/tmp/restore',
            'container' => $container,
            'command' => $command,
            'processes' => $processes,
        ];
    }
}

echo json_encode(['now' => Carbon::now()->toJSON(), 'usesCurlTransfer' => $uses, 'transfers' => $transfers], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
