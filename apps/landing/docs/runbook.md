# landing — runbook

- **Change copy:** edit `public/*.html`, open a PR; a merge to `main` deploys
  stage then prod. The smoke checks the home page and `/privacy/`.
- **Legal text:** `public/privacy/index.html` and `public/terms/index.html`.
  Update "Last updated" when the text changes.
- **Preview:** `pnpm --filter @saas/landing build && pnpm --filter @saas/landing exec wrangler dev`.
