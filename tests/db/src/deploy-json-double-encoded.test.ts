// DP-131: the json parameters of the Workers' Postgres client and migration 760. postgres.js serialized a json or jsonb
// parameter with JSON.stringify(), so the JSON text callers pass was stored as a JSON string on stage (a server's
// proxy read as {}); the client now sends JSON text as it is, and migration 760 turns the values stored that way back
// into their JSON — every org's, a second time without change.
import type { PGlite } from "@electric-sql/pglite";
import { PG_JSON_TYPES, serializeJsonParam } from "@saas/db/hyperdrive";
import { deployDatabase, migrationSql } from "./deploy-schema.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

describe("the json parameters of the Postgres client", () => {
  it("sends JSON text as it is and encodes any other value once", () => {
    expect(serializeJsonParam('{"type":"TRAEFIK"}')).toBe('{"type":"TRAEFIK"}');
    expect(serializeJsonParam({ type: "TRAEFIK" })).toBe('{"type":"TRAEFIK"}');
    expect(serializeJsonParam([1, "a"])).toBe('[1,"a"]');
    expect(serializeJsonParam(true)).toBe("true");
  });

  it("is postgres.js's serializer for json (114) and jsonb (3802), which it parses as before", () => {
    expect(PG_JSON_TYPES.json.to).toBe(114);
    expect(PG_JSON_TYPES.json.from).toEqual([114, 3802]);
    expect(PG_JSON_TYPES.json.serialize).toBe(serializeJsonParam);
    expect(PG_JSON_TYPES.json.parse('{"a":1}')).toEqual({ a: 1 });
  });
});

describe("migration 760", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = await deployDatabase();
    await db.exec(`SELECT set_config('deploy.platform_admin', 'on', false)`);
    for (const [org, n] of [[A, 1], [B, 2]] as const) {
      await db.query(`INSERT INTO deploy.private_keys (uuid, name, private_key, org_id) VALUES ($1, 'k', 'x', $2)`, [`key${n}`, org]);
    }
    const insert = (uuid: string, org: string, n: number, proxy: string) =>
      db.query(`INSERT INTO deploy.servers (uuid, name, ip, "user", port, private_key_id, proxy, org_id) VALUES ($1, $1, $2, 'root', 22, (SELECT id FROM deploy.private_keys WHERE uuid = $3), $4::json, $5)`, [uuid, `10.0.0.${uuid.length}${n}`, `key${n}`, proxy, org]);
    // Stored encoded twice, as the Workers wrote them: a JSON string holding the object.
    await insert("twice-a", A, 1, JSON.stringify(JSON.stringify({ type: "TRAEFIK", status: "running", redirect_enabled: true })));
    await insert("twice-b", B, 2, JSON.stringify(JSON.stringify({ type: "CADDY", status: "exited" })));
    // Right, and a JSON string that is not an object: left alone.
    await insert("right", A, 1, JSON.stringify({ type: "TRAEFIK" }));
    await insert("scalar", A, 1, JSON.stringify("just text"));
    await db.exec(`SELECT set_config('deploy.platform_admin', '', false)`);
  }, 120_000);
  afterAll(async () => db?.close());

  const proxies = async () => {
    await db.exec(`SELECT set_config('deploy.platform_admin', 'on', false)`);
    const r = await db.query<{ uuid: string; proxy: unknown; kind: string }>(`SELECT uuid, proxy, json_typeof(proxy) AS kind FROM deploy.servers ORDER BY uuid`);
    await db.exec(`SELECT set_config('deploy.platform_admin', '', false)`);
    return r.rows;
  };

  it("turns every org's twice-encoded objects back into JSON, leaves the rest, and changes nothing a second time", async () => {
    await db.exec(migrationSql("760_deploy_json_double_encoded"));
    const after = await proxies();
    expect(after).toEqual([
      { uuid: "right", proxy: { type: "TRAEFIK" }, kind: "object" },
      { uuid: "scalar", proxy: "just text", kind: "string" },
      { uuid: "twice-a", proxy: { type: "TRAEFIK", status: "running", redirect_enabled: true }, kind: "object" },
      { uuid: "twice-b", proxy: { type: "CADDY", status: "exited" }, kind: "object" },
    ]);
    await db.exec(migrationSql("760_deploy_json_double_encoded"));
    expect(await proxies()).toEqual(after);
  });
});
