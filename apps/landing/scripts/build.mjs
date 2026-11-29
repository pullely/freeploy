// The landing page is plain HTML and CSS: the build copies public/ to dist/,
// which wrangler uploads as the Worker's static assets.
import { cpSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
rmSync(`${root}dist`, { recursive: true, force: true });
cpSync(`${root}public`, `${root}dist`, { recursive: true });
console.log("landing: copied public/ to dist/");
