// Derived from coollabsio/coolify@91b7e3e:bootstrap/helpers/docker.php (injectDockerComposeFlags,
// injectDockerComposeBuildArgs) and app/Jobs/ApplicationDeploymentJob.php (deploy_docker_compose_buildpack,
// validateShellSafeCommand) (Apache-2.0), modified.
//
// DP-205: the custom Docker Compose build and start commands of a Docker Compose application. The command is the
// application's own, checked against SHELL_SAFE_COMMAND_PATTERN; the job gives it the project directory, the Compose
// file and the .env file unless it names its own, and the build arguments after its `build` subcommand.
import { SHELL_SAFE_COMMAND_PATTERN } from "../applications/validation.js";
import { phpTrim } from "./php.js";

/** validateShellSafeCommand(): null when the command is safe, else the RuntimeException's message. */
export function shellSafeCommandError(value: string, fieldName: string): string | null {
  return SHELL_SAFE_COMMAND_PATTERN.test(value) ? null : `Invalid ${fieldName}: contains forbidden shell characters.`;
}

/** str($command)->replaceFirst('compose', 'compose --project-directory <dir>'), unless the command has its own. */
export function withProjectDirectory(command: string, directory: string): string {
  if (command.includes("--project-directory")) return command;
  const at = command.indexOf("compose");
  return at === -1 ? command : `${command.slice(0, at)}compose --project-directory ${directory}${command.slice(at + "compose".length)}`;
}

/** injectDockerComposeFlags(): `-f` and `--env-file` after the first `docker compose`, unless the command has them. */
export function injectDockerComposeFlags(command: string, composeFilePath: string, envFilePath: string): string {
  let replacement = "docker compose";
  if (!/(?:^|\s)(?:-f(?:[=\s]|[./~]|$)|--file(?:=|\s))/.test(command)) replacement += ` -f ${composeFilePath}`;
  if (!/(?:^|\s)--env-file(?:=|\s)/.test(command)) replacement += ` --env-file ${envFilePath}`;
  return command.replace(/docker\s+compose/, () => replacement);
}

/** preg_replace()'s replacement string: `$n`, `${n}` and `\n` name a group. */
function phpReplacement(template: string, groups: string[]): string {
  return template.replace(/\\(\d{1,2})|\$(\d{1,2})|\$\{(\d{1,2})\}/g, (whole, a?: string, b?: string, c?: string) => {
    const index = Number(a ?? b ?? c);
    return index < groups.length ? (groups[index] ?? "") : "";
  });
}

/** injectDockerComposeBuildArgs(): the arguments right after the first build subcommand. */
export function injectDockerComposeBuildArgs(command: string, buildArgsString: string): string {
  if (phpTrim(buildArgsString) === "") return command;
  return command.replace(/( builder build| buildx build| build)(?=\s|$)/, (whole: string, subcommand: string) => phpReplacement(`$1 ${buildArgsString}`, [whole, subcommand]));
}
