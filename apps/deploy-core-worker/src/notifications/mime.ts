// Derived from coollabsio/coolify@91b7e3e:app/Notifications/Channels/EmailChannel.php (the SMTP branch:
// mail_from_email(new Email, …)->to(...)->subject(...)->html(...)) and the shape of the message Symfony Mime
// writes for it (vendor symfony/mime: Email, Address, QpContentEncoder, Headers) (Apache-2.0 / MIT), modified.
//
// DP-158: the message an SMTP send carries: an HTML-only Email as Symfony writes it — From, To, Subject,
// MIME-Version, Date, Message-ID, then one text/html part in quoted-printable. Not byte-equal to Symfony's
// (its header folding and encoded-word splitting are its own, and Date and Message-ID differ on every
// send); the structure, the encodings and the headers are the same.

const encoder = new TextEncoder();

/** RFC 2047 "Q" encoded-words for a header value with characters outside printable ASCII. */
export function encodeHeaderText(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words: string[] = [];
  let current = "";
  const flush = () => {
    if (current !== "") words.push(`=?utf-8?Q?${current}?=`);
    current = "";
  };
  for (const ch of text) {
    let encoded = "";
    if (ch === " ") encoded = "_";
    else if (/^[A-Za-z0-9!*+\-/]$/.test(ch)) encoded = ch;
    else for (const b of encoder.encode(ch)) encoded += "=" + b.toString(16).toUpperCase().padStart(2, "0");
    // An encoded-word is at most 75 characters ("=?utf-8?Q?" and "?=" are 12 of them).
    if (current.length + encoded.length > 63) flush();
    current += encoded;
  }
  flush();
  return words.join("\r\n ");
}

/** Symfony's Address::toString() in a header: the name quoted (or encoded), then the address. */
export function formatAddress(address: string, name: string): string {
  if (name === "") return address;
  if (/^[\x20-\x7e]*$/.test(name)) return `"${name.replace(/(["\\])/g, "\\$1")}" <${address}>`;
  return `${encodeHeaderText(name)} <${address}>`;
}

/** Quoted-printable (RFC 2045): lines of at most 76 characters, CRLF line breaks. */
export function quotedPrintable(text: string): string {
  const out: string[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const bytes = encoder.encode(line);
    let encodedLine = "";
    let width = 0;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      const last = i === bytes.length - 1;
      let token: string;
      if ((b >= 33 && b <= 60) || (b >= 62 && b <= 126)) token = String.fromCharCode(b);
      else if ((b === 0x20 || b === 0x09) && !last) token = String.fromCharCode(b);
      else token = "=" + b.toString(16).toUpperCase().padStart(2, "0");
      if (width + token.length > 75) {
        encodedLine += "=\r\n";
        width = 0;
      }
      encodedLine += token;
      width += token.length;
    }
    out.push(encodedLine);
  }
  return out.join("\r\n");
}

/** RFC 5322 date: "Wed, 02 Dec 2026 05:18:32 +0000". */
export function rfc2822Date(epochMs: number): string {
  const d = new Date(epochMs);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const p = (n: number) => String(n).padStart(2, "0");
  return `${days[d.getUTCDay()]}, ${p(d.getUTCDate())} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

export interface MimeEmail {
  from: { address: string; name: string };
  to: string[];
  subject: string;
  html: string;
}

/** The whole message, CRLF line breaks, ready for DATA (before dot-stuffing). */
export function buildMimeMessage(email: MimeEmail, now: number, randomHex: string): string {
  const domain = email.from.address.includes("@") ? email.from.address.slice(email.from.address.lastIndexOf("@") + 1) : "localhost";
  const headers = [
    `From: ${formatAddress(email.from.address, email.from.name)}`,
    `To: ${email.to.join(", ")}`,
    `Subject: ${encodeHeaderText(email.subject)}`,
    "MIME-Version: 1.0",
    `Date: ${rfc2822Date(now)}`,
    `Message-ID: <${randomHex}@${domain}>`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
  ];
  return headers.join("\r\n") + "\r\n\r\n" + quotedPrintable(email.html);
}
