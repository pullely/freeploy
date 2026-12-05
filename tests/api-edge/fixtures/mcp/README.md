# Coolify's MCP list goldens (freeploy-mcp-server MC2)

What coollabsio/coolify@91b7e3e's own `/mcp` answers to the list methods. `src/mcp-goldens.test.ts` compares
Freeploy's `/mcp` with them.

| File | What it is |
|---|---|
| `cases.json` | The fixture: one team with the MCP server on, its owner, and five tokens (`read`; `read`, `read:sensitive`; `root`; `read`, `write`; `read`, `deploy`). Also the requests: `tools/list` for each token, and for `read` and `root` with a GitHub App (the GitHub API tools' `shouldRegister()`); `prompts/list`; `resources/list`; and `resources/templates/list`. |
| `emit.php` | Sends each request as a JSON-RPC POST to `/mcp` through Coolify's HTTP kernel, with every middleware of `routes/ai.php`, and prints the answers. A paged list is followed through its `nextCursor`. Nothing in it is a port. |
| `goldens.json` | Its output: for each case, every page's status, content type and body exactly as Coolify wrote it. Never edited by hand. |

## Making the goldens

1. Check out Coolify at 91b7e3e509dee1eb5cee7c41fe151be03b03092e.
2. Run `composer install --no-dev --no-scripts`. PHP 8.3 works with `--ignore-platform-reqs`.
3. Create a `.env` with an `APP_KEY`.
4. Make a PostgreSQL database. Migrate it once with `php artisan migrate:fresh --force`: Coolify's boot reads `instance_settings`.
5. Run:

```bash
DB_HOST=… DB_PORT=… DB_DATABASE=… DB_USERNAME=… DB_PASSWORD=… php emit.php <coolify root> cases.json > goldens.json
```

## The comparison

- **Tools:** for `tools/list`, the tools Freeploy serves (api-edge's `edgeTools()`) must be exactly the golden's tools of those names, in the golden's order. Each entry must match as JSON text, so key order counts too. A tool that a later milestone ports is left out of the comparison until Freeploy serves it.
- **Prompts and resources:** compared whole.
