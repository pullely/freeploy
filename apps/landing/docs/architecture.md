# landing — architecture

- `public/` holds plain HTML and one stylesheet; `scripts/build.mjs` copies it
  to `dist/`, which wrangler uploads as Workers Static Assets.
- Three small scripts, no framework: `home.js` runs the console model, the cost
  switch and the service search on the home page; `menu.js` opens the menu on
  narrow screens; `session.js` turns "Sign in" into "Dashboard" for people who
  are signed in. Without JavaScript the home page shows a console screenshot.
- The header and footer are repeated in each HTML file. Change them in all of
  them; `test/pages.test.mjs` checks their links.
- Fonts (Inter, Geist Mono) are served from `public/fonts`, and the Lucide
  icons are inline SVG. Licenses are in `THIRD_PARTY_NOTICES.md`.
- `worker/index.ts` runs first on every request and only redirects
  `www.<host>` to the apex; everything else is served from `ASSETS`
  (`html_handling: auto-trailing-slash`, `not_found_handling: 404-page`).
- One Worker per environment (`freeploy-landing-{dev,stage,prod}`).
  `infra/terraform/cloudflare-domain` attaches `LANDING_CUSTOM_DOMAINS`
  (prod: `freeploy.io,www.freeploy.io`) to the prod Worker.
