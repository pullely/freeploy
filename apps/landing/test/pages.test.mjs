// The landing page keeps the claims and links it is published for, and the
// legal pages the Google OAuth consent screen points at exist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";

const page = (p) => readFileSync(new URL(`../public/${p}`, import.meta.url), "utf8");

test("home page says what Freeploy is, why it exists and the two ways to run it", () => {
  const html = page("index.html");
  const text = html.replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ");
  assert.match(html, /<h1>[\s\S]*Coolify,<\/span> rewritten for the edge\. <br>No server just for the panel\.<\/h1>/);
  assert.match(html, /<img class="cl" src="\/coolify-logo\.svg"/);
  assert.ok(existsSync(new URL("../public/coolify-logo.svg", import.meta.url)), "Coolify logo file");
  assert.match(text, /edge-native rewrite of Coolify in TypeScript/);
  assert.match(text, /Why we built it\. A server that runs only to host a control panel doesn't make sense any more/);
  assert.match(text, /Managed by us, for hobby use\. No charge and no card\.\s+2 teams20 servers in each/);
  assert.match(text, /On your own Cloudflare\. The same code, and you set the limits/);
  assert.match(html, /href="https:\/\/github\.com\/pullely\/freeploy#host-it-on-your-own-cloudflare-and-supabase"/);
});

// The managed version is offered within limits, not for good. Two pages quote other
// products: Coolify's own template slogans, and a question about free cloud servers.
test("no page, nor the README, says Freeploy is free forever", () => {
  const claim = /free[\s-]*for[\s-]*ever|forever[\s-]+free|can stay free/i;
  const publicDir = new URL("../public/", import.meta.url);
  const pages = readdirSync(publicDir, { recursive: true }).filter((p) => /\.(html|txt|js)$/.test(p));
  assert.ok(pages.length > 30);
  for (const p of pages) {
    const lines = page(p).split("\n").filter((l) => claim.test(l));
    const quoted = { "services/index.html": /<strong>(docuseal|docuseal-with-postgres|vert)<\/strong>/, "guides/free-vps-docker/index.html": /Is there a VPS that is free forever\?/ }[p];
    assert.deepEqual(lines.filter((l) => !quoted?.test(l)), [], p);
  }
  assert.doesNotMatch(readFileSync(new URL("../../../README.md", import.meta.url), "utf8"), claim);
});

test("the server limit on the pages is the one the managed version enforces", () => {
  const config = readFileSync(new URL("../../deploy-core-worker/wrangler.template.jsonc", import.meta.url), "utf8");
  const limits = [...config.matchAll(/"SERVER_LIMIT": "(\w+)"/g)].map((m) => m[1]);
  assert.ok(limits.length > 0 && limits.every((l) => l === "20"), limits.join());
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
  assert.match(page("index.html"), /data-signed-in-text="Go to dashboard">Use the managed version</);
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

test("home page: the two bills follow Coolify's pricing page, with its source and the Coolify credit", () => {
  const html = page("index.html");
  const js = page("home.js");
  assert.match(html, /<section class="sec" id="cost">[\s\S]*You pay Freeploy[\s\S]*You pay[\s\S]*Coolify Cloud/);
  assert.match(html, /href="https:\/\/coolify\.io\/pricing"/);
  for (const n of [2, 5, 10, 20]) assert.ok(html.includes(`data-n="${n}"`), `${n} servers`);
  assert.match(js, /more = n - 2, extra = more \* 3, sum = 5 \+ extra/, "$5 with 2 servers, $3 for each extra one");
  assert.match(html, /id="sum-t">\$29</, "the bill shown before a click is the one for 10 servers");
  assert.match(html, /Orunbase Software Factory/);
  assert.match(html, /Both are <span class="nb">Apache-2\.0/);
  assert.match(html, /not affiliated with or endorsed by coollabs/);
});

test("home page demo: marked as a demo, makes no network calls, and lists the catalogue's services", () => {
  const html = page("index.html");
  const js = page("home.js");
  assert.match(html, /aria-label="Interactive demo of the Freeploy panel"/);
  assert.match(js, /Demo<span> with sample data/);
  assert.doesNotMatch(js, /fetch\(|XMLHttpRequest|WebSocket|sendBeacon/);
  const listed = [...page("services/index.html").matchAll(/<li><(?:a href="\/services\/[a-z0-9-]+\/"><)?strong>([^<]+)</g)].map((m) => m[1]);
  const inDemo = JSON.parse(js.match(/const SVC = (\[.*\]);/)[1]).flatMap(([, names]) => names);
  assert.deepEqual([...inDemo].sort(), [...listed].sort());
  for (const m of html.matchAll(/<use href="#(i-[a-z-]+)"/g)) assert.ok(html.includes(`<symbol id="${m[1]}"`), m[1]);
});

// Rahul, Jan 1, 2027: the site sells Freeploy. Facts about what is checked live in the epic's status
// file; the pages state the limits and what a server needs, and make no claim that file contradicts.
test("no page talks Freeploy down", () => {
  const down = /Freeploy is (also )?new\b|launched in December|live and early|end to end (yet|on)|hasn't (been )?(checked|tested)|haven't (checked|tested|yet run)|untested|IMPLEMENTATION-STATUS/i;
  const publicDir = new URL("../public/", import.meta.url);
  for (const p of readdirSync(publicDir, { recursive: true }).filter((p) => /\.(html|txt)$/.test(p))) {
    assert.deepEqual(page(p).split("\n").filter((l) => down.test(l)), [], p);
  }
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

test("GitHub and OpenProduct are in the header and the open source section", () => {
  const html = page("index.html");
  assert.match(html, /<nav id="menu"[\s\S]*github\.com\/pullely\/freeploy[\s\S]*openproduct\.live\/freeploy[\s\S]*<\/nav>/);
  assert.match(html, /<section class="sec" id="source">[\s\S]*pullely\/freeploy[\s\S]*Follow Freeploy/);
});

test("open section links the blog's contribute section", () => {
  assert.match(page("index.html"), /href="\/blog\/how-we-rebuilt-coolify-in-5-days\/#contribute"/);
});

test("fonts are self-hosted: every @font-face file exists and no page loads a font from another site", () => {
  const css = page("styles.css");
  const files = [...css.matchAll(/url\("\/(fonts\/[^"]+)"\)/g)].map((m) => m[1]);
  assert.equal(files.length, 2);
  for (const f of files) assert.ok(readFileSync(new URL(`../public/${f}`, import.meta.url)).length > 1000, f);
  assert.ok(page("fonts/OFL.txt").includes("SIL Open Font License"));
  for (const p of ["index.html", "404.html", "privacy/index.html", "terms/index.html", "blog/index.html", "blog/how-we-rebuilt-coolify-in-5-days/index.html"]) {
    assert.doesNotMatch(page(p), /fonts\.googleapis|fonts\.gstatic|use\.typekit/);
  }
});

test("home page shows a screenshot of the console where scripts are off", () => {
  assert.match(page("index.html"), /<noscript>[\s\S]*console-dashboard\.webp[\s\S]*alt="The Freeploy console dashboard[\s\S]*<\/noscript>/);
});

test("every page has the same header and footer, one main landmark and working links", () => {
  const publicDir = new URL("../public/", import.meta.url);
  const pages = readdirSync(publicDir, { recursive: true }).filter((p) => p.endsWith(".html"));
  const part = (html, tag) => html.match(new RegExp(`<${tag}[ >][\\s\\S]*?</${tag}>`))[0].replace(/ aria-current="true"/g, "");
  const home = page("index.html");
  for (const p of pages) {
    const html = page(p);
    assert.equal(part(html, "header"), part(home, "header"), `${p} header`);
    assert.equal(part(html, "footer"), part(home, "footer"), `${p} footer`);
    assert.equal(html.match(/<main /g).length, 1, p);
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length, `${p}: an id is used twice`);
    for (const [, href] of html.matchAll(/ href="([/#][^"]*)"/g)) {
      const [path, hash] = href.split("#");
      const file = path === "" ? p : path.endsWith("/") ? `${path.slice(1)}index.html` : path.slice(1);
      assert.ok(existsSync(new URL(file, publicDir)), `${p} links ${href}`);
      if (hash) assert.ok(page(file).includes(` id="${hash}"`), `${p} links ${href}`);
    }
  }
});

// Search: every indexable page has a description, a canonical address and a
// sitemap entry; shared links show a 1200x630 image; 404 stays out of the index.
const indexable = {
  "index.html": "https://freeploy.io/",
  "blog/index.html": "https://freeploy.io/blog/",
  "blog/how-we-rebuilt-coolify-in-5-days/index.html": "https://freeploy.io/blog/how-we-rebuilt-coolify-in-5-days/",
  "privacy/index.html": "https://freeploy.io/privacy/",
  "terms/index.html": "https://freeploy.io/terms/",
  "alternatives/coolify/index.html": "https://freeploy.io/alternatives/coolify/",
  "compare/freeploy-vs-coolify/index.html": "https://freeploy.io/compare/freeploy-vs-coolify/",
  "compare/coolify-vs-dokploy/index.html": "https://freeploy.io/compare/coolify-vs-dokploy/",
  "coolify-cloud-alternative/index.html": "https://freeploy.io/coolify-cloud-alternative/",
  "compare/coolify-vs-easypanel/index.html": "https://freeploy.io/compare/coolify-vs-easypanel/",
  "alternatives/dokploy/index.html": "https://freeploy.io/alternatives/dokploy/",
  "alternatives/vercel/index.html": "https://freeploy.io/alternatives/vercel/",
  "alternatives/heroku/index.html": "https://freeploy.io/alternatives/heroku/",
  "guides/index.html": "https://freeploy.io/guides/",
  "guides/move-from-coolify/index.html": "https://freeploy.io/guides/move-from-coolify/",
  "guides/deploy-nextjs/index.html": "https://freeploy.io/guides/deploy-nextjs/",
  "guides/deploy-laravel/index.html": "https://freeploy.io/guides/deploy-laravel/",
  "guides/deploy-docker-compose/index.html": "https://freeploy.io/guides/deploy-docker-compose/",
  "guides/coolify-502-bad-gateway/index.html": "https://freeploy.io/guides/coolify-502-bad-gateway/",
  "guides/coolify-server-crash-during-build/index.html": "https://freeploy.io/guides/coolify-server-crash-during-build/",
  "guides/coolify-too-many-redirects-cloudflare/index.html": "https://freeploy.io/guides/coolify-too-many-redirects-cloudflare/",
  "guides/coolify-server-requirements/index.html": "https://freeploy.io/guides/coolify-server-requirements/",
  "guides/free-vps-docker/index.html": "https://freeploy.io/guides/free-vps-docker/",
  "services/index.html": "https://freeploy.io/services/",
  "services/n8n/index.html": "https://freeploy.io/services/n8n/",
  "services/supabase/index.html": "https://freeploy.io/services/supabase/",
  "services/appwrite/index.html": "https://freeploy.io/services/appwrite/",
  "services/ollama-open-webui/index.html": "https://freeploy.io/services/ollama-open-webui/",
  "services/umami/index.html": "https://freeploy.io/services/umami/",
  "services/uptime-kuma/index.html": "https://freeploy.io/services/uptime-kuma/",
  "blog/deploy-app-to-your-own-vps-free/index.html": "https://freeploy.io/blog/deploy-app-to-your-own-vps-free/",
  "blog/coolify-cloud-vs-self-hosted/index.html": "https://freeploy.io/blog/coolify-cloud-vs-self-hosted/",
  "blog/what-is-a-self-hosted-paas/index.html": "https://freeploy.io/blog/what-is-a-self-hosted-paas/",
};

test("SEO: each page has one title, a description, its canonical and a sitemap entry", () => {
  const sitemap = page("sitemap.xml");
  for (const [p, url] of Object.entries(indexable)) {
    const html = page(p);
    assert.equal(html.match(/<title>/g)?.length, 1, `${p} title`);
    assert.equal(html.match(/<h1[\s>]/g)?.length, 1, `${p} h1`);
    assert.match(html, /<meta name="description" content="[^"]{50,}">/, `${p} description`);
    assert.ok(html.includes(`<link rel="canonical" href="${url}">`), `${p} canonical`);
    assert.ok(sitemap.includes(`<loc>${url}</loc><lastmod>`), `${p} in sitemap`);
  }
  assert.match(page("robots.txt"), /Sitemap: https:\/\/freeploy\.io\/sitemap\.xml/);
  assert.match(page("404.html"), /<meta name="robots" content="noindex">/);
});

test("SEO: share images exist and are named on the pages that use them", () => {
  for (const [p, img] of [
    ["index.html", "og/freeploy.png"],
    ["blog/how-we-rebuilt-coolify-in-5-days/index.html", "og/how-we-rebuilt-coolify-in-5-days.png"],
  ]) {
    const html = page(p);
    assert.ok(html.includes(`<meta property="og:image" content="https://freeploy.io/${img}">`), `${p} og:image`);
    assert.ok(html.includes(`<meta name="twitter:image" content="https://freeploy.io/${img}">`), `${p} twitter:image`);
    assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
    const png = readFileSync(new URL(`../public/${img}`, import.meta.url));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630], `${img} is 1200x630`);
  }
  assert.ok(existsSync(new URL("../public/apple-touch-icon.png", import.meta.url)));
});

test("SEO: structured data parses and names the app and the post", () => {
  const blocks = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const home = blocks(page("index.html"))[0]["@graph"];
  const app = home.find((n) => n["@type"] === "SoftwareApplication");
  assert.equal(app.name, "Freeploy");
  assert.equal(app.offers.price, "0");
  assert.ok(app.sameAs.includes("https://github.com/pullely/freeploy"));
  const post = blocks(page("blog/how-we-rebuilt-coolify-in-5-days/index.html"))[0]["@graph"];
  assert.equal(post.find((n) => n["@type"] === "BlogPosting").datePublished, "2026-12-17");
  assert.equal(blocks(page("blog/index.html"))[0]["@type"], "Blog");
});

// Comparison pages: found from every page's footer, linked to each other,
// sourced, and clear that Freeploy isn't coollabs.
const comparisons = [
  "alternatives/coolify/index.html",
  "compare/freeploy-vs-coolify/index.html",
  "compare/coolify-vs-dokploy/index.html",
  "coolify-cloud-alternative/index.html",
  "compare/coolify-vs-easypanel/index.html",
  "alternatives/dokploy/index.html",
  "alternatives/vercel/index.html",
  "alternatives/heroku/index.html",
];

test("comparisons: linked from the site, from each other, with sources and the credit", () => {
  for (const p of ["index.html", "blog/index.html", "blog/how-we-rebuilt-coolify-in-5-days/index.html", ...comparisons]) {
    assert.match(page(p), /href="\/alternatives\/coolify\/"/, `${p} links the alternatives page`);
  }
  for (const p of comparisons) {
    const html = page(p);
    for (const other of comparisons.filter((o) => o !== p && o !== "alternatives/coolify/index.html")) {
      assert.ok(html.includes(`href="/${other.replace("index.html", "")}"`), `${p} links ${other}`);
    }
    assert.match(html, /not affiliated with or endorsed by coollabs/);
    assert.match(html, /href="https:\/\/coolify\.io\/pricing"/);
    assert.match(html, /href="https:\/\/coolify\.io\/docs\/get-started\/installation"/);
    assert.match(html.replace(/<[^>]+>/g, ""), /2 teams.{0,10}20 servers/, `${p} states the limits`);
    assert.match(html, /src="\/session\.js"/);
    assert.ok(html.includes('<meta property="og:image" content="https://freeploy.io/og/freeploy.png">'));
  }
});

test("comparisons: structured data parses, with a FAQ that matches the page", () => {
  for (const p of comparisons) {
    const html = page(p);
    const graph = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])["@graph"];
    assert.ok(graph.find((n) => n["@type"] === "WebPage"));
    assert.ok(graph.find((n) => n["@type"] === "BreadcrumbList"));
    const faq = graph.find((n) => n["@type"] === "FAQPage");
    assert.ok(faq?.mainEntity.length >= 2, `${p} FAQ`);
    for (const q of faq.mainEntity) assert.ok(html.includes(`<h3>${q.name}</h3>`), `${p}: ${q.name} shown on the page`);
  }
});

test("Dokploy alternatives: says who makes Freeploy, where each panel runs and what moving takes", () => {
  const html = page("alternatives/dokploy/index.html");
  const text = html.replace(/<[^>]+>/g, "");
  assert.match(text, /We make Freeploy/);
  assert.match(text, /checked December 25, 2026/);
  for (const tool of ["Freeploy", "Dokploy", "Coolify", "Dokku", "CapRover"]) {
    assert.match(html, new RegExp(`<tr><th scope="row">(<a href="#[a-z]+">)?${tool}(</a>)?</th>`), `${tool} in the table`);
  }
  assert.match(text, /With Freeploy, use an x86 server/);
  assert.match(text, /Start with one small app/);
  assert.match(html, /<h2 id="move">/);
  assert.match(html, /href="https:\/\/docs\.dokploy\.com\/docs\/core\/cloud"/);
  assert.match(page("guides/move-from-coolify/index.html"), /id="volumes"/);
  assert.ok(page("blog/what-is-a-self-hosted-paas/index.html").includes('href="/alternatives/dokploy/"'));
});

test("comparisons: Coolify Cloud prices follow its pricing page ($5 for 2 servers, $3 each after)", () => {
  const cloud = (n) => 5 + Math.max(0, n - 2) * 3;
  const html = page("coolify-cloud-alternative/index.html");
  for (const n of [2, 5, 10, 20]) {
    const dokploy = String(4.5 * n).replace(".5", ".50");
    assert.ok(html.includes(`<th scope="row">${n}</th><td class="win">$0</td><td>$${cloud(n)}</td><td>$${dokploy}</td>`), `${n} servers`);
  }
});

// Service guides: each names Coolify's template it ships, links it at the pinned commit,
// and the hub lists exactly the catalogue's 359 services.
const guides = ["n8n", "supabase", "appwrite", "ollama-open-webui", "umami", "uptime-kuma"];

test("services: guides link their Coolify template and the hub", () => {
  for (const g of guides) {
    const html = page(`services/${g}/index.html`);
    assert.match(html, /href="https:\/\/github\.com\/coollabsio\/coolify\/blob\/91b7e3e\/templates\/compose\/[a-z0-9-]+\.yaml"/, `${g} template link`);
    assert.match(html, /not affiliated with or endorsed by coollabs/);
    assert.match(html, /href="\/services\/"/);
    assert.match(html, /<table class="days">/, `${g} container table`);
  }
  const hub = page("services/index.html");
  assert.equal(hub.match(/<li><(?:a href="\/services\/[a-z0-9-]+\/"><)?strong>/g)?.length, 359, "hub lists 359 services");
  for (const g of guides) assert.ok(hub.includes(`href="/services/${g}/"`), `hub links ${g}`);
  assert.doesNotMatch(hub, /<strong>plausible<\/strong>/, "disabled templates stay out");
  for (const p of ["index.html", "blog/index.html", ...comparisons]) assert.match(page(p), /href="\/services\/"/, `${p} links the hub`);
});

test("guides: each framework guide names a creatable source and links the hub", () => {
  for (const g of ["deploy-nextjs", "deploy-laravel", "deploy-docker-compose"]) {
    const html = page(`guides/${g}/index.html`);
    assert.match(html, /Public Git Repository/, `${g} names the source`);
    assert.doesNotMatch(html, /GitLab App|Gitea/, `${g} offers only sources that can be created`);
    assert.match(html, /not affiliated with or endorsed by coollabs/);
    assert.ok(page("guides/index.html").includes(`href="/guides/${g}/"`), `hub links ${g}`);
  }
});

test("guides: troubleshooting pages cite Coolify's docs and are listed on the hub", () => {
  for (const [g, doc] of [
    ["coolify-502-bad-gateway", "troubleshoot/applications/bad-gateway"],
    ["coolify-server-crash-during-build", "troubleshoot/server/crash-during-build"],
    ["coolify-too-many-redirects-cloudflare", "troubleshoot/applications/too-many-redirects"],
    ["coolify-server-requirements", "get-started/installation"],
  ]) {
    const html = page(`guides/${g}/index.html`);
    assert.ok(html.includes(`https://coolify.io/docs/${doc}`), `${g} cites Coolify's docs`);
    assert.match(html, /not affiliated with or endorsed by coollabs/);
    assert.ok(page("guides/index.html").includes(`href="/guides/${g}/"`), `hub links ${g}`);
  }
  assert.match(page("guides/coolify-server-requirements/index.html"), /2 CPU cores, 2 GB RAM and 10 GB/);
});

// Paid yearly, Coolify lists $4 a month with 2 servers and $2.70 for each extra one:
// 20% off the base price, but only 10% off extra servers.
const cloudYearly = (n) => Math.round((4 + Math.max(0, n - 2) * 2.7) * 12 * 100) / 100;

test("comparisons: Coolify Cloud's yearly prices follow its pricing page ($4 for 2 servers, $2.70 each after)", () => {
  const html = page("coolify-cloud-alternative/index.html");
  for (const n of [2, 5, 10, 20]) {
    const year = (5 + Math.max(0, n - 2) * 3) * 12;
    const fmt = (x) => (Number.isInteger(x) ? `$${x}` : `$${x.toFixed(2)}`);
    assert.ok(html.includes(`<th scope="row">${n}</th><td>${fmt(year)} a year</td><td>${fmt(cloudYearly(n))} a year</td>`), `${n} servers yearly`);
  }
});

// Search snippets: titles and descriptions fit what search results show, and
// every indexable page carries the tags a shared link is drawn from.
const unescape = (s) => s.replace(/&amp;/g, "&").replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");

test("SEO: titles are at most 60 characters and descriptions at most 158", () => {
  for (const p of Object.keys(indexable)) {
    const html = page(p);
    const title = unescape(html.match(/<title>([^<]*)<\/title>/)[1]);
    const description = unescape(html.match(/<meta name="description" content="([^"]*)">/)[1]);
    assert.ok(title.length <= 60, `${p} title is ${title.length} characters`);
    assert.ok(description.length <= 158, `${p} description is ${description.length} characters`);
  }
});

test("SEO: every indexable page has Open Graph and Twitter tags", () => {
  for (const [p, url] of Object.entries(indexable)) {
    const html = page(p);
    assert.ok(html.includes(`<meta property="og:url" content="${url}">`), `${p} og:url`);
    for (const tag of ["og:title", "og:description", "og:image", "og:type"]) {
      assert.match(html, new RegExp(`<meta property="${tag}" content="[^"]+">`), `${p} ${tag}`);
    }
    assert.match(html, /<meta name="twitter:card" content="summary_large_image">/, `${p} twitter:card`);
  }
});

test("llms.txt names the product, its limits and the main pages, all in the sitemap", () => {
  const txt = page("llms.txt");
  assert.match(txt, /^# Freeploy\n\n> /);
  assert.match(txt, /up to 2 teams, with up to 20 servers in each team/);
  assert.match(txt, /not affiliated with or endorsed by coollabs/);
  const sitemap = page("sitemap.xml");
  for (const [, url] of txt.matchAll(/\]\((https:\/\/freeploy\.io\/[^)]*)\)/g)) {
    assert.ok(sitemap.includes(`<loc>${url}</loc>`), `${url} is in the sitemap`);
  }
});

test("home page explains how it works, what it deploys, and answers questions in its FAQ data", () => {
  const html = page("index.html");
  for (const id of ["how", "cost", "run", "deploy", "fit", "source", "faq"]) assert.match(html, new RegExp(`<section class="[^"]+" id="${id}"`), id);
  const text = html.replace(/<(script|style|head)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ");
  const words = text.split(/\s+/).filter(Boolean).length;
  assert.ok(words >= 600, `home page has ${words} words`);
  const graph = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])["@graph"];
  const faq = graph.find((n) => n["@type"] === "FAQPage");
  assert.ok(faq.mainEntity.length >= 4);
  for (const q of faq.mainEntity) assert.ok(html.includes(`<h3>${q.name}</h3>`), `home FAQ: ${q.name}`);
  for (const a of articles) assert.ok(html.includes(`href="/${a.replace("index.html", "")}"`), `home links ${a}`);
});

// Articles: listed on the blog, linked from the comparisons, sourced, and clear that Freeploy isn't coollabs.
const articles = [
  "blog/deploy-app-to-your-own-vps-free/index.html",
  "blog/coolify-cloud-vs-self-hosted/index.html",
  "blog/what-is-a-self-hosted-paas/index.html",
];

test("articles: BlogPosting and FAQ data that match the page, sources and the credit", () => {
  const list = page("blog/index.html");
  const blog = JSON.parse(list.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  for (const p of articles) {
    const html = page(p);
    const href = `/${p.replace("index.html", "")}`;
    const graph = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])["@graph"];
    const post = graph.find((n) => n["@type"] === "BlogPosting");
    assert.equal(post.url, `https://freeploy.io${href}`);
    assert.match(post.datePublished, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(html.includes(`<h1>${post.headline}</h1>`), `${p} headline is the h1`);
    assert.ok(graph.find((n) => n["@type"] === "BreadcrumbList"));
    for (const q of graph.find((n) => n["@type"] === "FAQPage").mainEntity) {
      assert.ok(html.includes(`<h3>${q.name}</h3>`), `${p}: ${q.name} shown on the page`);
    }
    assert.match(html, /<h2>Sources<\/h2>/);
    assert.match(html, /not affiliated with or endorsed by coollabs/);
    assert.match(html.replace(/<[^>]+>/g, ""), /2 teams.{0,15}20 servers/, `${p} states the limits`);
    assert.match(html, /src="\/session\.js"/);
    assert.ok(list.includes(`href="${href}"`), `blog lists ${p}`);
    assert.ok(blog.blogPost.some((b) => b.url === post.url), `blog data lists ${p}`);
    const words = html.split("<h2>Sources</h2>")[0].replace(/<(script|style|head)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ").split(/\s+/).filter(Boolean).length;
    assert.ok(words >= 900 && words <= 1900, `${p} has ${words} words`);
  }
  for (const p of comparisons) {
    assert.ok(articles.some((a) => page(p).includes(`href="/${a.replace("index.html", "")}"`)), `${p} links an article`);
  }
});

test("articles: Coolify Cloud prices follow its pricing page ($5 for 2 servers, $3 each after; yearly $4 and $2.70)", () => {
  const html = page("blog/coolify-cloud-vs-self-hosted/index.html");
  const fmt = (x) => (Number.isInteger(x) ? `$${x}` : `$${x.toFixed(2)}`);
  for (const n of [2, 3, 5, 10, 20]) {
    const month = 5 + Math.max(0, n - 2) * 3;
    const row = `<tr><th scope="row">${n}</th><td>$${month}</td><td>$${month * 12}</td><td>${fmt(cloudYearly(n))}</td></tr>`;
    assert.ok(html.includes(row), `${n} servers`);
  }
  assert.match(html, /href="https:\/\/coolify\.io\/pricing"/);
  assert.match(html, /href="https:\/\/coolify\.io\/docs\/core\/selfhosted-cloud-comparison"/);
});

test("Coolify pricing: totals add up from the server prices on the page, which are dated and sourced", () => {
  const html = page("blog/coolify-cloud-vs-self-hosted/index.html");
  const [panel, app] = [18, 24];
  const fee = (n) => 5 + Math.max(0, n - 2) * 3;
  assert.ok(html.includes(`<td>DigitalOcean</td><td>2 vCPU, 2 GB RAM, 60 GB disk</td><td>$${panel}</td>`));
  assert.ok(html.includes(`<td>DigitalOcean</td><td>2 vCPU, 4 GB RAM, 80 GB disk</td><td>$${app}</td>`));
  assert.ok(html.includes(`<th scope="row">1, shared with the panel</th><td>$${app}</td><td>$${app + fee(1)}</td><td>$${app}</td>`));
  for (const n of [1, 5, 7, 10]) {
    const row = `<th scope="row">${n}${n === 1 ? ", panel kept apart" : ""}</th><td>$${n * app + panel}</td><td>$${n * app + fee(n)}</td><td>$${n * app}</td>`;
    assert.ok(html.includes(row), `${n} servers: ${row}`);
  }
  assert.ok(fee(6) < panel && fee(7) > panel, "Cloud's fee passes the panel server's price at 7 servers");
  assert.match(html, /read on January 1, 2027/);
  assert.match(html, /href="https:\/\/www\.digitalocean\.com\/pricing\/droplets"/);
  assert.match(html, /href="https:\/\/coollabs\.io\/refund-policy\/"/);
});

test("guides: the move from Coolify says what was tested, how to go back, and is linked both ways", () => {
  const html = page("guides/move-from-coolify/index.html");
  const text = html.replace(/<[^>]+>/g, "");
  assert.match(text, /What we tested/);
  assert.match(text, /Do a test move before you move anything that matters/);
  assert.match(text, /How to go back/);
  assert.match(html, /coolify\.io\/docs\/applications\/operations\/migrate-between-instances/);
  const parsed = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  assert.equal(parsed[0]["@graph"].find((n) => n["@type"] === "FAQPage").mainEntity.length, 3);
  for (const p of ["alternatives/coolify/index.html", "compare/freeploy-vs-coolify/index.html"]) {
    assert.ok(page(p).includes('href="/guides/move-from-coolify/"'), `${p} links the guide`);
    assert.ok(html.includes(`href="/${p.replace("index.html", "")}"`), `the guide links ${p}`);
  }
  assert.ok(page("guides/index.html").includes('href="/guides/move-from-coolify/"'));
});

test("guides: free VPS says where its numbers come from, cites the providers, and is linked both ways", () => {
  const html = page("guides/free-vps-docker/index.html");
  const text = html.replace(/<[^>]+>/g, "");
  assert.match(text, /limits below are from Oracle's and Google's own pages/);
  assert.match(text, /Use an x86 server for an app you depend on/);
  assert.match(text, /How we measured/);
  assert.match(text, /checked December 25, 2026/);
  assert.match(html, /docs\.oracle\.com\/en-us\/iaas\/Content\/FreeTier\/freetier_topic-Always_Free_Resources\.htm/);
  assert.match(html, /docs\.cloud\.google\.com\/free\/docs\/free-cloud-features/);
  assert.match(html, /cloud\.google\.com\/vpc\/network-pricing/);
  assert.match(html, /not affiliated with or endorsed by coollabs/);
  const graph = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])["@graph"];
  const faq = graph.find((n) => n["@type"] === "FAQPage").mainEntity;
  assert.equal(faq.length, 3);
  for (const q of faq) assert.ok(html.includes(`<h3>${q.name}</h3>`), `${q.name} shown on the page`);
  for (const p of ["blog/deploy-app-to-your-own-vps-free/index.html", "guides/coolify-server-requirements/index.html", "guides/index.html"]) {
    assert.ok(page(p).includes('href="/guides/free-vps-docker/"'), `${p} links the guide`);
    assert.ok(html.includes(`href="/${p.replace("index.html", "")}"`), `the guide links ${p}`);
  }
});

// Sign-up: every post, guide and comparison offers the same button under its heading and again where it ends.
// Not here yet: services/ (written by a generator), and freeploy-vs-heroku, in its own pull request when this was written.
const noButtonYet = ["compare/freeploy-vs-heroku/index.html"];

test("sign-up: every post, guide and comparison has the button at the top and at the end", () => {
  const root = new URL("../public/", import.meta.url);
  const posts = readdirSync(root, { recursive: true })
    .map((p) => p.replaceAll("\\", "/"))
    .filter((p) => /^((blog|guides|alternatives|compare)\/[^/]+|coolify-cloud-alternative)\/index\.html$/.test(p) && !noButtonYet.includes(p));
  assert.ok(posts.length >= 21);
  const button = '<a class="btn btn-primary" href="https://app.freeploy.io/register" data-signed-in-text="Go to dashboard">Deploy your first app free</a>';
  for (const p of posts) {
    const html = page(p);
    const firstSection = html.indexOf("<h2");
    const [top, end, more] = [...html.matchAll(new RegExp(button, "g"))].map((m) => m.index);
    assert.ok(top > html.indexOf("<h1") && top < firstSection, `${p}: a button under the heading`);
    assert.ok(end > firstSection && more === undefined, `${p}: one more where it ends`);
    assert.match(html, /<div class="start">\s*<p>[^\n]*for hobby use, up to 2 teams with 20 servers in each/, `${p}: the limits beside the button`);
  }
});
