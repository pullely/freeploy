// Derived from coollabsio/coolify@91b7e3e:app/Services/DockerRegistryLogins.php (READ_CONFIG, login, checkLogin,
// logout, registryArgument, run) (Apache-2.0), modified.
//
// DockerRegistryLogins' commands on a server (DP-150), over the SSH executor (servers/remote.ts). The password goes
// as Coolify sends it: base64 inside the batch the remote shell reads on its stdin, decoded into
// `docker login --password-stdin` — never an argument of the SSH process, never logged, and masked ("***") in an
// error that would repeat it.
import { base64Encode, escapeshellarg } from "../deployments/php.js";
import type { ServerRemote } from "../servers/remote.js";
import { DOCKER_HUB } from "./logins.js";

/** DockerRegistryLogins::READ_CONFIG */
export const READ_CONFIG = 'cat "$HOME/.docker/config.json" 2>/dev/null || true';

/** registryArgument(): Docker Hub is docker's default and is not named. */
const registryArgument = (registry: string): string => (registry === DOCKER_HUB ? "" : " " + escapeshellarg(registry));

/** login()'s command. */
export function loginCommand(registry: string, username: string, password: string): string {
  return `echo '${base64Encode(password)}' | base64 -d | docker --config "$HOME/.docker" login --username ${escapeshellarg(username)} --password-stdin${registryArgument(registry)}`;
}

/** checkLogin()'s command: docker login with the saved credentials, never a prompt. */
export const checkLoginCommand = (registry: string): string => `docker --config "$HOME/.docker" login${registryArgument(registry)} </dev/null`;

/** logout()'s command. */
export const logoutCommand = (registry: string): string => `docker --config "$HOME/.docker" logout${registryArgument(registry)}`;

/** The error of run(): its message is what Coolify's RuntimeException carries. */
export class RegistryCommandError extends Error {}

/** PHP's trim() character list. */
const phpTrim = (s: string): string => s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");

/**
 * run(): the command with a 60-second limit. Exit 0 is done; otherwise the error is the docker lines of the output
 * (stderr, then stdout) without the noise docker and ssh print, the secrets masked.
 */
export async function runRegistryCommand(remote: ServerRemote, command: string, secrets: string[] = [], emptyErrorMessage: string | null = null): Promise<void> {
  const result = await remote.exec([command], 60);
  if (result.error === null && result.exitCode === 0) return;
  const errorOutput = [...result.stderr, ...(result.error !== null ? [result.error] : [])].join("\n");
  const lines = phpTrim(`${errorOutput}\n${result.stdout.join("\n")}`)
    .split(/\r\n|\n|\r/)
    .map((line) => phpTrim(line.replaceAll("Login did not succeed, error:", "")))
    .filter(
      (line) =>
        !(
          line === "" ||
          line.startsWith("WARNING!") ||
          line.includes("credential-stores") ||
          line.startsWith("Info ->") ||
          line.startsWith("Authenticating with existing credentials") ||
          line.includes("cannot perform an interactive login") ||
          line.startsWith("Control socket connect") ||
          line.startsWith("ControlSocket ") ||
          line.startsWith("Warning: Permanently added")
        ),
    );
  const dockerErrors = lines.filter((line) => line.startsWith("Error"));
  let error = (dockerErrors.length ? dockerErrors : lines).join(" ");
  for (const secret of secrets.filter((s) => s !== "")) error = error.split(secret).join("***");
  throw new RegistryCommandError(error !== "" ? error : (emptyErrorMessage ?? `The command failed with exit code ${result.exitCode}.`));
}

/** login(): `docker login` with the password on its stdin. */
export async function registryLogin(remote: ServerRemote, registry: string, username: string, password: string): Promise<void> {
  await runRegistryCommand(remote, loginCommand(registry, username, password), [password, base64Encode(password)]);
}

/** checkLogin() */
export async function registryCheckLogin(remote: ServerRemote, registry: string): Promise<void> {
  await runRegistryCommand(remote, checkLoginCommand(registry), [], `There is no saved login for ${registry} on this server.`);
}

/** logout() */
export async function registryLogout(remote: ServerRemote, registry: string): Promise<void> {
  await runRegistryCommand(remote, logoutCommand(registry));
}
