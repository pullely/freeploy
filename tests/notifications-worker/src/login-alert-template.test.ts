// The operator sign-in alert (identity-worker's login-alert.ts): who signed in,
// how, when and from where, every value escaped.
import { renderEmailTemplate } from "../../../apps/notifications-worker/src/templates/index";

describe("auth.login_alert", () => {
  const data = {
    email: "ada@example.com",
    userId: "usr_abc",
    displayName: "Ada",
    method: "password",
    at: "2026-12-17T12:00:00.000Z",
    ip: "203.0.113.7",
    userAgent: "TestBrowser/1.0",
    environment: "prod",
  };

  it("names the account in the subject and lists the sign-in details", () => {
    const r = renderEmailTemplate("auth.login_alert", data)!;
    expect(r.subject).toBe("Freeploy: new sign-in by ada@example.com");
    expect(r.text).toContain("ada@example.com signed in to Freeploy.");
    expect(r.text).toContain("Sign-in method: password");
    expect(r.text).toContain("Time: Thu, 17 Dec 2026 12:00:00 GMT");
    expect(r.text).toContain("IP address: 203.0.113.7");
    expect(r.text).toContain("Browser: TestBrowser/1.0");
    expect(r.html).toContain("203.0.113.7");
  });

  it("leaves out rows it has no value for", () => {
    const r = renderEmailTemplate("auth.login_alert", { ...data, ip: null, userAgent: null, displayName: null })!;
    expect(r.text).not.toContain("IP address");
    expect(r.text).not.toContain("Browser");
    expect(r.text).not.toContain("Name:");
  });

  it("escapes a hostile user agent or name", () => {
    const r = renderEmailTemplate("auth.login_alert", { ...data, userAgent: "<script>x</script>", displayName: '"><img src=x>' })!;
    expect(r.html).not.toContain("<script>");
    expect(r.html).not.toContain("<img");
  });
});
