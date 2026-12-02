// Derived from coollabsio/coolify@91b7e3e:bootstrap/helpers/sudo.php (shouldChangeOwnership, ownershipCommand,
// addOwnershipAfterMkdir, isSingleSudoShellScript, addSudoAfterUnquotedPipes, parseCommandsByLineForSudo,
// parseLineForSudo) and app/Traits/ExecuteRemoteCommand.php (the non-root branch of execute_remote_command)
// (Apache-2.0), modified.
//
// DP-155: how Coolify runs a command as root on a server it reaches as another SSH user — `sudo` in front of each
// command (and after each `&&`, `||`, `$(` and unquoted pipe), a complex pipe wrapped in `sudo bash -c '…'`, and the
// SSH user given the root-owned files of a Coolify directory it just made. instant_remote_process() runs every command
// of its list through parseCommandsByLineForSudo(); execute_remote_command() runs `docker exec …` as `sudo docker
// exec …` and anything else through parseLineForSudo(). Both are text rules: the port keeps every quirk (the double
// space of "&& sudo  find", sudo in front of `echo` in a condition), as the goldens record them.
import { phpTrim } from "../deployments/php.js";

/** Server::isNonRoot(): the SSH user is not root. */
export const isNonRootUser = (user: string | null | undefined): user is string => typeof user === "string" && user !== "root";

const SYSTEM_PATHS = ["/var", "/etc", "/usr", "/opt", "/sys", "/proc", "/dev", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/root", "/home", "/media", "/mnt", "/srv", "/run"];

/** shouldChangeOwnership(): a path Coolify made under /data/coolify or /tmp/coolify, and no system directory. */
export function shouldChangeOwnership(input: string): boolean {
  const path = phpTrim(input);
  for (const system of SYSTEM_PATHS) if (path === system || path.startsWith(`${system}/`)) return false;
  return path.startsWith("/data/coolify") || path.startsWith("/tmp/coolify");
}

/** ownershipCommand(): the SSH user gets the root-owned files of the directory, which other users cannot read. */
export const ownershipCommand = (path: string, user: string): string => `find ${path} -user root -exec chown -h ${user}:${user} {} + && chmod o-rwx ${path}`;

/** addOwnershipAfterMkdir(): the ownership step right after `sudo mkdir -p <path>`, before what follows on the line. */
export function addOwnershipAfterMkdir(line: string, user: string): string {
  const match = /^(sudo mkdir -p ([^\s;&|<>]+))(\s*(?:(?:&&|;)[\s\S]*)?)$/.exec(line);
  if (!match) return line;
  const path = match[2]!;
  if (!shouldChangeOwnership(path)) return line;
  // No sudo here: the && rule adds it. `sudo sudo` fails where root is not in sudoers (Alpine).
  return `${match[1]!} && ${ownershipCommand(path, user)}${match[3] ?? ""}`;
}

/** isSingleSudoShellScript(): a line that is one `sudo sh -c '...'` call already runs completely as root. */
export const isSingleSudoShellScript = (line: string): boolean => /^\s*sudo (?:ba)?sh -c '(?:[^']|'\\'')*'\s*$/.test(line);

/** addSudoAfterUnquotedPipes(): sudo after each ` | ` the shell sees as a pipe; not after one that already has it. */
export function addSudoAfterUnquotedPipes(line: string): string {
  let result = "";
  let quote: string | null = null;
  const length = line.length;
  for (let i = 0; i < length; i++) {
    const char = line[i]!;
    if (quote === null && line.slice(i, i + 3) === " | ") {
      result += line.slice(i + 3).startsWith("sudo ") ? " | " : " | sudo ";
      i += 2;
      continue;
    }
    result += char;
    if (char === "\\" && quote !== "'" && i + 1 < length) result += line[++i]!;
    else if (quote === null && (char === "'" || char === '"')) quote = char;
    else if (char === quote) quote = null;
  }
  return result;
}

const BASH_KEYWORDS = ["cd", "command", "declare", "echo", "export", "local", "readonly", "return", "true", "if", "fi", "for", "done", "while", "until", "case", "esac", "select", "then", "else", "elif", "break", "continue", "do"];
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** parseCommandsByLineForSudo(): each command of an instant_remote_process() list, as root. */
export function parseCommandsByLineForSudo(commands: string[], user: string): string[] {
  return commands
    .map((line) => {
      const trimmed = phpTrim(line);
      // Special case: comments (no collision risk with '#')
      if (trimmed.startsWith("#")) return line;
      // Negation belongs to the shell, before the elevated command.
      if (/^\s*!\s+/.test(line)) return line.replace(/^(\s*(?:!\s+)+)/, "$1sudo ");
      for (const keyword of BASH_KEYWORDS) {
        if (new RegExp(`^${escapeRegExp(keyword)}(\\s|;|$)`).test(trimmed)) {
          // Keep any shell negation before sudo in the condition.
          if (keyword === "if") return line.replace(/^(\s*if\s+(?:!\s+)*)/, "$1sudo ");
          return line;
        }
      }
      return `sudo ${line}`;
    })
    .map((line) => addOwnershipAfterMkdir(line, user))
    .map((input) => {
      if (isSingleSudoShellScript(input)) return input;
      let line = input;
      // Detect complex piped commands that should be wrapped in bash -c
      const complex = line.includes(" | sh") || line.includes(" | bash") || line.includes(" sh -c ") || (line.includes(" | ") && (line.includes("||") || line.includes("&&")));
      // If it's a complex pipe command and starts with sudo, wrap it in bash -c
      if (complex && line.startsWith("sudo ")) {
        const withoutSudo = line.slice("sudo ".length);
        return `sudo bash -c '${withoutSudo.split("'").join("'\\''")}'`;
      }
      if (line.includes("$(")) line = line.split("$(").join("$(sudo ");
      if (!complex && line.includes("||")) line = line.split("||").join("|| sudo");
      if (!complex && line.includes("&&")) line = line.split("&&").join("&& sudo");
      // Don't insert sudo into pipes for complex commands
      if (!complex) line = addSudoAfterUnquotedPipes(line);
      return line;
    });
}

/** parseLineForSudo(): one command of execute_remote_command(), as root. */
export function parseLineForSudo(input: string, user: string): string {
  let command = input;
  if (!command.startsWith("cd") && !command.startsWith("command")) command = `sudo ${command}`;
  command = addOwnershipAfterMkdir(command, user);
  if (isSingleSudoShellScript(command)) return command;
  if (command.includes("$(") || command.includes("`")) command = command.split("$(").join("$(sudo ").split("`").join("`sudo ");
  if (command.includes("||")) command = command.split("||").join("|| sudo ");
  if (command.includes("&&")) command = command.split("&&").join("&& sudo ");
  // Each pipe stage is a separate process; without sudo, `| tee file` writes as the SSH user.
  return addSudoAfterUnquotedPipes(command);
}

/** execute_remote_command() of a non-root server: `docker exec` gets sudo in front, anything else parseLineForSudo(). */
export const executeRemoteCommandForSudo = (command: string, user: string): string =>
  command.startsWith("docker exec") ? command.split("docker exec").join("sudo docker exec") : parseLineForSudo(command, user);
