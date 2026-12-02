// Email notifications (DP-152, DP-158): the email channel of notify() with each provider — the hosted email
// service (a fake notifications-worker sender), Resend (a fake fetch) and SMTP (the client in
// notifications/smtp.ts against a fake SMTP server over node's `net`) — failure counting as
// TracksDeliveryFailures counts it, the event toggles, the rendered body; and "Send test" for SMTP and the
// hosted service. The bodies themselves are held to Coolify's PHP in notification-payloads.test.ts.
import { createServer, connect as netConnect, type Server, type Socket } from "node:net";
import { once } from "node:events";
import type { Env } from "@deploy-core-worker/env";
import { notify, enabledChannels, type DeliveryRecorder, type OrgChannelSettings, type SettingsRow } from "@deploy-core-worker/notifications/delivery";
import { sendEmail, SMTP_AUTH_FAILED, SMTP_HOST_NOT_ALLOWED, HOSTED_EMAIL_MESSAGES, notificationsWorkerSender, validRecipients, type EmailTransport, type HostedEmail } from "@deploy-core-worker/notifications/email";
import { sendSmtp, SmtpError, parseCapabilities, type SmtpConnect, type SmtpSocket } from "@deploy-core-worker/notifications/smtp";
import { buildMimeMessage, encodeHeaderText, quotedPrintable } from "@deploy-core-worker/notifications/mime";
import { buildNotification } from "@deploy-core-worker/notifications/payloads";
import { freeployContext } from "@deploy-core-worker/handlers/notifications";
import { sendTestEmail, TestEmailLimiter } from "@deploy-core-worker/notifications/test-send";
import { SettingsError } from "@deploy-core-worker/notifications/settings";

const env = { ENVIRONMENT: "test" } as Env;
const ctx = freeployContext(env, () => 1767225600);
const ORG = "00000000-0000-0000-0000-00000000000a";

// ── A fake SMTP server ─────────────────────────────────────────────────────

interface FakeSmtpOptions {
  starttls?: boolean;
  auth?: string[];
  user?: string;
  pass?: string;
  rejectEhlo?: boolean;
  rcptCode?: number;
}

class FakeSmtp {
  server: Server;
  port = 0;
  /** What the client sent, one entry per command (the message as "<message>"). */
  transcript: string[] = [];
  messages: string[] = [];
  constructor(private readonly o: FakeSmtpOptions = {}) {
    this.server = createServer((socket) => this.session(socket));
  }
  async start(): Promise<this> {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }
  async stop(): Promise<void> {
    await new Promise((resolve) => this.server.close(resolve));
  }
  private session(socket: Socket) {
    let buffer = "";
    let tls = false;
    let inData = false;
    let data = "";
    let auth: null | "login-user" | "login-pass" = null;
    let user = "";
    const say = (s: string) => socket.write(s + "\r\n");
    say("220 fake.example.com ESMTP");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          data += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          this.messages.push(data);
          this.transcript.push("<message>");
          say("250 2.0.0 queued as 1");
          continue;
        }
        const at = buffer.indexOf("\r\n");
        if (at === -1) return;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (auth === "login-user") {
          this.transcript.push("<username>");
          user = Buffer.from(line, "base64").toString();
          auth = "login-pass";
          say("334 UGFzc3dvcmQ6");
          continue;
        }
        if (auth === "login-pass") {
          this.transcript.push("<password>");
          auth = null;
          say(user === this.o.user && Buffer.from(line, "base64").toString() === this.o.pass ? "235 2.7.0 Authentication successful" : "535 5.7.8 Authentication credentials invalid");
          continue;
        }
        const verb = line.split(" ")[0]!.toUpperCase();
        this.transcript.push(verb === "AUTH" && line.toUpperCase().startsWith("AUTH PLAIN ") ? "AUTH PLAIN <credentials>" : line);
        if (verb === "EHLO") {
          if (this.o.rejectEhlo) {
            say("502 5.5.2 EHLO not supported");
            continue;
          }
          const caps = ["250-fake.example.com", ...(this.o.starttls && !tls ? ["250-STARTTLS"] : []), ...(this.o.auth ? [`250-AUTH ${this.o.auth.join(" ")}`] : []), "250 SIZE 10240000"];
          socket.write(caps.join("\r\n") + "\r\n");
        } else if (verb === "HELO") say("250 fake.example.com");
        else if (verb === "STARTTLS") {
          tls = true;
          say("220 2.0.0 Ready to start TLS");
        } else if (verb === "AUTH") {
          const [, mech, initial] = line.split(" ");
          if (mech!.toUpperCase() === "LOGIN") {
            auth = "login-user";
            say("334 VXNlcm5hbWU6");
          } else if (mech!.toUpperCase() === "PLAIN") {
            const [, u, p] = Buffer.from(initial ?? "", "base64").toString().split("\u0000");
            say(u === this.o.user && p === this.o.pass ? "235 2.7.0 Authentication successful" : "535 5.7.8 Authentication credentials invalid");
          } else say("504 5.5.4 Unrecognized authentication type");
        } else if (verb === "RSET" || verb === "MAIL") say("250 2.1.0 Ok");
        else if (verb === "RCPT") say(this.o.rcptCode ? `${this.o.rcptCode} 5.1.1 No such user` : "250 2.1.5 Ok");
        else if (verb === "DATA") {
          inData = true;
          data = "";
          say("354 End data with <CR><LF>.<CR><LF>");
        } else if (verb === "QUIT") {
          say("221 2.0.0 Bye");
          socket.end();
        } else say("500 5.5.2 Unknown command");
      }
    });
  }
}

/** Cloudflare's connect() over node's net: startTls() continues on the same connection (the fake has no TLS). */
function nodeConnect(server: FakeSmtp, calls: Array<{ hostname: string; port: number; secureTransport: string }>, events: string[]): SmtpConnect {
  return async (address, options) => {
    calls.push({ ...address, secureTransport: options.secureTransport });
    const sock = netConnect(server.port, "127.0.0.1");
    await once(sock, "connect");
    let target: ReadableStreamDefaultController<Uint8Array> | null = null;
    sock.on("data", (d: Buffer) => target?.enqueue(new Uint8Array(d)));
    sock.on("end", () => {
      try {
        target?.close();
      } catch {
        // closed
      }
    });
    const make = (): SmtpSocket => ({
      readable: new ReadableStream<Uint8Array>({
        start(c) {
          target = c;
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write: (chunk) => new Promise<void>((resolve, reject) => sock.write(chunk, (e) => (e ? reject(e) : resolve()))),
      }),
      startTls: () => {
        events.push("startTls");
        return make();
      },
      close: async () => {
        sock.destroy();
      },
    });
    return make();
  };
}

const SETTINGS = { host: "mail.example.com", port: 587, encryption: "starttls", username: "mailer", password: "s3cret-pass", timeout: 5, localDomain: "app.freeploy.io" };

describe("the SMTP client (Symfony's EsmtpTransport over Cloudflare's TCP sockets)", () => {
  let servers: FakeSmtp[] = [];
  const fake = async (o: FakeSmtpOptions) => {
    const s = await new FakeSmtp(o).start();
    servers.push(s);
    return s;
  };
  afterEach(async () => {
    await Promise.all(servers.map((s) => s.stop()));
    servers = [];
  });

  test("587: STARTTLS, EHLO again, AUTH LOGIN, the envelope and the dot-stuffed message", async () => {
    const server = await fake({ starttls: true, auth: ["LOGIN", "PLAIN"], user: "mailer", pass: "s3cret-pass" });
    const calls: Array<{ hostname: string; port: number; secureTransport: string }> = [];
    const events: string[] = [];
    await sendSmtp(nodeConnect(server, calls, events), SETTINGS, { from: "alerts@example.com", to: ["a@example.com", "b@example.com"], data: "Subject: x\r\n\r\nline\r\n.dot first\r\n" });
    expect(calls).toEqual([{ hostname: "mail.example.com", port: 587, secureTransport: "starttls" }]);
    expect(events).toEqual(["startTls"]);
    expect(server.transcript).toEqual([
      "EHLO app.freeploy.io",
      "STARTTLS",
      "EHLO app.freeploy.io",
      "AUTH LOGIN",
      "<username>",
      "<password>",
      "MAIL FROM:<alerts@example.com>",
      "RCPT TO:<a@example.com>",
      "RCPT TO:<b@example.com>",
      "DATA",
      "<message>",
      "QUIT",
    ]);
    expect(server.messages).toEqual(["Subject: x\r\n\r\nline\r\n..dot first\r\n"]);
  });

  test("465 (or encryption tls): TLS from the first byte, no STARTTLS; PLAIN when the server offers only PLAIN", async () => {
    const server = await fake({ starttls: true, auth: ["PLAIN"], user: "mailer", pass: "s3cret-pass" });
    const calls: Array<{ hostname: string; port: number; secureTransport: string }> = [];
    const events: string[] = [];
    await sendSmtp(nodeConnect(server, calls, events), { ...SETTINGS, port: 465, encryption: null }, { from: "a@example.com", to: ["b@example.com"], data: "x" });
    expect(calls[0]!.secureTransport).toBe("on");
    expect(events).toEqual([]);
    expect(server.transcript.slice(0, 2)).toEqual(["EHLO app.freeploy.io", "AUTH PLAIN <credentials>"]);
  });

  test("encryption none: plain text, no STARTTLS even when offered; no AUTH without a username", async () => {
    const server = await fake({ starttls: true, auth: ["LOGIN"] });
    const calls: Array<{ hostname: string; port: number; secureTransport: string }> = [];
    const events: string[] = [];
    await sendSmtp(nodeConnect(server, calls, events), { ...SETTINGS, port: 2525, encryption: "none", username: null, password: null }, { from: "a@example.com", to: ["b@example.com"], data: "x" });
    expect(calls[0]!.secureTransport).toBe("off");
    expect(events).toEqual([]);
    expect(server.transcript[1]).toBe("MAIL FROM:<a@example.com>");
  });

  test("EHLO refused: HELO", async () => {
    const server = await fake({ rejectEhlo: true });
    await sendSmtp(nodeConnect(server, [], []), { ...SETTINGS, username: null }, { from: "a@example.com", to: ["b@example.com"], data: "x" });
    expect(server.transcript.slice(0, 2)).toEqual(["EHLO app.freeploy.io", "HELO app.freeploy.io"]);
  });

  test("a wrong password: every offered authenticator tried, RSET between, code 535; the password is in no message", async () => {
    const server = await fake({ auth: ["LOGIN", "PLAIN"], user: "mailer", pass: "right" });
    const error = await sendSmtp(nodeConnect(server, [], []), SETTINGS, { from: "a@example.com", to: ["b@example.com"], data: "x" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SmtpError);
    expect((error as SmtpError).code).toBe(535);
    expect((error as SmtpError).message).toContain('Failed to authenticate on SMTP server with username "mailer" using the following authenticators: "LOGIN", "PLAIN".');
    expect((error as SmtpError).message).not.toContain("s3cret-pass");
    expect(server.transcript).toContain("RSET");
    expect(server.transcript).not.toContain("MAIL FROM:<a@example.com>");
  });

  test("a refused recipient: Symfony's message with the server's code", async () => {
    const server = await fake({ rcptCode: 550 });
    const error = (await sendSmtp(nodeConnect(server, [], []), { ...SETTINGS, username: null }, { from: "a@example.com", to: ["b@example.com"], data: "x" }).catch((e: unknown) => e)) as SmtpError;
    expect(error.code).toBe(550);
    expect(error.message).toBe('Expected response code "250", "251", "252" but got code "550", with message "550 5.1.1 No such user".');
  });

  test("EHLO capabilities", () => {
    const caps = parseCapabilities("250-mx.example.com\r\n250-STARTTLS\r\n250-AUTH LOGIN PLAIN CRAM-MD5\r\n250-AUTH=LOGIN\r\n250 8BITMIME\r\n");
    expect(caps.get("STARTTLS")).toEqual([]);
    expect(caps.get("AUTH")).toEqual(["LOGIN"]);
    expect(caps.has("8BITMIME")).toBe(true);
  });
});

describe("the MIME message (an HTML-only Symfony Email)", () => {
  const decodeQp = (s: string) =>
    new TextDecoder().decode(
      Uint8Array.from(
        s
          .replace(/=\r\n/g, "")
          .replace(/=([0-9A-F]{2})|([\s\S])/g, (_m, hex: string | undefined, ch: string | undefined) => (hex ? String.fromCharCode(parseInt(hex, 16)) : ch!))
          .split("")
          .map((c) => c.charCodeAt(0) & 0xff),
      ),
    );

  test("headers in Symfony's order, quoted-printable that decodes back to the HTML, lines of at most 76", () => {
    const html = "Hello,\n<p>Ünïcode — " + "x".repeat(120) + "</p>\n<a href=\"https://x.example.com/?a=b\">l</a> \n";
    const message = buildMimeMessage({ from: { address: "alerts@example.com", name: 'Fixture, "Ops"' }, to: ["a@example.com", "b@example.com"], subject: "Freeploy: café 🚀", html }, 1767225600000, "f".repeat(32));
    const [head, body] = message.split("\r\n\r\n") as [string, string];
    expect(head.split("\r\n")).toEqual([
      'From: "Fixture, \\"Ops\\"" <alerts@example.com>',
      "To: a@example.com, b@example.com",
      "Subject: =?utf-8?Q?Freeploy=3A_caf=C3=A9_=F0=9F=9A=80?=",
      "MIME-Version: 1.0",
      "Date: Thu, 01 Jan 2026 00:00:00 +0000",
      `Message-ID: <${"f".repeat(32)}@example.com>`,
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
    ]);
    expect(body.split("\r\n").every((l) => l.length <= 76)).toBe(true);
    expect(decodeQp(body)).toBe(html.replace(/\n/g, "\r\n"));
    expect(quotedPrintable("a b \t")).toBe("a b =09");
    expect(encodeHeaderText("plain")).toBe("plain");
  });
});

// ── The email channel of notify() ─────────────────────────────────────────

class Rows implements DeliveryRecorder {
  rows: OrgChannelSettings;
  constructor(email: SettingsRow) {
    const off = (c: string) => ({ [`${c}_enabled`]: false, failure_count: 0 });
    this.rows = {
      email: { failure_count: 0, smtp_enabled: false, resend_enabled: false, use_instance_email_settings: false, deployment_commit_details_email_notifications: false, docker_cleanup_failure_email_notifications: true, deployment_success_email_notifications: true, ...email },
      discord: off("discord"),
      telegram: off("telegram"),
      slack: off("slack"),
      pushover: off("pushover"),
      webhook: off("webhook"),
    };
  }
  recordFailure = async () => {
    this.rows.email.failure_count = Number(this.rows.email.failure_count) + 1;
    return { failureCount: Number(this.rows.email.failure_count), enabled: Boolean(this.rows.email.smtp_enabled || this.rows.email.resend_enabled) };
  };
  disable = async () => {
    Object.assign(this.rows.email, { smtp_enabled: false, resend_enabled: false, failure_count: 0 });
  };
  recordSuccess = async () => {
    this.rows.email.failure_count = 0;
  };
}

function transport(over: Partial<EmailTransport> = {}): EmailTransport & { fetched: Array<{ url: string; body: string }>; hostedSent: HostedEmail[] } {
  const fetched: Array<{ url: string; body: string }> = [];
  const hostedSent: HostedEmail[] = [];
  return {
    fetch: async (url, init) => {
      fetched.push({ url, body: init.body });
      return new Response(JSON.stringify({ id: "re_1" }), { status: 200 });
    },
    smtpConnect: async () => {
      throw new Error("not used");
    },
    resolve: async () => ["93.184.216.34"],
    hosted: async (email) => {
      hostedSent.push(email);
      return { ok: true };
    },
    localDomain: "app.freeploy.io",
    now: () => 1767225600000,
    randomHex: () => "a".repeat(32),
    fetched,
    hostedSent,
    ...over,
  };
}

const cleanupFailed = () => buildNotification(ctx, { class: "DockerCleanupFailed", input: { server: { uuid: "srv1", name: "web-1" }, message: "boom" } });

async function run(rows: Rows, t: EmailTransport, n = cleanupFailed(), recipients = ["owner@example.com", "not-an-address", "dev@example.com"]) {
  return notify(
    {
      ctx,
      fetch: t.fetch,
      sleep: async () => undefined,
      recorder: rows,
      loadSettings: async () => rows.rows,
      email: { orgId: ORG, transport: t, recipients: async () => recipients, deliveryId: "d1" },
    },
    n,
  );
}

describe("notify(): the email channel", () => {
  test("Resend: the rendered view to the members' valid addresses, one message; failure_count back to 0", async () => {
    const rows = new Rows({ resend_enabled: true, resend_api_key: "re_KEY", resend_from_address: "alerts@example.com", resend_from_name: "Ops", failure_count: 2 });
    const t = transport();
    const out = await run(rows, t);
    expect(out).toEqual([{ channel: "email", status: "delivered", httpStatus: 250 }]);
    expect(t.fetched).toHaveLength(1);
    const body = JSON.parse(t.fetched[0]!.body) as { from: string; to: string[]; subject: string; html: string };
    expect(body).toMatchObject({ from: '"Ops" <alerts@example.com>', to: ["owner@example.com", "dev@example.com"], subject: "Freeploy: [ACTION REQUIRED] Docker cleanup job failed on web-1" });
    expect(body.html).toContain("<p>Docker Cleanup on web-1 FAILED with the following error:</p>\n<pre>\nboom\n</pre>");
    expect(body.html).toContain("Thank you,<br>\nFreeploy");
    expect(rows.rows.email.failure_count).toBe(0);
  });

  test("Resend 401 counts; after 3 in a row email is turned off; 422 is only logged; 5xx is retried", async () => {
    const rows = new Rows({ resend_enabled: true, resend_api_key: "re_BAD", resend_from_address: "alerts@example.com" });
    const answer = (status: number, body: unknown) => transport({ fetch: async () => new Response(JSON.stringify(body), { status }) });
    for (let i = 1; i <= 3; i++) {
      const [o] = await run(rows, answer(401, { statusCode: 401, name: "validation_error", message: "API key is invalid" }));
      expect(o).toMatchObject({ status: "rejected", counted: true, turnedOff: i === 3, reason: "Invalid Resend API key. Please verify your API key in the Resend dashboard and update it in settings." });
    }
    expect(rows.rows.email.resend_enabled).toBe(false);
    const again = new Rows({ resend_enabled: true, resend_api_key: "k", resend_from_address: "alerts@example.com" });
    expect((await run(again, answer(422, { statusCode: 422, name: "validation_error", message: "bad to" })))[0]).toMatchObject({ status: "rejected", counted: false });
    let calls = 0;
    const flaky = transport({
      fetch: async () => (++calls < 3 ? new Response(JSON.stringify({ statusCode: 500, name: "application_error", message: "down" }), { status: 500 }) : new Response(JSON.stringify({ id: "x" }))),
    });
    expect((await run(again, flaky))[0]).toMatchObject({ status: "delivered" });
    expect(calls).toBe(3);
    expect(again.rows.email.failure_count).toBe(0);
  });

  test("the hosted email service: one message per member, idempotency keys stable for the delivery, never counted", async () => {
    const rows = new Rows({ use_instance_email_settings: true });
    const t = transport();
    expect((await run(rows, t))[0]).toMatchObject({ status: "delivered" });
    expect(t.hostedSent.map((e) => [e.to, e.idempotencyKey, e.orgId])).toEqual([
      ["owner@example.com", "deploy.team_notification:d1:0", ORG],
      ["dev@example.com", "deploy.team_notification:d1:1", ORG],
    ]);
    expect(t.hostedSent[0]!.html).toContain("Docker Cleanup on web-1 FAILED");
    const down = transport({ hosted: async () => ({ ok: false, reason: HOSTED_EMAIL_MESSAGES.notSent, retry: false }) });
    expect((await run(rows, down))[0]).toEqual({ channel: "email", status: "failed", reason: HOSTED_EMAIL_MESSAGES.notSent });
    expect(rows.rows.email.failure_count).toBe(0);
  });

  test("SMTP: through the fake server; a host that is not allowed and a refused login count", async () => {
    const server = await new FakeSmtp({ starttls: true, auth: ["LOGIN"], user: "mailer", pass: "pw" }).start();
    try {
      const smtp = { smtp_enabled: true, smtp_host: "mail.example.com", smtp_port: 587, smtp_encryption: "starttls", smtp_username: "mailer", smtp_password: "pw", smtp_from_address: "ops@example.com", smtp_from_name: "Ops" };
      const rows = new Rows(smtp);
      const t = transport({ smtpConnect: nodeConnect(server, [], []) });
      expect((await run(rows, t))[0]).toMatchObject({ status: "delivered" });
      expect(server.transcript).toContain("RCPT TO:<dev@example.com>");
      expect(server.messages[0]).toContain("Subject: Freeploy: [ACTION REQUIRED] Docker cleanup job failed on web-1");
      expect(server.messages[0]).toContain('From: "Ops" <ops@example.com>');

      const wrong = new Rows({ ...smtp, smtp_password: "nope" });
      expect((await run(wrong, transport({ smtpConnect: nodeConnect(server, [], []) })))[0]).toMatchObject({ status: "rejected", reason: SMTP_AUTH_FAILED, counted: true });
      expect(wrong.rows.email.failure_count).toBe(1);

      const local = new Rows({ ...smtp, smtp_host: "10.0.0.5" });
      expect((await run(local, t))[0]).toMatchObject({ status: "rejected", reason: SMTP_HOST_NOT_ALLOWED, counted: true });
      const unresolved = new Rows(smtp);
      expect((await run(unresolved, transport({ resolve: async () => [] })))[0]).toMatchObject({ status: "failed", reason: "The SMTP host could not be resolved." });
      expect(unresolved.rows.email.failure_count).toBe(0);
    } finally {
      await server.stop();
    }
  });

  test("the event toggle decides; no members fails without a send; the commit details follow the setting", async () => {
    const rows = new Rows({ resend_enabled: true, resend_api_key: "k", resend_from_address: "a@example.com", docker_cleanup_failure_email_notifications: false });
    expect(enabledChannels(rows.rows, "docker_cleanup_failure")).toEqual([]);
    rows.rows.email.docker_cleanup_failure_email_notifications = true;
    const t = transport();
    expect((await run(rows, t, cleanupFailed(), []))[0]).toEqual({ channel: "email", status: "failed", reason: "No email recipients found" });
    expect(t.fetched).toEqual([]);
    const deployed = buildNotification(ctx, {
      class: "DeploymentSuccess",
      input: {
        application: { uuid: "app1", name: "shop", fqdn: "https://shop.example.com", git_branch: "main", git_repository: "https://github.com/acme/shop.git", environment: { uuid: "env1", name: "production", project: { uuid: "prj1", name: "Shop" } } },
        deployment_uuid: "dpl1",
        preview: null,
        deployment: { commit: "0123456789abcdef0123456789abcdef01234567", commit_message: "Fix it" },
      },
    });
    await run(rows, t, deployed);
    expect(JSON.parse(t.fetched[0]!.body).html).not.toContain("Commit:");
    rows.rows.email.deployment_commit_details_email_notifications = true;
    await run(rows, t, deployed);
    expect(JSON.parse(t.fetched[1]!.body).html).toContain('<p><strong>Commit:</strong> <a href="https://github.com/acme/shop/commit/0123456789abcdef0123456789abcdef01234567">0123456</a> on main</p>');
  });

  test("FILTER_VALIDATE_EMAIL of the members' addresses", () => {
    expect(validRecipients(["a@example.com", "x", "a@b", "first.last+tag@sub.example.co.uk", "a..b@example.com"])).toEqual(["a@example.com", "first.last+tag@sub.example.co.uk"]);
  });
});

describe("Send test: SMTP and the hosted email service", () => {
  test("SMTP: the Test email to the address; the server's error is the page's message, nothing counted", async () => {
    const server = await new FakeSmtp({ auth: ["LOGIN"], user: "mailer", pass: "pw" }).start();
    try {
      const row = { smtp_enabled: true, smtp_host: "mail.example.com", smtp_port: 2525, smtp_encryption: "none", smtp_username: "mailer", smtp_password: "pw", smtp_from_address: "ops@example.com", smtp_from_name: null, failure_count: 0 };
      const t = transport({ smtpConnect: nodeConnect(server, [], []) });
      expect(await sendTestEmail(ctx, t, ORG, row, "me@example.com", new TestEmailLimiter(() => 0))).toEqual({ message: "Test Email sent." });
      expect(server.messages[0]).toContain("Subject: Freeploy: Test Email");
      expect(server.messages[0]).toContain('From: "Freeploy" <ops@example.com>');
      const error = await sendTestEmail(ctx, t, ORG, { ...row, smtp_password: "no" }, "me@example.com", new TestEmailLimiter(() => 0)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SettingsError);
      expect((error as SettingsError).message).toContain('Failed to authenticate on SMTP server with username "mailer"');
    } finally {
      await server.stop();
    }
  });

  test("the hosted email service through notifications-worker: the enqueue request, and its answers", async () => {
    const requests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let status = "sent";
    const worker = {
      fetch: async (url: string, init: RequestInit) => {
        requests.push({ headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        expect(url).toBe("https://notifications.internal/v1/notifications");
        return new Response(JSON.stringify({ data: { notification: { id: "ntf_1", status } } }), { status: 201 });
      },
    } as unknown as Fetcher;
    const hosted = notificationsWorkerSender({ NOTIFICATIONS_WORKER: worker }, "req_1");
    const t = transport({ hosted });
    expect(await sendTestEmail(ctx, t, ORG, { use_instance_email_settings: true }, "Me@Example.com", new TestEmailLimiter(() => 0))).toEqual({ message: "Test Email sent." });
    expect(requests[0]!.headers).toMatchObject({ "x-internal-actor": "deploy-core-worker", "x-request-id": "req_1" });
    expect(requests[0]!.body).toMatchObject({ orgId: ORG, category: "product", templateKey: "deploy.team_notification", recipient: { channel: "email", address: "me@example.com" } });
    expect((requests[0]!.body.templateData as { subject: string }).subject).toBe("Freeploy: Test Email");
    status = "failed";
    await expect(sendTestEmail(ctx, t, ORG, { use_instance_email_settings: true }, "me@example.com", new TestEmailLimiter(() => 0))).rejects.toThrow(HOSTED_EMAIL_MESSAGES.notSent);
    const unbound = transport({ hosted: notificationsWorkerSender({}, "req_2") });
    await expect(sendTestEmail(ctx, unbound, ORG, { use_instance_email_settings: true }, "me@example.com", new TestEmailLimiter(() => 0))).rejects.toThrow(HOSTED_EMAIL_MESSAGES.notConfigured);
  });

  test("sendEmail never answers the API key or the password", async () => {
    const r = await sendEmail(ctx, transport({ fetch: async () => new Response("{}", { status: 500 }) }), ORG, { resend_enabled: true, resend_api_key: "re_SECRET", resend_from_address: "a@example.com" }, { to: ["b@example.com"], subject: "s", html: "h", idempotencyKey: "k" }, false);
    expect(JSON.stringify(r)).not.toContain("re_SECRET");
  });
});
