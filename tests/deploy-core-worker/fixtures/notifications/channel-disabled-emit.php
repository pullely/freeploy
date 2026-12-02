<?php
// DP-240: the email TracksDeliveryFailures::sendChannelDisabledEmail() (coollabsio/coolify@91b7e3e, Apache-2.0)
// sends a team's admins when a channel is turned off — nothing here is a port. Prints channel-disabled-goldens.json:
//
//   php channel-disabled-emit.php <coolify root with vendor/ and a .env> > channel-disabled-goldens.json
//
// Each case builds the MailMessage exactly as sendChannelDisabledEmail() does — the subject, the view
// emails.notification-channel-disabled with channel, failures (DELIVERY_FAILURE_THRESHOLD), reason and url
// (base_url().'/notifications/'.Str::lower($channel)) — and renders it (MailMessage::render(): the view in its
// layout, Markdown by CommonMark). The reason goes through remove_iip() first, as recordDeliveryFailure() does.
// Fixed: APP_NAME "Coolify" and the instance URL https://coolify.example.com.

use App\Models\DiscordNotificationSettings;
use App\Models\InstanceSettings;
use Illuminate\Notifications\Messages\MailMessage;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Str;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'CACHE_DRIVER' => 'array', 'CACHE_STORE' => 'array', 'QUEUE_CONNECTION' => 'sync', 'SESSION_DRIVER' => 'array'] as $key => $value) {
    putenv("$key=$value");
    $_ENV[$key] = $_SERVER[$key] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
Artisan::call('migrate', ['--force' => true]);
config(['app.url' => 'https://app.example.com', 'app.name' => 'Coolify']);
InstanceSettings::forceCreate(['id' => 0, 'fqdn' => 'https://coolify.example.com']);

$cases = [
    ['id' => 'discord', 'channel' => 'Discord', 'reason' => 'Discord returned HTTP 404 (Not Found).'],
    ['id' => 'email-resend', 'channel' => 'Email', 'reason' => 'Invalid Resend API key. Please verify your API key in the Resend dashboard and update it in settings.'],
    ['id' => 'email-smtp', 'channel' => 'Email', 'reason' => 'SMTP authentication failed. Please verify the SMTP username and password.'],
    ['id' => 'telegram', 'channel' => 'Telegram', 'reason' => 'Telegram returned HTTP 401 (Unauthorized).'],
    ['id' => 'slack', 'channel' => 'Slack', 'reason' => 'Slack returned HTTP 403 (Forbidden).'],
    ['id' => 'pushover', 'channel' => 'Pushover', 'reason' => 'Pushover returned HTTP 400 (Bad Request).'],
    ['id' => 'webhook', 'channel' => 'Webhook', 'reason' => 'Webhook returned HTTP 410 (Gone).'],
    // Markdown and HTML in a reason are escaped by e() before CommonMark.
    ['id' => 'markup', 'channel' => 'Webhook', 'reason' => 'Bad <b>key</b> & "quotes" *stars* [link](https://evil.example) `code`'],
    ['id' => 'non-ascii', 'channel' => 'Slack', 'reason' => 'Échec — ключ недействителен'],
];

$out = [];
foreach ($cases as $case) {
    $channel = $case['channel'];
    $reason = remove_iip($case['reason']);
    $mail = new MailMessage;
    $mail->subject("Coolify: {$channel} notifications were disabled");
    $mail->view('emails.notification-channel-disabled', [
        'channel' => $channel,
        'failures' => DiscordNotificationSettings::DELIVERY_FAILURE_THRESHOLD,
        'reason' => $reason,
        'url' => base_url().'/notifications/'.Str::lower($channel),
    ]);
    $out[$case['id']] = ['channel' => $channel, 'reason' => $case['reason'], 'subject' => $mail->subject, 'view' => $mail->view, 'data' => $mail->viewData, 'html' => (string) $mail->render()];
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
