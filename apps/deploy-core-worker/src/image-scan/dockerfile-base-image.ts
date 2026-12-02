// Derived from coollabsio/coolify@91b7e3e:app/Services/ImageScan/DockerfileBaseImage.php (Apache-2.0), modified.
//
// The base image of the stage a Dockerfile build produces (spec 7.4, DP-219): the `FROM` of the final stage (or of the
// build target), with stage aliases resolved through their own `FROM`. Null for `scratch`, a build argument in the
// reference, or a reference that is not valid.
import { ImageRef } from "./image-ref.js";
import { phpTrim } from "./php.js";

const MAX_STAGES = 100;

interface Stage {
  name: string | null;
  image: string;
}

/** DockerfileBaseImage::finalStage() */
export function finalStage(dockerfile: string, target: string | null = null): string | null {
  const stages = stagesOf(dockerfile);
  if (stages.length === 0) return null;
  let index = stages.length - 1;
  if (target !== null && phpTrim(target) !== "") {
    index = stages.findIndex((s) => s.name === phpTrim(target).toLowerCase());
    if (index < 0) return null;
  }
  return resolve(stages, index);
}

function resolve(stages: Stage[], start: number): string | null {
  let index = start;
  for (let depth = 0; depth <= MAX_STAGES; depth++) {
    const image = stages[index]!.image;
    if (image.includes("$")) return null;
    let alias: number | null = null;
    for (let earlier = index - 1; earlier >= 0; earlier--) {
      if (stages[earlier]!.name === image.toLowerCase()) {
        alias = earlier;
        break;
      }
    }
    if (alias === null) break;
    index = alias;
  }
  const image = stages[index]!.image;
  if (image.toLowerCase() === "scratch") return null;
  return ImageRef.tryParse(image) === null ? null : image;
}

/** The `FROM` instructions in order: comments and heredoc bodies skipped, continuation lines joined, flags dropped. */
function stagesOf(dockerfile: string): Stage[] {
  const lines = dockerfile.split(/\r\n|\n|\r/);
  const escape = escapeCharacter(lines);
  const stages: Stage[] = [];
  let instruction = "";
  let heredocs: string[] = [];
  for (const line of lines) {
    if (heredocs.length > 0) {
      if (phpTrim(line) === heredocs[0]) heredocs.shift();
      continue;
    }
    const trimmed = phpTrim(line);
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (trimmed.endsWith(escape)) {
      instruction += trimmed.slice(0, -1) + " ";
      continue;
    }
    instruction += trimmed;
    heredocs = addInstruction(instruction, stages);
    instruction = "";
  }
  if (instruction !== "") addInstruction(instruction, stages);
  return stages.slice(0, MAX_STAGES);
}

/** Adds a `FROM` to `stages`; answers the heredoc delimiters of any other instruction, whose bodies follow it. */
function addInstruction(instruction: string, stages: Stage[]): string[] {
  const parts = phpTrim(instruction).split(/\s+/).filter((p) => p !== "");
  if (parts.length === 0) return [];
  if (parts[0]!.toUpperCase() !== "FROM") return [...instruction.matchAll(/<<-?(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/g)].map((m) => m[2]!);
  const args = parts.slice(1).filter((p) => !p.startsWith("--"));
  if (args.length === 0) return [];
  stages.push({ name: args.length >= 3 && args[1]!.toLowerCase() === "as" ? args[2]!.toLowerCase() : null, image: args[0]! });
  return [];
}

/** The `# escape=` parser directive, which must come before any other line. */
function escapeCharacter(lines: readonly string[]): string {
  for (const line of lines) {
    const directive = /^#\s*([A-Za-z]+)\s*=\s*(\S+)\s*$/.exec(phpTrim(line));
    if (directive === null) break;
    if (directive[1]!.toLowerCase() === "escape" && (directive[2] === "\\" || directive[2] === "`")) return directive[2]!;
  }
  return "\\";
}
