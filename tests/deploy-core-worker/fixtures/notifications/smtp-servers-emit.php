<?php
// DP-239: what Coolify's HasSmtpServers (coollabsio/coolify@91b7e3e, Apache-2.0) does to an email settings
// row — nothing here is a port. Prints smtp-servers-goldens.json:
//
//   php smtp-servers-emit.php <coolify root with vendor/ and a .env> > smtp-servers-goldens.json
//
// Each step runs one of the trait's methods on an EmailNotificationSettings model in memory (the methods change
// the model and do not save it, as the components then save it) and records what it answered, the server name,
// the smtp_* columns and smtp_servers as the cast would store them (decrypted). Ids: Str::createUuidsUsingSequence.
// Also SmtpPresets::options() and PRESETS, which the Add server modal offers.

//
// DP-253: with a second argument `instance` the same steps run on an InstanceSettings model (SettingsEmail, the
// instance's Transactional Email page, uses the same trait) and print smtp-servers-instance-goldens.json.

use App\Models\EmailNotificationSettings;
use App\Models\InstanceSettings;
use App\Support\SmtpPresets;
use Illuminate\Support\Str;
use Ramsey\Uuid\Uuid;

$root = $argv[1];
$modelClass = ($argv[2] ?? '') === 'instance' ? InstanceSettings::class : EmailNotificationSettings::class;
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

Str::createUuidsUsingSequence(array_map(fn (int $i) => Uuid::fromString(sprintf('00000000-0000-4000-8000-%012d', $i)), range(1, 20)));

function state($s): array
{
    $columns = [];
    foreach ($s::SMTP_SERVER_COLUMNS as $column) {
        $columns[$column] = $s->{$column};
    }

    return [
        'smtp_server_name' => $s->smtp_server_name,
        'name' => $s->smtpServerName(),
        'columns' => $columns,
        'smtp_servers' => $s->smtp_servers,
        'saved' => $s->savedSmtpServers(),
    ];
}

function server(string $host, int $port, string $user): array
{
    return [
        'smtp_from_address' => "noreply@{$host}",
        'smtp_from_name' => "From {$host}",
        'smtp_host' => $host,
        'smtp_port' => $port,
        'smtp_encryption' => 'starttls',
        'smtp_username' => $user,
        'smtp_password' => "secret-{$user}",
        'smtp_timeout' => 30,
        'smtp_ehlo_domain' => null,
    ];
}

$out = ['steps' => []];
$s = new $modelClass;
$step = function (string $id, mixed $answer) use (&$out, $s) {
    $out['steps'][] = ['id' => $id, 'answer' => $answer, 'state' => state($s)];
};

$step('empty', null);
// A server without a host has nothing worth keeping.
$s->keepActiveSmtpServer();
$step('keep-without-host', null);
$step('delete-only-server', $s->deleteActiveSmtpServer());

// The server in use, without a name ("Default").
$s->forceFill(server('smtp.one.example', 587, 'one'));
$step('first-server', null);
// Add server "Two", then Save: the server in use joins the list, the new one's fields are filled in.
$s->keepActiveSmtpServer();
$s->smtp_server_name = 'Two';
$s->forceFill(server('smtp.two.example', 2525, 'two'));
$step('add-two', null);
// Add server "Three" without a host change (a template's).
$s->keepActiveSmtpServer();
$s->smtp_server_name = 'Three';
$s->forceFill(server('smtp.resend.com', 465, 'resend'));
$step('add-three', null);
// Switch to the first saved server.
$first = $s->savedSmtpServers()[0]['id'];
$step('switch-to-default', $s->switchToSmtpServer($first));
$step('switch-to-unknown', $s->switchToSmtpServer('00000000-0000-4000-8000-999999999999'));
$step('switch-to-active-id-again', $s->switchToSmtpServer($first));
// Rename the server in use (renameSmtpServer sets only the name).
$s->smtp_server_name = 'Renamed';
$step('rename', null);
// Delete the server in use: the first saved one is used.
$step('delete-1', $s->deleteActiveSmtpServer());
$step('delete-2', $s->deleteActiveSmtpServer());
$step('delete-3', $s->deleteActiveSmtpServer());
// An empty host on the server in use: switching does not keep it.
$s->keepActiveSmtpServer();
$s->smtp_server_name = null;
$s->forceFill(server('smtp.four.example', 25, 'four'));
$s->keepActiveSmtpServer();
$s->smtp_server_name = 'No host';
$s->smtp_host = null;
$step('no-host-in-use', null);
$step('switch-from-no-host', $s->switchToSmtpServer($s->savedSmtpServers()[0]['id']));

$out['preset_options'] = SmtpPresets::options();
$out['presets'] = SmtpPresets::PRESETS;
$out['requires_login'] = array_map(fn ($h) => [$h, SmtpPresets::requiresLogin($h)], ['smtp.gmail.com', ' SMTP.GMAIL.COM ', 'mail.example.com', '', null]);

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES)."\n";
