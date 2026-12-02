// Derived from coollabsio/coolify@91b7e3e:resources/views/emails/invitation-link.blade.php,
// resources/views/components/emails/{layout,header,footer}.blade.php, app/Livewire/Team/InviteLink.php
// (generateInviteLink(sendEmail: true): the MailMessage's view and subject) and vendor/laravel/framework
// Illuminate\Mail\Markdown::parse() (Apache-2.0 / MIT), modified.
//
// DP-200: the email of a team invitation sent by email (the team page's "Send email"). The body is
// MailMessage::render() of Coolify's view: the view's text as Blade writes it ({{ }} escaped by e()), trimmed
// (the layout's slot), then Markdown::parse() — CommonMark core with unsafe links losing their href —
// between the layout's header and footer, config('app.name') being the brand ("Coolify" reads "Freeploy").
// Held to tests/notifications-worker/fixtures/invitation-link/goldens.json byte for byte. The same
// rendering as deploy-core-worker's notification mail (apps/deploy-core-worker/src/notifications/mail-views.ts).
import { HtmlRenderer, Parser, type Node } from "commonmark";

/** The template key membership-worker enqueues for InviteLink::viaEmail(). */
export const TEAM_INVITATION_LINK_TEMPLATE = "team.invitation_link";

/** Blade's e(): htmlspecialchars(ENT_QUOTES | ENT_SUBSTITUTE, double_encode). */
export function bladeEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}

/** Markdown::parse($text): CommonMark core, raw HTML kept, unsafe links and images without their URL. */
export function markdownParse(text: string): string {
  const parser = new Parser();
  const renderer = new HtmlRenderer({ safe: true }) as HtmlRenderer & {
    html_inline(node: Node): void;
    html_block(node: Node): void;
    lit(s: string): void;
    cr(): void;
  };
  renderer.html_inline = function (node: Node) {
    this.lit(node.literal ?? "");
  };
  renderer.html_block = function (node: Node) {
    this.cr();
    this.lit(node.literal ?? "");
    this.cr();
  };
  return renderer.render(parser.parse(text));
}

/** <x-emails.layout>: the header, the slot as Markdown, the footer. */
export function mailLayout(appName: string, slot: string): string {
  return (
    "Hello,\n" +
    markdownParse(slot.trim()) +
    "\n" +
    markdownParse("---") +
    "\n\nThank you,<br>\n" +
    bladeEscape(appName) +
    "\n\n" +
    markdownParse("[Contact Support](https://coolify.io/docs/contact)") +
    "\n"
  );
}

/** InviteLink's MailMessage: its subject and emails.invitation-link rendered in the layout. */
export function renderInvitationLinkMail(team: string, invitationLink: string, appName: string): { subject: string; html: string } {
  const slot =
    `\nYou have been invited to "${bladeEscape(team)}" on "${bladeEscape(appName)}".\n\n` +
    `Please [click here](${bladeEscape(invitationLink)}) to accept the invitation.\n\n` +
    "If you have any questions, please contact the team owner.<br><br>\n\n" +
    "If it was not you who requested this invitation, please ignore this email.\n";
  return { subject: `You have been invited to ${team} on ${appName}.`, html: mailLayout(appName, slot) };
}
