# Invitation email goldens (DP-200)

What Coolify's `InviteLink::generateInviteLink(sendEmail: true)` mails: the `MailMessage` with the
`emails.invitation-link` view and its subject, rendered by `MailMessage::render()` (the view in
`<x-emails.layout>`, Markdown by CommonMark). `src/invitation-link-template.test.ts` holds
`apps/notifications-worker/src/templates/invitation-link.ts` to it byte for byte.

| File | What it is |
|---|---|
| `emit.php` | renders every case with Coolify's own code and prints `goldens.json` |
| `goldens.json` | `emit.php`'s output. Never edited by hand. |

Regenerate with a Coolify checkout at 91b7e3e that has `vendor/` and a `.env`:

```sh
php emit.php /path/to/coolify > goldens.json
```

`app.name` is `Coolify` there; the test renders the port with that brand, and the product with
`EMAIL_FROM_NAME` (`Freeploy`).
