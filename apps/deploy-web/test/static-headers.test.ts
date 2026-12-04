// DP-262: public/_headers — hashed bundles kept for a year, index.html left to revalidate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const rules = new Map<string, string[]>();
let current: string | null = null;
for (const line of readFileSync(new URL("../public/_headers", import.meta.url), "utf8").split("\n")) {
  if (line.trim() === "" || line.trim().startsWith("#")) continue;
  if (!line.startsWith(" ")) rules.set((current = line.trim()), []);
  else rules.get(current!)!.push(line.trim());
}

test("the hashed bundles under /build/ are immutable for a year", () => {
  assert.deepEqual(rules.get("/build/*"), ["Cache-Control: public, max-age=31536000, immutable"]);
  const vite = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
  assert.match(vite, /assetsDir: "build"/);
});

test("nothing makes index.html or a route of the SPA cacheable without revalidation", () => {
  for (const path of rules.keys()) assert.ok(!["/", "/*", "/index.html"].includes(path), path);
  for (const [path, headers] of rules) {
    if (path === "/build/*") continue;
    for (const h of headers) assert.doesNotMatch(h, /immutable/, path);
  }
});
