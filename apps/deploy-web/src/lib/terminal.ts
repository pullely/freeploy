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

// ── DP-236: the console's themes, the command box and the global page's targets ───────────────────────────────────
// Derived from coollabsio/coolify@91b7e3e:resources/js/terminal.js (baseApplicationTerminalTheme,
// createApplicationTerminalTheme, createSystemTerminalTheme, applicationTerminalThemes, sendConsoleLine,
// pasteConsoleText, recallConsoleCommand) and resources/views/livewire/terminal/index.blade.php ($consoleThemes,
// $terminalOptions, filteredTargetGroups) (Apache-2.0), modified.

/** $consoleThemes: the key, the name and the accent of each; the shell's background is app.css' data-console-theme. */
export const CONSOLE_THEMES = Object.freeze([
  { key: "system", name: "System", accent: "#8C8E9C" },
  { key: "shadows-midnight", name: "Midnight", accent: "#6d7a7c" },
  { key: "shadows-golden-hour", name: "Golden Hour", accent: "#bf8c3c" },
  { key: "shadows-cosmic-purple", name: "Cosmic Purple", accent: "#A76DBE" },
  { key: "shadows-neon-glow", name: "Neon Glow", accent: "#DB425A" },
  { key: "shadows-icy-mist", name: "Icy Mist", accent: "#93b7c4" },
  { key: "shadows-tropical-storm", name: "Tropical Storm", accent: "#1fa771" },
  { key: "shadows-golden-nebula", name: "Golden Nebula", accent: "#d4a20e" },
  { key: "shadows-cosmic-lagoon", name: "Cosmic Lagoon", accent: "#00b5b8" },
  { key: "shadows-neon-nebula", name: "Neon Nebula", accent: "#ff55aa" },
  { key: "shadows-transparent", name: "Blur Black", accent: "#8C8E9C" },
] as const);

export type ConsoleThemeKey = (typeof CONSOLE_THEMES)[number]["key"];

/** The browser's key for the chosen theme (Coolify's). */
export const CONSOLE_THEME_STORAGE_KEY = "coolify-console-theme";

/** A stored theme, when it is one; else System. */
export const consoleThemeOf = (stored: string | null | undefined): ConsoleThemeKey => CONSOLE_THEMES.find((t) => t.key === stored)?.key ?? "system";

const BASE_PALETTE: Record<string, string> = {
  black: "#675f70",
  red: "#ef7272",
  green: "#7bd88f",
  yellow: "#e7bd68",
  blue: "#85aacb",
  magenta: "#c792ea",
  cyan: "#72d5d0",
  white: "#d8d2df",
  brightBlack: "#8a8292",
  brightRed: "#ff9b9b",
  brightGreen: "#a5e7b2",
  brightYellow: "#f2d596",
  brightBlue: "#b0c8df",
  brightMagenta: "#ddb3f4",
  brightCyan: "#a7e8e4",
  brightWhite: "#ffffff",
  foreground: "#eee9f2",
  background: "#00000000",
  overviewRulerBorder: "#00000000",
};

/** System's palette on a light page (createSystemTerminalTheme()). */
const LIGHT_PALETTE: Record<string, string> = {
  black: "#18181b",
  red: "#dc2626",
  green: "#15803d",
  yellow: "#a16207",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0e7490",
  white: "#52525b",
  brightBlack: "#71717a",
  brightRed: "#b91c1c",
  brightGreen: "#166534",
  brightYellow: "#854d0e",
  brightBlue: "#1d4ed8",
  brightMagenta: "#7e22ce",
  brightCyan: "#155e75",
  brightWhite: "#18181b",
  foreground: "#18181b",
};

const THEME_COLORS: Partial<Record<ConsoleThemeKey, Record<string, string>>> = {
  "shadows-midnight": { blue: "#7392ad", cyan: "#7fa3a6", brightBlue: "#9bb4c9", brightCyan: "#a8c4c6" },
  "shadows-golden-hour": { yellow: "#d9a759", red: "#df7756", brightYellow: "#edc987", brightRed: "#efa086" },
  "shadows-cosmic-purple": { blue: "#8f86d9", magenta: "#c58ad8", brightBlue: "#b1a9ed", brightMagenta: "#ddb0e9" },
  "shadows-neon-glow": { red: "#ed5d72", magenta: "#f35fc2", brightRed: "#ff8c9d", brightMagenta: "#ff93d7" },
  "shadows-icy-mist": { blue: "#8fb7d0", cyan: "#9acbd0", brightBlue: "#b9d5e5", brightCyan: "#c0e3e5" },
  "shadows-tropical-storm": { green: "#45c98b", cyan: "#4ec7ad", brightGreen: "#7de0ad", brightCyan: "#80dfcc" },
  "shadows-golden-nebula": { yellow: "#e5bb35", red: "#ee755f", blue: "#718fc1", brightYellow: "#f4d375" },
  "shadows-cosmic-lagoon": { blue: "#668de0", magenta: "#ba6ad0", cyan: "#38c6c8", brightCyan: "#76e0e2" },
  "shadows-neon-nebula": { blue: "#6f91dd", magenta: "#ff72c1", cyan: "#51d5d5", brightMagenta: "#ffa1d4" },
};

/** createApplicationTerminalTheme(accent, colors): the xterm.js theme; the background is the shell's, behind it. */
function applicationTheme(accent: string, colors: Record<string, string> = {}): Record<string, string> {
  return { ...BASE_PALETTE, cursor: accent, cursorAccent: "#101012", selectionBackground: `${accent}66`, ...colors };
}

/** applicationTerminalThemes[key]: System follows the page (dark, or light with darker text). */
export function xtermTheme(key: ConsoleThemeKey, dark: boolean): Record<string, string> {
  if (key === "system") return dark ? applicationTheme("#8C8E9C") : applicationTheme("#52525b", LIGHT_PALETTE);
  const accent = CONSOLE_THEMES.find((t) => t.key === key)?.accent ?? "#8C8E9C";
  return applicationTheme(accent, THEME_COLORS[key] ?? {});
}

/** consoleHistory keeps the last 50 commands of this connection (never browser storage). */
export const CONSOLE_HISTORY_MAX = 50;

/** sendConsoleLine(): a line goes to the process only when it is not blank and has no terminal control bytes. */
export const isConsoleLine = (line: string): boolean => line.trim() !== "" && !/[\x00-\x1f\x7f]/.test(line);

/** The history after a sent line: the same line twice in a row is kept once, and only the last 50. */
export function pushConsoleHistory(history: readonly string[], line: string): string[] {
  const next = history[history.length - 1] === line ? [...history] : [...history, line];
  return next.slice(-CONSOLE_HISTORY_MAX);
}

/** recallConsoleCommand(): ↑ (-1) and ↓ (1) through the history; past the newest, the input is empty again. */
export function recallConsoleCommand(history: readonly string[], index: number, direction: -1 | 1): { index: number; command: string } | null {
  if (history.length === 0) return null;
  const from = index === -1 ? history.length : index;
  const at = Math.max(0, Math.min(history.length, from + direction));
  return { index: at, command: at >= history.length ? "" : history[at]! };
}

/**
 * pasteConsoleText(): a paste without a line break is typed as it is (null); one with them waits as pending lines (the
 * typed text joins the first), so pasted logs are not sent by mistake; a single non-blank line is appended instead.
 */
export function pastedConsoleLines(text: string, typed: string): { pending: string[]; command: string } | null {
  if (!/[\r\n]/.test(text)) return null;
  const lines = text.split(/\r?\n|\r/).filter((l) => l.trim() !== "");
  if (lines.length === 1) return { pending: [], command: typed + lines[0] };
  if (lines.length > 0 && typed.trim() !== "") lines[0] = typed + lines[0];
  return { pending: lines, command: "" };
}

/** A target of the global Terminal page: a server, or a running container on one ("{server}:{container}"). */
export interface TerminalTarget {
  value: string;
  label: string;
  name: string;
  server: string;
  type: "server" | "container";
}

/** $terminalOptions: each server, then its running containers, labelled "{server} · Server" and "{server} · {name}". */
export function terminalTargets(servers: ReadonlyArray<{ uuid: string; name: string }>, containers: ReadonlyArray<{ value: string; name: string; server: string }>): TerminalTarget[] {
  const out: TerminalTarget[] = [];
  for (const s of servers) {
    out.push({ value: s.uuid, label: `${s.name} · Server`, name: s.name, server: s.name, type: "server" });
    for (const c of containers) if (c.server === s.uuid) out.push({ value: c.value, label: `${s.name} · ${c.name}`, name: c.name, server: s.name, type: "container" });
  }
  return out;
}

/** filteredTargetGroups: the servers, then the containers, whose label has the query; empty groups are left out. */
export function terminalTargetGroups(targets: readonly TerminalTarget[], query: string): Array<{ type: "server" | "container"; label: string; targets: TerminalTarget[] }> {
  const q = query.trim().toLowerCase();
  const shown = q ? targets.filter((t) => t.label.toLowerCase().includes(q)) : [...targets];
  const groups: Array<{ type: "server" | "container"; label: string; targets: TerminalTarget[] }> = [
    { type: "server", label: "Servers", targets: shown.filter((t) => t.type === "server") },
    { type: "container", label: "Containers", targets: shown.filter((t) => t.type === "container") },
  ];
  return groups.filter((g) => g.targets.length > 0);
}
