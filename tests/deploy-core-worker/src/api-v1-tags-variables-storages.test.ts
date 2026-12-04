// Coolify's /api/v1 continued (DP-81) — the team's tags and the tags of an application, a database and a service, the
// shared variables of a project and of an environment, and S3 storages —
// replayed against Coolify's real answers: fixtures/api/goldens.json, emitted by Coolify's PHP through its HTTP kernel on
// PostgreSQL (see fixtures/api/README.md). The fixture is made in Freeploy's own database (api-v1-database.ts), each
// request goes to deploy-core-worker's handler with the headers api-edge sends, and status and body are compared byte
// for byte after the masking both sides share; then the rows each write left. Each case is rolled back.
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import type { Env } from "@deploy-core-worker/env";
import { apiRows, withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import type { S3Http } from "@deploy-core-worker/s3-storages/connection";
import type { HostResolver } from "@deploy-core-worker/s3-storages/safe-url";
import type { RcloneRemote } from "@deploy-core-worker/s3-storages/rclone";
import { CASES, golden, maskedJson, type Case, type FixtureToken } from "./api-v1-goldens.js";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const env = { ENVIRONMENT: "test", DEPLOY_ENCRYPTION_KEY: TEST_KEK } as Env;
const T1 = 1;

const tokenOf = (key: string): FixtureToken => CASES.fixture.tokens.find((t) => t.key === key)!;
const roleOf = (userId: number) => CASES.fixture.users.find((u) => u.id === userId)!.teams.find((t) => t.team === T1)?.role ?? null;
const isAdmin = (userId: number) => ["owner", "admin"].includes(roleOf(userId) ?? "");
const userPublic = (id: number) => `usr_${String(id).padStart(32, "0")}`;
const caseNamed = (name: string) => CASES.cases.find((c) => c.name === name)!;

/** The request api-edge forwards for a fixture case. */
function forwarded(c: Case): Request {
  const t = tokenOf(c.token!);
  const headers = new Headers({
    [API_V1_HEADERS.org]: ORG_PUBLIC,
    [API_V1_HEADERS.user]: userPublic(t.user),
    [API_V1_HEADERS.abilities]: t.abilities.join(","),
    [API_V1_HEADERS.canReadSensitive]: (t.abilities.includes("root") || t.abilities.includes("read:sensitive")) && isAdmin(t.user) ? "1" : "0",
  });
  let body: string | undefined;
  if (c.raw !== undefined) {
    body = c.raw;
    headers.set("content-type", c.contentType ?? "application/json");
  } else if (c.body !== undefined) {
    body = JSON.stringify(c.body);
    headers.set("content-type", "application/json");
  }
  const [path, query] = c.path.slice("/api/v1".length).split("?");
  return new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}${query ? `?${query}` : ""}`, { method: c.method, headers, ...(body !== undefined && { body }) });
}

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

/** Host names as emit.php's SafeWebhookUrl::resolveHostsUsing() table resolves them (no DNS is asked). */
const resolve: HostResolver = async (host) => (host === "unresolvable.example" ? [] : host === "private.example" ? ["10.0.0.5"] : ["93.184.216.34"]);
/** No case of the goldens reaches an S3 endpoint; the one test that does gives its own exchange. */
let s3Http: S3Http = async (url) => {
  throw new Error(`no S3 request expected: ${url}`);
};
/** DP-325: the server an SFTP, FTPS or WebDAV storage's test runs on; none unless a test gives one. */
let rcloneServer: () => Promise<RcloneRemote | null> = async () => null;

/** The runners over the case's database, for team 1's org. */
function runners(db: TransactionalSqlExecutor, allow = true): Partial<ApiV1Runners> {
  return {
    sql: (_e, _o, fn) => withOrg(db, ORG_UUID[T1]!, fn),
    rows: (_e, _o, fn) => withOrg(db, ORG_UUID[T1]!, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
    allows: async () => allow,
    org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
    s3: { resolve, http: (url, init) => s3Http(url, init), sleep: async () => undefined, server: () => rcloneServer() },
  };
}

const query = (db: TransactionalSqlExecutor, sql: string) =>
  withOrg(db, ORG_UUID[T1]!, async (tx) => {
    await tx.execute("SET LOCAL search_path TO deploy");
    return (await tx.execute(sql)).rows;
  });

const send = async (c: Case, db: TransactionalSqlExecutor, allow = true) => {
  for (const sql of c.setup ?? []) await query(db, sql);
  const req = forwarded(c);
  const path = new URL(req.url).pathname.replace(`/v1/internal/api-v1/${ORG_PUBLIC}`, "");
  return handleApiV1(req, env, "req_test", { subjectId: userPublic(tokenOf(c.token!).user), subjectType: "user" }, ORG_UUID[T1]!, ORG_PUBLIC, path, runners(db, allow));
};

async function afterRows(db: TransactionalSqlExecutor, c: Case): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const [label, sql] of Object.entries(c.after ?? {})) out[label] = await query(db, sql);
  return out;
}

async function replay(c: Case, withAfter = false): Promise<{ status: number; body: string; after: unknown }> {
  return fixture.inCase(async (db) => {
    const res = await send(c, db);
    return { status: res.status, body: await res.text(), after: withAfter ? await afterRows(db, c) : undefined };
  });
}

/** The cases whose answer is the middleware's (tests/api-edge replays them). */
const MIDDLEWARE_ANSWERS = new Set(["tags: delete with a write token", "environment envs: list with a write-only token"]);
const GROUP = /^(tags|application tags|database tags|service tags|project envs|environment envs|s3 storages): /;
const OPERATION_CASES = CASES.cases.filter((c) => GROUP.test(c.name) && c.token && !MIDDLEWARE_ANSWERS.has(c.name));

// No departures left: DP-325 ported SFTP, FTPS and WebDAV storages, so "create an SFTP storage" answers and stores
// what Coolify does (it answered 501 before).

describe("the goldens of DP-81", () => {
  it("cover the operations ported", () => {
    expect(OPERATION_CASES.length).toBeGreaterThanOrEqual(60);
  });
});

describe("Freeploy answers as Coolify does (DP-81)", () => {
  it.each(OPERATION_CASES.map((c) => [c.name, c] as const))("%s", async (name, c) => {
    const g = golden(name);
    const got = await replay(c);
    if (g.body.json !== undefined && process.env.API_DIFF) {
      const [a, b] = [maskedJson(got.body), maskedJson(g.body.json)];
      let i = 0;
      while (i < a.length && a[i] === b[i]) i++;
      if (a !== b) console.warn(`${name} @${i}\nfreeploy: ${a.slice(Math.max(0, i - 160), i + 240)}\ncoolify:  ${b.slice(Math.max(0, i - 160), i + 240)}`);
    }
    expect(got.status).toBe(g.status);
    if (g.body.json !== undefined && !g.body.json.startsWith("{\n")) expect(maskedJson(got.body)).toBe(maskedJson(g.body.json));
    else expect(got.body).toBe(g.body.json ?? g.body.text);
  });
});

const AFTER_CASES = OPERATION_CASES.filter((c) => c.after);

describe("what a write leaves behind (DP-81)", () => {
  it("has the rows of every write", () => {
    expect(AFTER_CASES.length).toBeGreaterThanOrEqual(20);
  });

  it.each(AFTER_CASES.map((c) => [c.name, c] as const))("%s", async (name, c) => {
    const got = await replay(c, true);
    expect(got.after).toEqual(golden(name).after);
  });
});

describe("an S3 storage's connection test (DP-81)", () => {
  afterEach(() => {
    s3Http = async (url) => {
      throw new Error(`no S3 request expected: ${url}`);
    };
  });

  it("lists the bucket with the stored credentials, then saves the storage usable", async () => {
    const seen: string[] = [];
    s3Http = async (url, init) => {
      seen.push(`${init.method} ${url} ${init.headers.authorization?.split(",")[0] ?? ""}`);
      return { status: 200, headers: new Headers({ "content-type": "application/xml" }), body: '<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>parity-backups</Name><KeyCount>0</KeyCount></ListBucketResult>' };
    };
    const c = caseNamed("s3 storages: validate, an invalid bucket");
    const out = await fixture.inCase(async (db) => {
      const res = await send({ ...c, setup: ["update s3_storages set is_usable = false, unusable_email_sent = true where uuid = 's3paritystorage000000001'"] }, db);
      return [res.status, await res.text(), await query(db, "select is_usable, unusable_email_sent, use_path_style_endpoint from s3_storages where uuid = 's3paritystorage000000001'")];
    });
    expect(out).toEqual([200, '{"valid":true,"message":"S3 storage connection is valid."}', [{ is_usable: true, unusable_email_sent: false, use_path_style_endpoint: true }]]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^GET https:\/\/s3\.example\.com\/parity-backups\/\?.*list-type=2.* AWS4-HMAC-SHA256 Credential=AKIAPARITYKEY\/\d{8}\/us-east-1\/s3\/aws4_request$/);
  });
});

describe("SFTP, FTPS and WebDAV storages (DP-325)", () => {
  const createCase = () => caseNamed("s3 storages: create an SFTP storage");
  /** A request of the create case's token, without its after-rows. */
  const request = (method: string, path: string, body?: Record<string, unknown>): Case => {
    const base: Partial<Case> = { ...createCase() };
    delete base.after;
    return { ...base, method, path, body, setup: [] } as Case;
  };
  const storageRow = (db: TransactionalSqlExecutor, uuid: string) =>
    query(db, `select s.type, s.private_key_id, k.uuid as key_uuid, s.sftp_host_key, s.is_usable, s.endpoint from s3_storages s left join private_keys k on k.id = s.private_key_id where s.uuid = '${uuid}'`);

  afterEach(() => {
    rcloneServer = async () => null;
  });

  it("creates an SFTP storage that logs in with a private key of the team, and shows its private_key_uuid", async () => {
    const out = await fixture.inCase(async (db) => {
      const res = await send(request("POST", "/api/v1/s3-storages", { type: "sftp", name: "SFTP key box", endpoint: "sftp://files.example.com:2222/backups", key: "backup", private_key_uuid: "k2unusedprivatekey000002" }), db);
      const { uuid } = (await res.json()) as { uuid: string };
      const shown = await send(request("GET", `/api/v1/s3-storages/${uuid}`), db);
      return [res.status, await storageRow(db, uuid), shown.status, (await shown.json()) as Record<string, unknown>];
    });
    expect(out[0]).toBe(201);
    expect(out[1]).toEqual([{ type: "sftp", private_key_id: expect.anything(), key_uuid: "k2unusedprivatekey000002", sftp_host_key: null, is_usable: false, endpoint: "sftp://files.example.com:2222/backups" }]);
    expect(out[2]).toBe(200);
    expect(out[3]).toMatchObject({ type: "sftp", private_key_uuid: "k2unusedprivatekey000002", bucket: null, region: "us-east-1" });
    expect(out[3]).not.toHaveProperty("private_key_id");
  });

  it("refuses another team's key, a login without a password or a key, and a username with a quote", async () => {
    const out = await fixture.inCase(async (db) => {
      const answers: Array<[number, unknown]> = [];
      for (const body of [
        { type: "sftp", name: "Other key", endpoint: "sftp://files.example.com", key: "backup", private_key_uuid: "k3otherteamkey0000000003" },
        { type: "sftp", name: "No login", endpoint: "sftp://files.example.com", key: "backup" },
        { type: "ftps", name: "Quoted", endpoint: "ftps://files.example.com", key: 'ba"ckup', secret: "pw" },
        { type: "webdav", name: "Not https", endpoint: "sftp://files.example.com", key: "backup", secret: "pw", bucket: "nope" },
      ]) {
        const res = await send(request("POST", "/api/v1/s3-storages", body), db);
        answers.push([res.status, ((await res.json()) as { errors?: unknown }).errors]);
      }
      return answers;
    });
    expect(out.map(([status]) => status)).toEqual([422, 422, 422, 422]);
    expect(out[0]![1]).toEqual({ private_key_uuid: ["The selected private key uuid is invalid."] });
    expect(out[1]![1]).toEqual({ secret: ["The secret field is required when private key uuid is not present."] });
    expect(out[2]![1]).toEqual({ key: ["The key field format is invalid."] });
    expect(Object.keys(out[3]![1] as object).sort()).toEqual(["bucket", "endpoint"]);
  });

  it("switches an SFTP storage to its password and back, and forgets the host key on another host", async () => {
    const out = await fixture.inCase(async (db) => {
      const res = await send(request("POST", "/api/v1/s3-storages", { type: "sftp", name: "SFTP key box", endpoint: "sftp://files.example.com", key: "backup", private_key_uuid: "k2unusedprivatekey000002" }), db);
      const { uuid } = (await res.json()) as { uuid: string };
      await query(db, `update s3_storages set sftp_host_key = 'ssh-ed25519 AAAA', is_usable = true where uuid = '${uuid}'`);
      const noPassword = await send(request("PATCH", `/api/v1/s3-storages/${uuid}`, { private_key_uuid: null }), db);
      const toPassword = await send(request("PATCH", `/api/v1/s3-storages/${uuid}`, { secret: "pw", endpoint: "sftp://other.example.com" }), db);
      const afterPassword = await storageRow(db, uuid);
      const toKey = await send(request("PATCH", `/api/v1/s3-storages/${uuid}`, { private_key_uuid: "k1parityprivatekey000001" }), db);
      return [noPassword.status, await noPassword.text(), toPassword.status, afterPassword, toKey.status, await storageRow(db, uuid)];
    });
    expect(out[0]).toBe(422);
    expect(out[1]).toBe('{"message":"Validation failed.","errors":{"secret":["Send a password (secret) to log in without a private key."]}}');
    expect(out[2]).toBe(200);
    expect(out[3]).toEqual([{ type: "sftp", private_key_id: null, key_uuid: null, sftp_host_key: null, is_usable: false, endpoint: "sftp://other.example.com" }]);
    expect(out[4]).toBe(200);
    expect(out[5]).toEqual([expect.objectContaining({ key_uuid: "k1parityprivatekey000001" })]);
  });

  it("validates an SFTP storage with rclone on a server of the team: its private key as key_pem, the host key saved", async () => {
    const commands: string[] = [];
    rcloneServer = async () => async (batch) => {
      commands.push(...batch);
      return { output: batch[0]!.startsWith("ssh-keyscan") ? "files.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureHostKey" : "" };
    };
    const out = await fixture.inCase(async (db) => {
      const res = await send(request("POST", "/api/v1/s3-storages", { type: "sftp", name: "SFTP key box", endpoint: "sftp://files.example.com/backups", key: "backup", private_key_uuid: "k2unusedprivatekey000002" }), db);
      const { uuid } = (await res.json()) as { uuid: string };
      const validated = await send(request("POST", `/api/v1/s3-storages/${uuid}/validate`), db);
      return [validated.status, await validated.text(), await storageRow(db, uuid)];
    });
    expect(out[0]).toBe(200);
    expect(out[1]).toBe('{"valid":true,"message":"SFTP storage connection is valid."}');
    expect(out[2]).toEqual([expect.objectContaining({ sftp_host_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureHostKey", is_usable: true })]);
    const config = commands.find((c) => c.includes("cat > /tmp/rclone.conf"))!;
    const written = Buffer.from(/echo '([^']+)'/.exec(config)![1]!, "base64").toString();
    expect(written).toContain("host_keys = ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureHostKey\n");
    expect(written).toMatch(/^key_pem = -----BEGIN OPENSSH PRIVATE KEY-----\\n.+\\n-----END OPENSSH PRIVATE KEY-----$/m);
    expect(written).not.toMatch(/^pass = /m);
  });

  it("answers valid: false, and marks the storage unusable, without a server to test on", async () => {
    const out = await fixture.inCase(async (db) => {
      const res = await send(request("POST", "/api/v1/s3-storages", { type: "webdav", name: "DAV box", endpoint: "https://dav.example.com/remote.php", key: "backup", secret: "pw", is_usable: true }), db);
      const { uuid } = (await res.json()) as { uuid: string };
      const validated = await send(request("POST", `/api/v1/s3-storages/${uuid}/validate`), db);
      return [validated.status, await validated.text(), await storageRow(db, uuid)];
    });
    expect(out[0]).toBe(200);
    expect(JSON.parse(out[1] as string)).toEqual({ valid: false, message: "Testing an SFTP, FTPS or WebDAV storage runs on one of your servers. Add a server and validate its connection first." });
    expect(out[2]).toEqual([expect.objectContaining({ type: "webdav", is_usable: false })]);
  });
});

describe("authorization and the other team (DP-81)", () => {
  it("answers the exception handler's 403 (DP-93) when policy-worker denies the token's user, after the 404 of an unknown resource", async () => {
    const out = await fixture.inCase(async (db) => {
      const created = await send(caseNamed("tags: create"), db, false);
      const listed = await send(caseNamed("application tags: list"), db, false);
      const unknown = await send(caseNamed("application tags: list of unknown"), db, false);
      return [created.status, await created.text(), listed.status, unknown.status];
    });
    expect(out).toEqual([403, '{"message":"You are not authorized to perform this action.","error":"Unauthorized"}', 403, 404]);
  });

  it("never lists, renames or deletes another team's tag", async () => {
    const listed = await replay(caseNamed("tags: list"));
    expect(listed.body).not.toContain("t4otherteamtag0000000004");
    await fixture.inCase(async (db) => {
      await send(caseNamed("tags: update another team's"), db);
      await send(caseNamed("tags: delete another team's"), db);
      const theirs = await withOrg(db, ORG_UUID[2]!, async (tx) => (await tx.execute("SELECT name FROM deploy.tags")).rows);
      const pivot = await withOrg(db, ORG_UUID[2]!, async (tx) => (await tx.execute("SELECT tag_id FROM deploy.taggables")).rows);
      expect([theirs, pivot.length]).toEqual([[{ name: "theirs" }], 1]);
    });
  });
});
