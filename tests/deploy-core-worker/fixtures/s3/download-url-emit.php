<?php
// Emits the S3 download link of a backup as coollabsio/coolify@91b7e3e (Apache-2.0) makes it (DP-195):
// HasS3Replicas::s3Download()'s `$replica->s3->filesystem()->temporaryUrl($this->filename, now()->addMinutes(
// FileDownloadStorageService::LINK_TTL_MINUTES), ['ResponseContentDisposition' => FileDownloadStorageService::
// contentDisposition(basename($this->filename))])`, and contentDisposition() for a few names. Nothing in here is a port.
// Usage:
//
//   php download-url-emit.php <coolify root with vendor/ and a .env> > download-url-goldens.json
//
// Booted as Coolify's test suite boots it (SQLite in memory, every migration). Time stands still at NOW, and
// aws-clock.php makes the SDK's signer read that clock, so the URLs are the same in every run. Host names resolve
// through SafeWebhookUrl::resolveHostsUsing() to one documentation address (no DNS is asked).
//
// Output: { now, contentDisposition: { <name>: header }, urls: [ { case, endpoint, usePathStyleEndpoint, region, filename, url } ] }

require __DIR__.'/aws-clock.php';

use App\Models\S3Storage;
use App\Models\Team;
use App\Rules\SafeWebhookUrl;
use App\Services\FileDownloadStorageService;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'QUEUE_CONNECTION' => 'sync', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

const NOW = '2026-11-20 10:11:12';
Carbon::setTestNow(Carbon::parse(NOW, 'UTC'));
Artisan::call('migrate:fresh', ['--force' => true]);
SafeWebhookUrl::resolveHostsUsing(fn (string $host): array => ['93.184.216.34']);

$team = new Team;
$team->forceFill(['name' => 'Team', 'personal_team' => false])->save();

$names = ['pg-dump-postgres-1763633472.dmp', 'mysql-dump-my db-1763633472.sql', 'dump-ä€.gz', 'a"b;c.tar.gz'];
$disposition = [];
foreach ($names as $name) {
    $disposition[$name] = FileDownloadStorageService::contentDisposition($name);
}

$filename = '/data/coolify/backups/databases/team-1/pg-db0000000000000000000001/pg-dump-postgres-1763633472.dmp';
$cases = [
    ['case' => 'aws-virtual-hosted', 'endpoint' => 'https://s3.eu-central-1.amazonaws.com', 'usePathStyleEndpoint' => false, 'region' => 'eu-central-1', 'filename' => $filename],
    ['case' => 'minio-path-style', 'endpoint' => 'http://93.184.216.34:9000', 'usePathStyleEndpoint' => true, 'region' => 'us-east-1', 'filename' => $filename],
    ['case' => 'supabase-path', 'endpoint' => 'https://abc.supabase.co/storage/v1/s3', 'usePathStyleEndpoint' => true, 'region' => 'eu-central-1', 'filename' => $filename],
    ['case' => 'space-in-name', 'endpoint' => 'https://s3.eu-central-1.amazonaws.com', 'usePathStyleEndpoint' => true, 'region' => 'eu-central-1', 'filename' => '/data/coolify/backups/databases/team-1/my-db0000000000000000000001/mysql-dump-my db-1763633472.sql'],
];
$urls = [];
foreach ($cases as $i => $c) {
    $storage = new S3Storage;
    $storage->forceFill(['uuid' => sprintf('st%022d', $i + 1), 'name' => 'Backups', 'team_id' => $team->id, 'type' => 's3', 'region' => $c['region'], 'key' => 'AKIAEXAMPLEKEY', 'secret' => 's3cr3tS3cr3tS3cr3t', 'bucket' => 'freeploy-backups', 'endpoint' => $c['endpoint'], 'use_path_style_endpoint' => $c['usePathStyleEndpoint'], 'skip_tls_verification' => false, 'is_usable' => true])->save();
    $url = $storage->filesystem()->temporaryUrl(
        $c['filename'],
        now()->addMinutes(FileDownloadStorageService::LINK_TTL_MINUTES),
        ['ResponseContentDisposition' => FileDownloadStorageService::contentDisposition(basename($c['filename']))],
    );
    $urls[] = $c + ['url' => $url];
}

echo json_encode(['now' => Carbon::now()->toJSON(), 'contentDisposition' => $disposition, 'urls' => $urls], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
