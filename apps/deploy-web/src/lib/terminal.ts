// Derived from coollabsio/coolify@91b7e3e:resources/js/terminal-connection.js and resources/js/terminal.js
// (reconnect, keepAlive, sendMessage, handleSocketMessage) (Apache-2.0), modified.
//
// DP-193: the terminal's connection rules, pure (the page is pages/Terminal.tsx). Coolify's browser keeps one socket
// to its terminal server and sends a new token over it for each session; here each session is its own socket, opened
// with the token in its URL (the edge has no session for a WebSocket), so a reconnect asks the page for a new token.

/** The terminal server's close codes (terminal-utils.js): 4401 the session was rejected, 4403 the token. */
export const TERMINAL_CLOSE_CODES = Object.freeze({ NORMAL: 1000, AUTH_REJECTED: 4401, TOKEN_REJECTED: 4403 });

/** terminal.js: maxReconnectAttempts, baseReconnectDelay, maxReconnectDelay, the keepAlive interval and pingTimeout. */
export const TERMINAL_RECONNECT = Object.freeze({ maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 30000 });
export const TERMINAL_KEEPALIVE_MS = 30000;
export const TERMINAL_PING_TIMEOUT_MS = 35000;
/** TERMINAL_CONNECT_TIMEOUT_MS and TERMINAL_SESSION_START_TIMEOUT_MS. */
export const TERMINAL_CONNECT_TIMEOUT_MS = 15000;
export const TERMINAL_SESSION_START_TIMEOUT_MS = 20000;

export const TERMINAL_CONNECTION_ERRORS = Object.freeze({
  authRejected: "Terminal access was rejected. Reload the page and try again.",
  connectionFailed: "Could not connect to the terminal server. Reload the page and try again.",
  timeout: "Timed out while connecting to the terminal. Reload the page and try again.",
});

export const isTerminalAuthRejectionCode = (code: number): boolean => code === TERMINAL_CLOSE_CODES.AUTH_REJECTED || code === TERMINAL_CLOSE_CODES.TOKEN_REJECTED;

/** PTY output comes in binary frames; text frames are the server's own messages, so output cannot spoof them. */
export const isTerminalOutputFrame = (data: unknown): data is ArrayBuffer => data instanceof ArrayBuffer;

/** A text message that refuses a session start (Coolify's, and the executor's own connection errors). */
export const isTerminalStartupRejection = (data: unknown): data is string => typeof data === "string" && (data.startsWith("Unauthorized:") || data.startsWith("Invalid SSH command:") || data.startsWith("Could not start the terminal session"));

/** Why the server ended the running session (revoked access, idle, the maximum duration). */
export const isTerminalSessionEndedNotice = (data: unknown): data is string => typeof data === "string" && data.startsWith("Terminal session ended:");

/**
 * resolveTerminalCloseOutcome(): an auth rejection never reconnects; a clean close (1000) is intentional; any other
 * reconnects until the attempt limit, with an error when a session was waiting to start or retries ran out.
 */
export function resolveTerminalCloseOutcome(s: { code: number; sessionPending: boolean; reconnectAttempts: number; maxReconnectAttempts?: number }): { authRejected: boolean; reconnect: boolean; error: string | null } {
  if (isTerminalAuthRejectionCode(s.code)) return { authRejected: true, reconnect: false, error: TERMINAL_CONNECTION_ERRORS.authRejected };
  if (s.code === TERMINAL_CLOSE_CODES.NORMAL) return { authRejected: false, reconnect: false, error: null };
  const reconnect = s.reconnectAttempts < (s.maxReconnectAttempts ?? TERMINAL_RECONNECT.maxAttempts);
  return { authRejected: false, reconnect, error: s.sessionPending || !reconnect ? TERMINAL_CONNECTION_ERRORS.connectionFailed : null };
}

/** scheduleReconnect(): baseReconnectDelay × 2^attempts plus up to a second of jitter, at most maxReconnectDelay. */
export function reconnectDelay(attempts: number, jitter = Math.random()): number {
  return Math.min(TERMINAL_RECONNECT.baseDelayMs * Math.pow(2, attempts) + jitter * 1000, TERMINAL_RECONNECT.maxDelayMs);
}

/** The WebSocket's URL at the edge: wss:// for https://, with the server and the one-time token. */
export function terminalSocketUrl(edge: string, teamId: string, server: string, token: string): string {
  const url = new URL(`${edge}/v1/organizations/${encodeURIComponent(teamId)}/deploy/terminal/ws`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("server", server);
  url.searchParams.set("token", token);
  return url.toString();
}

/** terminalDimension(): what the server accepts (1..1000), so a resize is not sent with a size it would replace. */
export const terminalDimension = (v: number, fallback: number): number => (Number.isInteger(v) && v > 0 && v <= 1000 ? v : fallback);

/** The messages the browser sends (terminal-server.js' messageHandlers). */
export const terminalMessages = {
  input: (data: string) => JSON.stringify({ message: data }),
  resize: (cols: number, rows: number) => JSON.stringify({ resize: { cols: terminalDimension(cols, 80), rows: terminalDimension(rows, 30) } }),
  ping: () => JSON.stringify({ ping: true }),
  pause: () => JSON.stringify({ pause: true }),
  resume: () => JSON.stringify({ resume: true }),
};

/** containerTarget(): "{server uuid}:{container name}" split back. */
export function splitContainerTarget(target: string): { server: string; container: string } | null {
  const at = target.indexOf(":");
  return at > 0 && at < target.length - 1 ? { server: target.slice(0, at), container: target.slice(at + 1) } : null;
}
