<?php
// Runs Coolify's own database import commands (coollabsio/coolify@91b7e3e, Apache-2.0) and prints goldens.json —
// nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root with vendor/> > goldens.json
//
// The application is booted as Coolify's test suite boots it, but no row is written: the databases are unsaved models
// (DatabaseImportCommandBuilder reads only their class, image and SQLite files). For every engine and every
// combination of the import's options it prints DatabaseImportCommandBuilder::buildRestoreCommand(); then the
// helper's normalize script, PostgreSQL's restore scan and safety command, StartDatabaseImport::streamFromHelper()
// (a private method, called by reflection: it only builds commands) and CleanupDatabaseImport::commands() and
// stopRestoreCommand().
//
// Output: { "restore": { "<case>": "<script>" | "!<exception message>" }, "normalize", "scan": { "<case>": … },
//           "safety", "streamFromHelper": [..], "cleanup": { "<case>": [..] } }
//
// The temporary database names of a PostgreSQL SQL restore that replaces the database end with bin2hex(random_bytes(16)):
// written as {{suffix}}.

use App\Actions\Database\StartDatabaseImport;
use App\Listeners\CleanupDatabaseImport;
use App\Models\StandaloneClickhouse;
use App\Models\StandaloneMariadb;
use App\Models\StandaloneMongodb;
use App\Models\StandaloneMysql;
use App\Models\StandalonePostgresql;
use App\Models\StandaloneRedis;
use App\Models\StandaloneSqlite;
use App\Support\DatabaseImport\DatabaseImportCommandBuilder;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'APP_ENV' => 'testing', 'CACHE_STORE' => 'array', 'BROADCAST_CONNECTION' => 'null'] as $name => $value) {
    putenv("{$name}={$value}");
    $_ENV[$name] = $_SERVER[$name] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$builder = new DatabaseImportCommandBuilder;
$model = function (string $class, array $attributes) {
    // The raw attributes as the original ones: BaseModel::image() reads getRawOriginal('image').
    $m = new $class;
    $m->setRawAttributes($attributes, true);

    return $m;
};
$suffix = fn (string $s): string => preg_replace('/coolify_restore_(new|old)_[0-9a-f]{32}/', 'coolify_restore_$1_{{suffix}}', $s);

$resources = [
    'postgresql' => $model(StandalonePostgresql::class, ['image' => 'postgres:17-alpine']),
    'postgresql-supabase' => $model(StandalonePostgresql::class, ['image' => 'supabase/postgres:15.8.1.048']),
    'mysql' => $model(StandaloneMysql::class, ['image' => 'mysql:8']),
    'mariadb' => $model(StandaloneMariadb::class, ['image' => 'mariadb:11']),
    'mongodb' => $model(StandaloneMongodb::class, ['image' => 'mongo:7']),
    'sqlite' => $model(StandaloneSqlite::class, ['image' => 'peakimages/sqlite:3.54.1-v0.2.0', 'sqlite_databases' => 'app.db, logs.db,bad name']),
    'clickhouse' => $model(StandaloneClickhouse::class, ['image' => 'clickhouse/clickhouse-server']),
    'redis' => $model(StandaloneRedis::class, ['image' => 'redis:7']),
];

$path = '/tmp/restore_0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11';
$restore = [];
foreach ($resources as $name => $resource) {
    foreach ([false, true] as $dumpAll) {
        foreach ([false, true] as $replace) {
            foreach ([false, true] as $keepOwners) {
                foreach ([false, true] as $users) {
                    foreach ($name === 'sqlite' ? [null, 'logs.db', 'other.db'] : [null] as $file) {
                        $key = $name.($dumpAll ? '.dump-all' : '').($replace ? '.replace' : '').($keepOwners ? '.keep-owners' : '').($users ? '.mysql-users' : '').($file ? ".{$file}" : '');
                        try {
                            $restore[$key] = $suffix($builder->buildRestoreCommand($resource, $path, $dumpAll, $replace, $keepOwners, $file, $users));
                        } catch (Throwable $e) {
                            $restore[$key] = '!'.$e->getMessage();
                        }
                    }
                }
            }
        }
    }
}
$restore['postgresql.placeholder'] = $suffix($builder->buildRestoreCommand($resources['postgresql'], '<temp_backup_file>', false, false, false));
$restore["mysql.quoted path"] = $builder->buildRestoreCommand($resources['mysql'], "/tmp/it's here", false, false, false);

$import = new StartDatabaseImport($builder);
$stream = (new ReflectionMethod($import, 'streamFromHelper'))->invoke($import, 'backup-decompress-0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11', 'db0000000000000000000001', $path);
$cleanup = new CleanupDatabaseImport;
$data = ['container' => 'db0000000000000000000001', 'containerTmpPath' => $path, 'scriptPath' => $path.'.sh', 'serverId' => 1, 'operationUuid' => '0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11'];

echo json_encode([
    'restore' => $restore,
    'normalize' => $builder->buildNormalizeScript('/tmp/restore', '/tmp/restore.prepared'),
    'scan' => ['postgresql' => $builder->buildPostgresRestoreScanScript($resources['postgresql'], $path), 'mysql' => $builder->buildPostgresRestoreScanScript($resources['mysql'], $path)],
    'safety' => $builder->buildPostgresSafetyCommand($resources['postgresql'], 'db0000000000000000000001', $path),
    'streamFromHelper' => $stream,
    'cleanup' => [
        'server' => $cleanup->commands($data),
        'upload' => $cleanup->commands([...$data, 'serverTmpPath' => '/tmp/database-import-0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11', 'containerName' => 'backup-decompress-0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11']),
        's3' => $cleanup->commands([...$data, 'containerName' => 's3-restore-0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11']),
        'stop' => $cleanup->commands([...$data, 'stopRestore' => true]),
        'unsafe paths' => $cleanup->commands([...$data, 'containerTmpPath' => '/var/lib/x', 'scriptPath' => '/tmp/../etc/passwd', 'serverTmpPath' => '/tmp/']),
    ],
], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
