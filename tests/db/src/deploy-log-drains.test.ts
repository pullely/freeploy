// DP-179: StartLogDrain's rows against a real Postgres with the deploy schema at head: a server's log drain columns, the
// destination networks of its services that connect to them (each once, soft-deleted services left out), and the
// enabled flags — each confined to the org.
import type { PGlite } from "@electric-sql/pglite";
import { withOrg, insertPrivateKey, insertServer, insertProject, insertParsedService, listServerDestinations, findLogDrainServer, listLogDrainServiceNetworks, setLogDrainFlags } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { deployDatabase, executor } from "./deploy-schema.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

let db: PGlite;
let ex: TransactionalSqlExecutor;
let serverId = "";

function service(tag: string, environmentId: string | number, server: string | number, destinationId: string | number, connect: boolean) {
  return {
    orgId: A, uuid: `svc${tag}`, name: `svc-${tag}`, environmentId, serverId: server, destinationId, destinationType: "standalone",
    dockerComposeRaw: "services:\n  web:\n    image: nginx\n", dockerCompose: "services:\n  web:\n    image: nginx\n", connectToDockerNetwork: connect, serviceType: null,
    composeParsingVersion: "5", isContainerLabelEscapeEnabled: true, includeCoolifyDefaultVariables: true,
    applications: [], databases: [], variables: [], persistentVolumes: [], fileVolumes: [],
  } as never;
}

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
  await withOrg(ex, A, async (tx) => {
    const key = await insertPrivateKey(tx, { orgId: A, uuid: "keya", name: "key", description: null, privateKey: "fp1:fake", fingerprint: null });
    const server = await insertServer(tx, {
      orgId: A, uuid: "srva", name: "server-a", description: null, ip: "203.0.113.10", user: "root", port: 22, privateKeyId: key.id,
      proxy: { type: "TRAEFIK" }, serverRole: "both", imageScanEnabled: false, defaultDestinationUuid: "dsta",
    });
    serverId = String(server.id);
    const destination = (await listServerDestinations(tx, server.id))[0]!;
    const { environment } = await insertProject(tx, { orgId: A, uuid: "prja", name: "project-a", description: null, productionEnvironmentUuid: "enva" });
    await insertParsedService(tx, service("1", environment.id, server.id, destination.id, true));
    await insertParsedService(tx, service("2", environment.id, server.id, destination.id, true));
    await insertParsedService(tx, service("3", environment.id, server.id, destination.id, false));
    await insertParsedService(tx, service("4", environment.id, server.id, destination.id, true));
    await tx.execute("UPDATE deploy.services SET deleted_at = now() WHERE uuid = 'svc4'");
    await tx.execute("UPDATE deploy.standalone_dockers SET network = 'net-a' WHERE id = $1", [destination.id]);
  });
});

afterAll(async () => {
  await db.close();
});

describe("StartLogDrain's rows", () => {
  it("the networks of the services that connect to them, each once", async () => {
    expect(await withOrg(ex, A, (tx) => listLogDrainServiceNetworks(tx, serverId))).toEqual(["net-a"]);
    expect(await withOrg(ex, B, (tx) => listLogDrainServiceNetworks(tx, serverId))).toEqual([]);
  });

  it("the log drain columns and the flags, in the org only", async () => {
    await withOrg(ex, A, (tx) => setLogDrainFlags(tx, serverId, { is_logdrain_newrelic_enabled: false, is_logdrain_axiom_enabled: true, is_logdrain_custom_enabled: false, is_logdrain_cloudwatch_enabled: false }));
    expect(await withOrg(ex, A, (tx) => findLogDrainServer(tx, serverId))).toMatchObject({ uuid: "srva", name: "server-a", is_logdrain_axiom_enabled: true, is_logdrain_newrelic_enabled: false, logdrain_axiom_domain: "us-east-1.aws.edge.axiom.co" });
    expect(await withOrg(ex, B, (tx) => findLogDrainServer(tx, serverId))).toBeNull();
  });
});
