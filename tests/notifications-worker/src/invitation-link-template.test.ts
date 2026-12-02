// DP-200: a team invitation sent by email (InviteLink::viaEmail()). The body is Coolify's
// emails.invitation-link view in its layout, held byte for byte to what Coolify's MailMessage::render()
// writes (fixtures/invitation-link/goldens.json, emit.php runs Coolify; app.name "Coolify" there, so the
// port is rendered with that brand here and with Freeploy's in the product).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderEmailTemplate, TEAM_INVITATION_LINK_TEMPLATE } from "../../../apps/notifications-worker/src/templates/index";
import { renderInvitationLinkMail } from "../../../apps/notifications-worker/src/templates/invitation-link";

type Golden = { input: { team: string; invitation_link: string }; subject: string; html: string };
const goldens = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../fixtures/invitation-link/goldens.json"), "utf8")) as Record<string, Golden>;

describe("team.invitation_link", () => {
  test.each(Object.entries(goldens))("%s: Coolify's subject and HTML, byte for byte", (_name, g) => {
    const r = renderInvitationLinkMail(g.input.team, g.input.invitation_link, "Coolify");
    expect(r.subject).toBe(g.subject);
    expect(r.html).toBe(g.html);
  });

  it("covers the cases that matter", () => {
    expect(Object.keys(goldens).sort()).toEqual(["escaped", "magic-link", "markdown", "plain", "unicode"]);
  });

  it("is a registered template that reads Freeploy for Coolify, with a plain-text part", () => {
    expect(TEAM_INVITATION_LINK_TEMPLATE).toBe("team.invitation_link");
    const g = goldens.plain!;
    const r = renderEmailTemplate("team.invitation_link", { team: g.input.team, invitation_link: g.input.invitation_link }, { brandName: "Freeploy" })!;
    expect(r.subject).toBe("You have been invited to Acme on Freeploy.");
    expect(r.html).toBe(g.html.replace(/&quot;Coolify&quot;/g, "&quot;Freeploy&quot;").replace("\nCoolify\n", "\nFreeploy\n"));
    expect(r.text).toBe(
      'Hello,\nYou have been invited to "Acme" on "Freeploy".\n\nPlease click here (https://app.example.com/invitations/0123456789abcdef0123456789abcdef) to accept the invitation.\n\nIf you have any questions, please contact the team owner.\n\nIf it was not you who requested this invitation, please ignore this email.\n\n---\n\nThank you,\nFreeploy\n\nContact Support (https://coolify.io/docs/contact)',
    );
  });

  it("defaults the brand to Freeploy", () => {
    const r = renderEmailTemplate("team.invitation_link", { team: "Acme", invitation_link: "https://stage.freeploy.io/invitations/x" })!;
    expect(r.subject).toBe("You have been invited to Acme on Freeploy.");
    expect(r.html).toContain('<a href="https://stage.freeploy.io/invitations/x">click here</a>');
  });
});
