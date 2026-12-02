<?php
// Renders the email InviteLink::generateInviteLink(sendEmail: true) sends, with Coolify's own MailMessage,
// view and layout (coollabsio/coolify@91b7e3e, Apache-2.0), and prints goldens.json. Nothing here is a port.
// Usage (see README.md):
//
//   php emit.php <coolify root with vendor/ and a .env> > goldens.json
//
// app.name is "Coolify" (the port renders it with the brand it is given); the cases are the team names
// and links the view prints: plain, text that Blade escapes, text that is Markdown, text outside ASCII, a
// magic link (auth.link) and a plain invitation link (team.invitation.show).

use Illuminate\Notifications\Messages\MailMessage;

$root = $argv[1];
foreach (['DB_CONNECTION' => 'testing', 'CACHE_DRIVER' => 'array', 'CACHE_STORE' => 'array', 'QUEUE_CONNECTION' => 'sync', 'SESSION_DRIVER' => 'array'] as $key => $value) {
    putenv("$key=$value");
    $_ENV[$key] = $_SERVER[$key] = $value;
}
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
config(['app.name' => 'Coolify']);

$cases = [
    'plain' => ['team' => 'Acme', 'invitation_link' => 'https://app.example.com/invitations/0123456789abcdef0123456789abcdef'],
    'magic-link' => ['team' => 'Root Team', 'invitation_link' => 'https://app.example.com/auth/link?token=eyJpdiI6IkFCQyIsInZhbHVlIjoiWFlaIn0%3D'],
    'escaped' => ['team' => 'Tom & Jerry\'s <b>"Team"</b>', 'invitation_link' => 'https://app.example.com/invitations/a?x=1&y=2'],
    'markdown' => ['team' => '*Stars* _and_ [links](https://evil.example) `code`', 'invitation_link' => 'https://app.example.com/invitations/b'],
    'unicode' => ['team' => 'Équipe ünïcode 日本', 'invitation_link' => 'https://app.example.com/invitations/c'],
];

$out = [];
foreach ($cases as $name => $data) {
    $mail = new MailMessage;
    $mail->view('emails.invitation-link', $data);
    $mail->subject('You have been invited to '.$data['team'].' on '.config('app.name').'.');
    $out[$name] = ['input' => $data, 'subject' => $mail->subject, 'html' => (string) $mail->render()];
}
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."\n";
