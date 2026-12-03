// DP-246: the Freeploy GitHub App's sources (960_deploy_platform_github_sources) against a real Postgres: a connection
// mirrored as a deploy.github_apps row with its link, the lookups by row and by connection, relinking, the installation
// cleared, the Sources page's platform flag (listed first), and row-level security keeping each org's links to itself.
import type { PGlite } from "@electric-sql/pglite";
import {
  withOrg,
  insertGithubApp,
  findGithubAppById,
  listSourcesPage,
  listRegisteredGithubApps,
  insertPlatformGithubApp,
  findPlatformGithubSource,
  findPlatformGithubSourceByConnection,
  listPlatformGithubSources,
  linkPlatformGithubSource,
  updatePlatformGithubApp,
  clearPlatformGithubInstallation,
  type PlatformGithubAppFacts,
} from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { deployDatabase, executor, sqlState } from "./deploy-schema.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const CONN_A = "33333333-3333-4333-8333-333333333333";
const CONN_A2 = "44444444-4444-4444-8444-444444444444";
const CONN_B = "55555555-5555-4555-8555-555555555555";

const facts = (over: Partial<PlatformGithubAppFacts> = {}): PlatformGithubAppFacts => ({
  name: "Freeploy GitHub App (acme)",
  organization: "acme",
  apiUrl: "https://api.github.com",
  htmlUrl: "https://github.com",
  appId: 4242,
  installationId: 9912345,
  installationAccount: "acme",
  contents: "read",
  metadata: "read",
  pullRequests: "write",
  administration: null,
  deployments: "write",
  organizationSelfHostedRunners: null,
  actions: "read",
  ...over,
});

let db: PGlite;
let ex: TransactionalSqlExecutor;

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
}, 120_000);
afterAll(async () => db?.close());

describe("deploy.platform_github_sources", () => {
  it("mirrors a connection as a GitHub App row with its link, found by row and by connection", async () => {
    const row = await withOrg(ex, A, (tx) => insertPlatformGithubApp(tx, A, "fpgha", CONN_A, facts()));
    expect(row).toMatchObject({ uuid: "fpgha", name: "Freeploy GitHub App (acme)", organization: "acme", app_id: 4242, installation_id: 9912345, installation_account: "acme", is_public: false, is_system_wide: false, private_key_id: null, webhook_secret: null, client_secret: null, deployments: "write", pull_requests: "write", contents: "read", custom_user: "git", custom_port: 22 });
    expect(await withOrg(ex, A, (tx) => findPlatformGithubSource(tx, row.id))).toEqual({ org_id: A, github_app_id: expect.anything(), integration_connection_id: CONN_A });
    expect((await withOrg(ex, A, (tx) => findPlatformGithubSourceByConnection(tx, CONN_A)))!.github_app_id).toEqual(row.id);
    expect(await withOrg(ex, A, (tx) => listPlatformGithubSources(tx))).toHaveLength(1);
    // The repository picker lists it (app_id set), as it lists a team's registered App.
    expect((await withOrg(ex, A, (tx) => listRegisteredGithubApps(tx))).map((a) => a.uuid)).toEqual(["fpgha"]);
  });

  it("keeps each org's links to itself", async () => {
    await withOrg(ex, B, (tx) => insertPlatformGithubApp(tx, B, "fpghb", CONN_B, facts({ installationId: 1111, installationAccount: "beta", organization: null })));
    expect(await withOrg(ex, B, (tx) => findPlatformGithubSourceByConnection(tx, CONN_A))).toBeNull();
    expect((await withOrg(ex, B, (tx) => listPlatformGithubSources(tx))).map((l) => l.integration_connection_id)).toEqual([CONN_B]);
    // Another org cannot link a row to itself.
    const aRow = (await withOrg(ex, A, (tx) => findPlatformGithubSourceByConnection(tx, CONN_A)))!.github_app_id;
    expect(await sqlState(() => withOrg(ex, B, (tx) => linkPlatformGithubSource(tx, A, aRow, CONN_B)))).toBe("42501");
  });

  it("a connection backs one source of its org", async () => {
    const other = await withOrg(ex, A, (tx) => insertGithubApp(tx, { orgId: A, uuid: "own", name: "own-app", organization: null, apiUrl: "https://api.github.com", htmlUrl: "https://github.com", customUser: "git", customPort: 22, isSystemWide: false }));
    expect(await sqlState(() => withOrg(ex, A, (tx) => linkPlatformGithubSource(tx, A, other.id, CONN_A)))).toBe("23505");
  });

  it("relinks a source to a new connection, updates its facts only when they change, and clears its installation", async () => {
    const link = (await withOrg(ex, A, (tx) => findPlatformGithubSourceByConnection(tx, CONN_A)))!;
    await withOrg(ex, A, (tx) => linkPlatformGithubSource(tx, A, link.github_app_id, CONN_A2));
    expect(await withOrg(ex, A, (tx) => findPlatformGithubSourceByConnection(tx, CONN_A))).toBeNull();
    expect((await withOrg(ex, A, (tx) => findPlatformGithubSource(tx, link.github_app_id)))!.integration_connection_id).toBe(CONN_A2);
    await withOrg(ex, A, (tx) => updatePlatformGithubApp(tx, link.github_app_id, facts({ installationId: 2222, deployments: null })));
    expect(await withOrg(ex, A, (tx) => findGithubAppById(tx, link.github_app_id))).toMatchObject({ installation_id: 2222, deployments: null });
    await withOrg(ex, A, (tx) => clearPlatformGithubInstallation(tx, link.github_app_id));
    expect(await withOrg(ex, A, (tx) => findGithubAppById(tx, link.github_app_id))).toMatchObject({ installation_id: null, app_id: 4242 });
    await withOrg(ex, A, (tx) => updatePlatformGithubApp(tx, link.github_app_id, facts()));
  });

  it("the Sources page flags the platform source and lists it first", async () => {
    const rows = await withOrg(ex, A, (tx) => listSourcesPage(tx));
    expect(rows.map((r) => [r.uuid, r.platform, r.connected, r.registered])).toEqual([
      ["fpgha", true, true, true],
      ["own", false, false, false],
    ]);
  });
});
