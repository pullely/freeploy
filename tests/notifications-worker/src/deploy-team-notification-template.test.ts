// DP-152: a team's deploy notification on the hosted email service. deploy-core-worker renders Coolify's
// email view (escaped values, then Markdown); the template sends it as it comes, with a plain-text part.
import { renderEmailTemplate, DEPLOY_TEAM_NOTIFICATION_TEMPLATE } from "../../../apps/notifications-worker/src/templates/index";

describe("deploy.team_notification", () => {
  it("sends deploy-core-worker's subject and HTML, and the HTML as text", () => {
    const html =
      'Hello,\n<p>Docker Cleanup on web-1 FAILED with the following error:</p>\n<pre>\nboom &amp; &lt;b&gt;\n</pre>\n\n<hr />\n\n\nThank you,<br>\nFreeploy\n\n<p><a href="https://coolify.io/docs/contact">Contact Support</a></p>\n\n';
    expect(DEPLOY_TEAM_NOTIFICATION_TEMPLATE).toBe("deploy.team_notification");
    const r = renderEmailTemplate("deploy.team_notification", { subject: "Freeploy: [ACTION REQUIRED] Docker cleanup job failed on web-1", html }, { brandName: "Freeploy" })!;
    expect(r.subject).toBe("Freeploy: [ACTION REQUIRED] Docker cleanup job failed on web-1");
    expect(r.html).toBe(html);
    expect(r.text).toBe(
      "Hello,\nDocker Cleanup on web-1 FAILED with the following error:\n\nboom & <b>\n\n---\n\nThank you,\nFreeploy\n\nContact Support (https://coolify.io/docs/contact)",
    );
  });
});
