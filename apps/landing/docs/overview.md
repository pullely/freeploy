# landing

The public landing page at **freeploy.io** (prod), with `/privacy/` and
`/terms/`. It says what Freeploy is: an edge-native rewrite of Coolify in
TypeScript, built because a server that runs only to host a control panel
doesn't make sense when the edge can run one at very low cost. Sign-in buttons
go to the console at app.freeploy.io.

Copy rules (Jan 1, 2027): the managed version is for hobby use, at no charge,
up to 2 teams with 20 servers in each; anyone can deploy it to their own
Cloudflare and Supabase. Always state the limit, and never promise that the
managed version stays free for good. `test/pages.test.mjs` checks both, and the
20 must match `SERVER_LIMIT` in `apps/deploy-core-worker`.

The Google OAuth consent screen links to `/privacy/` and `/terms/`, so keep
both pages published.

Tone: the pages sell Freeploy. They don't call it new, early or unfinished, and
don't tell readers to pick something else. They also don't claim what we can't
back, like customer numbers or years in production. The limits of the managed
version, price sources with the date they were read, "We make Freeploy" on
comparisons, and "not affiliated with coollabs" stay. The same test looks for
the phrases we took out.

The home page has a working model of the console. It is drawn in the page with
sample data, says so in its top bar, and sends nothing anywhere. Keep its
labels the same as the real console's. The cost section compares one team's
monthly bill with Coolify Cloud's; the prices come from coolify.io/pricing.

For search (Dec 20, 2026): the home page also says how Freeploy works, what
it deploys, and answers common questions (with `FAQPage` data);
`/llms.txt` lists the main pages for AI search tools; and the blog has three
articles: `/blog/deploy-app-to-your-own-vps-free/`,
`/blog/coolify-cloud-vs-self-hosted/` and `/blog/what-is-a-self-hosted-paas/`.
Every indexable page keeps its title to 60 characters and its description to
158, and `test/pages.test.mjs` checks both. Prices quoted from other
providers' pages carry the date they were read; re-check them when you edit.

Every post, guide and comparison carries the sign-up button twice: in the
`.start` block under its heading, with the managed version's limits beside it, and
where the article ends. The same test checks it.
