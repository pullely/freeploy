// The landing page keeps the claims and links it is published for, and the
// legal pages the Google OAuth consent screen points at exist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const page = (p) => readFileSync(new URL(`../public/${p}`, import.meta.url), "utf8");

test("home page says free forever and Coolify in TypeScript", () => {
  const html = page("index.html");
  assert.match(html, /Free forever/);
  assert.match(html, /Coolify<\/span>, written in TypeScript/);
  assert.match(html, /class="coolify-mark" src="\/coolify-logo.svg"/);
  assert.ok(existsSync(new URL("../public/coolify-logo.svg", import.meta.url)), "Coolify logo file");
  assert.match(html, /works exactly like Coolify/i);
  assert.match(html.replace(/<[^>]+>/g, ""), /Every Coolify service, here too/);
  // The free plan always states its limits, so nobody reads "free forever" as unlimited.
  assert.match(html.replace(/<[^>]+>/g, ""), /Free forever for up to 2\u00a0teams and 20\u00a0servers|Free forever for up to 2&nbsp;teams and 20&nbsp;servers/);
  assert.match(html, /Free forever<\/span> for up to 2&nbsp;teams and 20&nbsp;servers/);
});

test("home page links GitHub, openproduct.live and the console", () => {
  const html = page("index.html");
  assert.match(html, /href="https:\/\/github\.com\/pullely\/freeploy"/);
  assert.match(html, /href="https:\/\/openproduct\.live\/freeploy"/);
  assert.match(html, /href="https:\/\/app\.freeploy\.io\/register"/);
  assert.match(html, /href="\/privacy\/"/);
  assert.match(html, /href="\/terms\/"/);
});

test("privacy and terms name the company", () => {
  for (const p of ["privacy/index.html", "terms/index.html"]) {
    assert.match(page(p), /Sourceplane Technologies Private Limited/);
  }
});

test("MO3: every page swaps Sign in for Dashboard when the console left the signed-in hint", () => {
  for (const p of ["index.html", "404.html", "privacy/index.html", "terms/index.html"]) {
    const html = page(p);
    assert.match(html, /<script src="\/session\.js" defer><\/script>/);
    assert.match(html, /href="https:\/\/app\.freeploy\.io\/login" data-signed-in-text="Dashboard">Sign in<\/a>/);
    assert.doesNotMatch(html, /href="https:\/\/app\.freeploy\.io\/login">/);
  }
  assert.match(page("index.html"), /data-signed-in-text="Go to dashboard">Start for free</);
});

test("MO3: session.js swaps the links only with the hint, to the dashboard", async () => {
  const { runInNewContext } = await import("node:vm");
  const src = page("session.js");
  const run = (cookie) => {
    const links = [{ text: "Sign in", href: "https://app.freeploy.io/login", attr: "Dashboard" }].map((l) => ({
      ...l,
      get textContent() { return l.text; },
      set textContent(v) { l.text = v; },
      getAttribute: () => l.attr,
      setAttribute: (_k, v) => { l.href = v; },
      l,
    }));
    runInNewContext(src, { document: { cookie, querySelectorAll: () => links } });
    return links[0].l;
  };
  assert.deepEqual([run("a=b").text, run("a=b").href], ["Sign in", "https://app.freeploy.io/login"]);
  assert.deepEqual([run("fp_signed_in=0").text], ["Sign in"]);
  const on = run("x=1; fp_signed_in=1");
  assert.deepEqual([on.text, on.href], ["Dashboard", "https://app.freeploy.io/"]);
});

test("launch: banner, estimated costs with sources, rebuild story and Coolify credit", () => {
  const html = page("index.html");
  assert.match(html, /live on Product Hunt today/);
  assert.match(html, /launched on Product Hunt on December 18/);
  assert.match(html, /href="https:\/\/www\.producthunt\.com\/products\/freeploy"/);
  assert.match(html, /<script src="\/launch\.js" defer><\/script>/);
  assert.match(html, /id="cost"/);
  assert.match(html, /These are estimates, not quotes/);
  assert.match(html, /href="https:\/\/coolify\.io\/pricing"/);
  assert.match(html, /id="rebuilt"/);
  assert.match(html, /Orunbase Software Factory/);
  assert.match(html, /Apache License 2\.0/);
  assert.match(html, /not affiliated with or endorsed by coollabs/);
});

test("blog: the rebuild post exists, credits Coolify and is linked from the home page", () => {
  const post = page("blog/how-we-rebuilt-coolify-in-5-days/index.html");
  assert.match(post, /How we rebuilt Coolify in TypeScript in 5 days/);
  assert.match(post, /Apache-2\.0/);
  assert.match(post, /not affiliated/i);
  assert.match(post, /href="https:\/\/openproduct\.live\/freeploy"/);
  assert.match(post, /href="https:\/\/github\.com\/pullely\/freeploy"/);
  assert.match(post, /href="https:\/\/app\.freeploy\.io\/register"/);
  assert.match(post, /id="contribute"/);
  assert.match(post, /href="https:\/\/github\.com\/pullely\/freeploy\/blob\/main\/CONTRIBUTING\.md"/);
  assert.match(post, /private reporting/);
  assert.match(post, /src="\/session\.js"/);
  assert.match(post, /data-signed-in-text="Dashboard"/);

  const list = page("blog/index.html");
  assert.match(list, /href="\/blog\/how-we-rebuilt-coolify-in-5-days\/"/);
  assert.match(list, /src="\/session\.js"/);

  const home = page("index.html");
  assert.match(home, /href="\/blog\/how-we-rebuilt-coolify-in-5-days\/"/);
  assert.match(home, /href="\/blog\/"/);
  assert.match(page("sitemap.xml"), /freeploy\.io\/blog\/how-we-rebuilt-coolify-in-5-days\//);
});

test("GitHub and OpenProduct are shown together in the hero and the open section", () => {
  const html = page("index.html");
  assert.match(html, /Star on GitHub<\/a>\s*<a class="btn btn-ghost btn-op" href="https:\/\/openproduct\.live\/freeploy">Follow on OpenProduct/);
  assert.match(html, /GitHub: pullely\/freeploy[\s\S]*OpenProduct: Freeploy/);
});

test("open section links the blog's contribute section", () => {
  assert.match(page("index.html"), /href="\/blog\/how-we-rebuilt-coolify-in-5-days\/#contribute"/);
});

test("fonts are self-hosted: every @font-face file exists and no page loads a font from another site", () => {
  const css = page("styles.css");
  const files = [...css.matchAll(/url\("\/(fonts\/[^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(files.length >= 3);
  for (const f of files) assert.ok(readFileSync(new URL(`../public/${f}`, import.meta.url)).length > 1000, f);
  assert.ok(page("fonts/OFL.txt").includes("SIL Open Font License"));
  for (const p of ["index.html", "404.html", "privacy/index.html", "terms/index.html", "blog/index.html", "blog/how-we-rebuilt-coolify-in-5-days/index.html"]) {
    assert.doesNotMatch(page(p), /fonts\.googleapis|fonts\.gstatic|use\.typekit/);
  }
});

test("home page keeps the console screenshot and its alt text", () => {
  const html = page("index.html");
  assert.match(html, /<figure class="shot">[\s\S]*console-dashboard\.webp[\s\S]*alt="The Freeploy console dashboard/);
});
