// Derived from coollabsio/coolify@91b7e3e:app/Services/TerminalSessionService.php (issue, redeem, containerCommand,
// shellCommand), app/Livewire/Project/Shared/Terminal.php (checkShellAvailability, containerKeepsStdinOpen, resolveMode,
// NOT_ALLOWED_MESSAGE, the failure texts), config/constants.php (terminal) and bootstrap/helpers/shared.php
// (escapeshellarg) (Apache-2.0), modified.
//
// DP-192: the terminal's commands and texts, pure. The remote command is what redeem() hands Coolify's terminal server
// inside the SSH heredoc; here deploy-core-worker hands it to apps/ssh-executor's /terminal, which runs it with a PTY.
import { CONTAINER_NAME_PATTERN } from "../applications/validation.js";
import { isNonRootUser } from "../helpers/sudo.js";

export type TerminalMode = "shell" | "attach";

/** TerminalSessionService::TOKEN_TTL_SECONDS */
export const TERMINAL_TOKEN_TTL_SECONDS = 60;
/** constants.terminal.detach_keys */
export const TERMINAL_DETACH_KEYS = "ctrl-p,ctrl-q";
/** constants.terminal.console_history_lines */
export const TERMINAL_CONSOLE_HISTORY_LINES = 200;
/** A token: Str::random(64), which the terminal server checks with /^[a-zA-Z0-9]{64}$/. */
export const TERMINAL_TOKEN_RE = /^[a-zA-Z0-9]{64}$/;

export const TERMINAL_MESSAGES = {
  /** Terminal::NOT_ALLOWED_MESSAGE: the same text for denied and unknown targets. */
  notAllowed: "You are not allowed to open a terminal for this resource.",
  disabled: "Terminal access is disabled on this server.",
  invalidContainer: "The container name is not valid.",
  notRunning: "The container is not running.",
  noShell: "No shell is available in this container.",
  /** ExecuteContainerCommand::connectToServer(). */
  serverDisabled: "Server is disabled.",
  /** redeem()'s AccessDeniedHttpExceptions, as the terminal server reports them (TOKEN_REJECTED). */
  tokenRejected: "Unauthorized: Terminal token was rejected",
  invalidToken: "Unauthorized: Invalid terminal token",
  /** Freeploy's: the terminal runs in the SSH executor. */
  unavailable: "The terminal needs the SSH executor, which is not available yet.",
} as const;

/** PHP's escapeshellarg() on POSIX. */
export const escapeshellarg = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** ValidationPatterns::isValidContainerName() */
export const isValidContainerName = (name: unknown): name is string => typeof name === "string" && CONTAINER_NAME_PATTERN.test(name);

/** TerminalSessionService::shellCommand(): the user's login shell, else bash, else sh. */
export function terminalShellCommand(): string {
  return (
    "PATH=$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin && " +
    "if [ -f ~/.profile ]; then . ~/.profile; fi && " +
    'if [ -n "$SHELL" ] && [ -x "$SHELL" ] && [ "${SHELL##*/}" != nologin ] && [ "${SHELL##*/}" != false ]; then exec $SHELL; ' +
    "elif command -v bash >/dev/null 2>&1; then exec bash; else sh; fi"
  );
}

/** TerminalSessionService::containerCommand(): `docker exec -it` with the shell command, or `docker attach`. */
export function terminalContainerCommand(sshUser: string, container: string, mode: TerminalMode): string {
  const escaped = escapeshellarg(container);
  const sudo = isNonRootUser(sshUser) ? "sudo " : "";
  if (mode === "attach") {
    const prime = TERMINAL_CONSOLE_HISTORY_LINES > 0 ? `${sudo}docker logs --tail ${TERMINAL_CONSOLE_HISTORY_LINES} ${escaped} 2>&1; ` : "";
    return `${prime}exec ${sudo}docker attach --detach-keys="${TERMINAL_DETACH_KEYS}" --sig-proxy=false ${escaped}`;
  }
  return `${sudo}docker exec -it ${escaped} sh -c ` + escapeshellarg(terminalShellCommand());
}

/** The remote command of a redeemed session: the host shell, or the container's (redeem()). */
export function terminalCommand(sshUser: string, container: string | null, mode: TerminalMode): string {
  return container === null ? terminalShellCommand() : terminalContainerCommand(sshUser, container, mode);
}

/** Terminal::checkShellAvailability()'s batch (no_sudo: the command carries its own sudo). */
export function shellAvailabilityCommand(sshUser: string, container: string): string {
  const escaped = escapeshellarg(container);
  const sudo = isNonRootUser(sshUser) ? "sudo " : "";
  return `${sudo}docker exec ${escaped} bash -c 'exit 0' 2>/dev/null || ${sudo}docker exec ${escaped} sh -c 'exit 0' 2>/dev/null`;
}

/** Terminal::containerKeepsStdinOpen()'s batch. */
export function keepsStdinOpenCommand(sshUser: string, container: string): string {
  const sudo = isNonRootUser(sshUser) ? "sudo " : "";
  return `${sudo}docker inspect --format '{{.Config.OpenStdin}}' ${escapeshellarg(container)} 2>/dev/null`;
}

/** Terminal::resolveMode(): attach only when the container can be attached to; shell otherwise. */
export function resolveTerminalMode(requested: unknown, attachAvailable: boolean): TerminalMode {
  if (requested === "attach") return attachAvailable ? "attach" : "shell";
  if (requested === "shell") return "shell";
  return attachAvailable ? "attach" : "shell";
}

/** Str::random(64) */
export function randomTerminalToken(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const out: string[] = [];
  while (out.length < 64) {
    for (const b of crypto.getRandomValues(new Uint8Array(96))) {
      // 248 = 4 × 62: no modulo bias.
      if (b < 248 && out.length < 64) out.push(alphabet[b % 62]!);
    }
  }
  return out.join("");
}

/** The key a token is kept under: its SHA-256, so the Durable Object never holds the token itself. */
export async function terminalTokenKey(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
