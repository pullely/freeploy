# landing — architecture

- `public/` holds plain HTML and one stylesheet; `scripts/build.mjs` copies it
  to `dist/`, which wrangler uploads as Workers Static Assets.
- `worker/index.ts` runs first on every request and only redirects
  `www.<host>` to the apex; everything else is served from `ASSETS`
  (`html_handling: auto-trailing-slash`, `not_found_handling: 404-page`).
- One Worker per environment (`freeploy-landing-{dev,stage,prod}`).
  `infra/terraform/cloudflare-domain` attaches `LANDING_CUSTOM_DOMAINS`
  (prod: `freeploy.io,www.freeploy.io`) to the prod Worker.
