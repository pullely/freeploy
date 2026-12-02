// Derived from coollabsio/coolify@91b7e3e:app/Support/SmtpTransportFactory.php, app/Notifications/Channels/
// EmailChannel.php (the SMTP branch) and vendor symfony/mailer Transport/Smtp/{EsmtpTransport,SmtpTransport}.php
// and Transport/Smtp/Auth/{Login,Plain}Authenticator.php (Apache-2.0 / MIT), modified.
//
// DP-158: SMTP from a Worker over Cloudflare's TCP sockets (connect() of `cloudflare:sockets`), as Symfony's
// EsmtpTransport talks it:
//   - encryption "tls": TLS from the first byte (secureTransport "on"); "none": plain text, no STARTTLS
//     (setAutoTls(false)); "starttls" or unset: plain text, then STARTTLS when the server offers it — port 465
//     with no encryption set is TLS, as EsmtpTransport decides;
//   - the greeting (220), EHLO (HELO when EHLO is refused), STARTTLS (220) and EHLO again;
//   - AUTH when the server offers it and a username is set: LOGIN, then PLAIN (CRAM-MD5 is not offered:
//     Web Crypto has no MD5; XOAUTH2 needs a token Coolify's settings do not hold), RSET between tries;
//   - MAIL FROM, RCPT TO for each recipient (250, 251 or 252), DATA (354), the message dot-stuffed, "."
//     (250), QUIT.
// An unexpected answer raises SmtpError with the server's code and Symfony's message ("Expected response
// code … but got code …"). The password never appears in a message or a log line.
//
// Cloudflare does not allow outbound connections to port 25 from a Worker: a server that only listens on
// 25 cannot be reached (use 587 with STARTTLS or 465 with TLS). The socket is injected (SmtpConnect), so
// tests drive the client against a fake server over node's `net`.

/** The parts of a Cloudflare Socket the client uses. */
export interface SmtpSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  /** Only for a socket opened with secureTransport "starttls": the same connection, now TLS. */
  startTls(): SmtpSocket;
  close(): Promise<void>;
}

export type SmtpConnect = (address: { hostname: string; port: number }, options: { secureTransport: "off" | "on" | "starttls" }) => Promise<SmtpSocket>;

/** connect() of `cloudflare:sockets`, imported when first used (the module exists only in the Workers runtime). */
export const cloudflareConnect: SmtpConnect = async (address, options) => {
  const { connect } = await import("cloudflare:sockets");
  return connect(address, { secureTransport: options.secureTransport, allowHalfOpen: false }) as unknown as SmtpSocket;
};

export class SmtpError extends Error {
  constructor(
    message: string,
    /** The server's reply code (0 when the connection failed). */
    readonly code: number,
  ) {
    super(message);
  }
}

export interface SmtpServerSettings {
  host: string;
  port: number | null;
  /** "starttls", "tls", "none" or null (SmtpTransportFactory::encryptionMode()). */
  encryption: string | null;
  username: string | null;
  password: string | null;
  /** Seconds for each answer (smtp_timeout); 30 when unset. */
  timeout: number | null;
  /** EHLO's domain: smtp_ehlo_domain, else the instance's local domain. */
  localDomain: string;
}

export interface SmtpEnvelope {
  from: string;
  to: string[];
  /** The whole message, CRLF line breaks (mime.ts). */
  data: string;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const b64 = (s: string) => btoa(String.fromCharCode(...encoder.encode(s)));

/** The connection: a line reader over the socket's readable side and a writer. */
class Connection {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buffer = "";

  constructor(
    public socket: SmtpSocket,
    private readonly timeoutMs: number,
  ) {
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  /** STARTTLS: the same connection, TLS from here on. */
  upgrade(): void {
    this.reader.releaseLock();
    this.writer.releaseLock();
    this.socket = this.socket.startTls();
    this.reader = this.socket.readable.getReader();
    this.writer = this.socket.writable.getWriter();
    this.buffer = "";
  }

  async write(text: string): Promise<void> {
    await this.writer.write(encoder.encode(text));
  }

  private async line(): Promise<string> {
    for (;;) {
      const at = this.buffer.indexOf("\r\n");
      if (at !== -1) {
        const line = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + 2);
        return line;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SmtpError(`Connection to the SMTP server timed out after ${this.timeoutMs / 1000} seconds.`, 0)), this.timeoutMs);
      });
      try {
        const { value, done } = await Promise.race([this.reader.read(), timeout]);
        if (done) throw new SmtpError("Connection to the SMTP server was lost.", 0);
        this.buffer += decoder.decode(value, { stream: true });
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /** One reply (every line of a multi-line one): its code and its text. */
  async reply(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.line();
      lines.push(line);
      if (!/^\d{3}-/.test(line)) break;
    }
    const code = Number(lines[lines.length - 1]!.slice(0, 3)) || 0;
    return { code, text: lines.join("\r\n") + "\r\n" };
  }

  /** AbstractTransport::executeCommand(): the command, then a reply whose code is one of `codes`. */
  async command(command: string, codes: number[], shown?: string): Promise<string> {
    await this.write(command);
    return this.expect(codes, shown ?? command);
  }

  async expect(codes: number[], _command = ""): Promise<string> {
    const { code, text } = await this.reply();
    if (!codes.includes(code)) {
      const expected = codes.map((c) => `"${c}"`).join(", ");
      const message = text.trim() === "" ? "Expected response code " + expected + " but got an empty response." : `Expected response code ${expected} but got code "${code}", with message "${text.trim()}".`;
      throw new SmtpError(message, code);
    }
    return text;
  }

  async close(): Promise<void> {
    try {
      this.reader.releaseLock();
      this.writer.releaseLock();
    } catch {
      // already released
    }
    try {
      await this.socket.close();
    } catch {
      // closing a broken connection
    }
  }
}

/** EsmtpTransport::parseCapabilities(): the EHLO lines after the first, keyword => its parameters. */
export function parseCapabilities(ehlo: string): Map<string, string[]> {
  const capabilities = new Map<string, string[]>();
  const lines = ehlo.trim().split("\r\n");
  lines.shift();
  for (const line of lines) {
    const m = /^[0-9]{3}[ -]([A-Z0-9-]+)((?:[ =].*)?)$/i.exec(line);
    if (m) capabilities.set(m[1]!.toUpperCase(), m[2]!.replace(/^[ =]/, "").split(" ").filter((s) => s !== ""));
  }
  return capabilities;
}

/** One message to the server, as Mailer::send() with EsmtpTransport does. */
export async function sendSmtp(connect: SmtpConnect, settings: SmtpServerSettings, envelope: SmtpEnvelope): Promise<void> {
  const mode = settings.encryption === null ? null : settings.encryption.toLowerCase();
  let tls = mode === "tls" ? true : mode === "none" ? false : null;
  // EsmtpTransport: no encryption set means TLS on 465.
  if (tls === null) tls = settings.port === 465;
  const autoTls = mode !== "none";
  const port = settings.port && settings.port > 0 ? settings.port : tls ? 465 : 25;
  const host = settings.host.replace(/^\[|\]$/g, "");
  const timeoutMs = Math.max(1, settings.timeout && settings.timeout > 0 ? settings.timeout : 30) * 1000;

  let socket: SmtpSocket;
  try {
    socket = await connect({ hostname: host, port }, { secureTransport: tls ? "on" : autoTls ? "starttls" : "off" });
  } catch (e) {
    throw new SmtpError(`Connection could not be established with host "${host}:${port}": ${e instanceof Error ? e.message : String(e)}`, 0);
  }
  const c = new Connection(socket, timeoutMs);
  try {
    await c.expect([220]);
    const ehlo = async (): Promise<Map<string, string[]>> => {
      try {
        return parseCapabilities(await c.command(`EHLO ${settings.localDomain}\r\n`, [250]));
      } catch (e) {
        if (!(e instanceof SmtpError) || e.code === 0) throw e;
        await c.command(`HELO ${settings.localDomain}\r\n`, [250]);
        return new Map();
      }
    };
    let capabilities = await ehlo();
    if (autoTls && !tls && capabilities.has("STARTTLS")) {
      await c.command("STARTTLS\r\n", [220]);
      try {
        c.upgrade();
      } catch {
        throw new SmtpError("Unable to connect with STARTTLS.", 0);
      }
      capabilities = parseCapabilities(await c.command(`EHLO ${settings.localDomain}\r\n`, [250]));
    }
    if (capabilities.has("AUTH") && settings.username) await authenticate(c, capabilities.get("AUTH")!, settings.username, settings.password ?? "");

    await c.command(`MAIL FROM:<${envelope.from}>\r\n`, [250]);
    for (const to of envelope.to) await c.command(`RCPT TO:<${to}>\r\n`, [250, 251, 252]);
    await c.command("DATA\r\n", [354]);
    // SmtpTransport: a line that starts with a dot gets a second one.
    const body = envelope.data.replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
    await c.command(body + "\r\n.\r\n", [250], "message");
    try {
      await c.command("QUIT\r\n", [221]);
    } catch {
      // the message is sent; a server that drops the connection on QUIT is fine
    }
  } catch (e) {
    if (e instanceof SmtpError) throw e;
    // A refused connection or a failed TLS handshake surfaces on the first read or write.
    throw new SmtpError(`Connection could not be established with host "${host}:${port}": ${e instanceof Error ? e.message : String(e)}`, 0);
  } finally {
    await c.close();
  }
}

/** EsmtpTransport::handleAuth() with the LOGIN and PLAIN authenticators, in Symfony's order. */
async function authenticate(c: Connection, modes: string[], username: string, password: string): Promise<void> {
  const offered = modes.map((m) => m.toLowerCase());
  const authenticators: Array<[string, () => Promise<void>]> = [
    [
      "LOGIN",
      async () => {
        await c.command("AUTH LOGIN\r\n", [334]);
        await c.command(b64(username) + "\r\n", [334], "username");
        await c.command(b64(password) + "\r\n", [235], "password");
      },
    ],
    ["PLAIN", async () => void (await c.command("AUTH PLAIN " + b64(`\u0000${username}\u0000${password}`) + "\r\n", [235], "AUTH PLAIN"))],
  ];
  const names: string[] = [];
  const errors: string[] = [];
  let code: number | null = null;
  for (const [name, run] of authenticators) {
    if (!offered.includes(name.toLowerCase())) continue;
    names.push(name);
    code = null;
    try {
      await run();
      return;
    } catch (e) {
      if (!(e instanceof SmtpError) || e.code === 0) throw e;
      code = e.code;
      try {
        await c.command("RSET\r\n", [250]);
      } catch {
        // the server's error was final
      }
      errors.push(` Authenticator "${name}" returned "${e.message}".`);
    }
  }
  if (names.length === 0) {
    throw new SmtpError(`Failed to find an authenticator supported by the SMTP server, which currently supports: "${modes.map((m) => m.toLowerCase()).join('", "')}".`, 504);
  }
  throw new SmtpError(`Failed to authenticate on SMTP server with username "${username}" using the following authenticators: "${names.join('", "')}".` + errors.join(""), code ?? 535);
}
