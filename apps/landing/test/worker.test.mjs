// The Worker keeps one address (www goes to the apex) and keeps the dev and
// stage copies out of search, while freeploy.io stays indexable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../worker/index.ts", import.meta.url), "utf8");

test("worker: www redirects, other hosts get noindex, freeploy.io does not", async () => {
  const { stripTypeScriptTypes } = await import("node:module");
  const js = stripTypeScriptTypes(src.replace(/satisfies ExportedHandler<Env>;/, ";"));
  const mod = await import(`data:text/javascript,${encodeURIComponent(js)}`);
  const env = { ASSETS: { fetch: async () => new Response("<html>", { headers: { "content-type": "text/html" } }) } };
  const www = await mod.default.fetch(new Request("https://www.freeploy.io/blog/"), env);
  assert.equal(www.status, 301);
  assert.equal(www.headers.get("location"), "https://freeploy.io/blog/");
  const prod = await mod.default.fetch(new Request("https://freeploy.io/"), env);
  assert.equal(prod.headers.get("x-robots-tag"), null);
  const stage = await mod.default.fetch(new Request("https://freeploy-landing-stage.nexo-7be.workers.dev/"), env);
  assert.equal(stage.headers.get("x-robots-tag"), "noindex");
  assert.equal(await stage.text(), "<html>");
});
