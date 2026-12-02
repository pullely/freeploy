// The rows the Compose parser of a Docker Compose application reads and writes (DP-136), against a real Postgres: the
// application's Compose columns and settings, its variables (production and preview, the columns the parser sets),
// its volumes and file mounts — each function of @saas/db/deploy inside withOrg(), and row-level security keeping
// each org's rows to itself. The same statements were run against the local Postgres 16 with the migrations applied.
import type { PGlite } from "@electric-sql/pglite";
import {
  withOrg,
  insertPrivateKey,
  insertServer,
  insertProject,
  insertDockerImageApplication,
  listServerDestinations,
  findApplicationComposeRow,
  updateApplicationComposeColumns,
  listApplicationComposeVariables,
  updateApplicationComposeVariable,
  insertApplicationComposeVariable,
  listApplicationComposeVolumes,
  updateApplicationComposeVolume,
  insertApplicationComposeVolume,
  listApplicationComposeFiles,
  updateApplicationComposeFile,
  insertApplicationComposeFile,
  deleteApplicationComposeFiles,
  findDeploymentBuild,
  findDeploymentApplicationById,
  APPLICATION_WEBHOOK_SECRET_COLUMNS,
  type NewDockerImageApplication,
} from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { deployDatabase, executor } from "./deploy-schema.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

let db: PGlite;
let ex: TransactionalSqlExecutor;
let appId = 0;

const secrets = (tag: string) => Object.fromEntries(APPLICATION_WEBHOOK_SECRET_COLUMNS.map((c) => [c, `fp1:${tag}:${c}`])) as NewDockerImageApplication["webhookSecrets"];

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
  appId = await withOrg(ex, A, async (tx) => {
    const key = await insertPrivateKey(tx, { orgId: A, uuid: "keya", name: "key", description: null, privateKey: "fp1:fake", fingerprint: null });
    const server = await insertServer(tx, {
      orgId: A, uuid: "srva", name: "server-a", description: null, ip: "203.0.113.10", user: "root", port: 22, privateKeyId: key.id,
      proxy: { type: "TRAEFIK" }, serverRole: "both", imageScanEnabled: false, defaultDestinationUuid: "dsta",
    });
    const destination = (await listServerDestinations(tx, server.id))[0]!;
    const { environment } = await insertProject(tx, { orgId: A, uuid: "prja", name: "project-a", description: null, productionEnvironmentUuid: "enva" });
    const app = await insertDockerImageApplication(tx, {
      orgId: A, uuid: "appcompose00000000000001", name: "compose", fqdn: null, domainPortOverrides: null, dockerRegistryImageName: "nginx", dockerRegistryImageTag: "1.27",
      environmentId: environment.id, destinationId: destination.id, destinationType: "standalone", webhookSecrets: secrets("a"),
    });
    await tx.execute("UPDATE deploy.applications SET build_pack = 'dockercompose' WHERE id = $1", [app.id]);
    return Number(app.id);
  });
}, 120_000);
afterAll(async () => db?.close());

describe("the Compose parser's rows of an application", () => {
  it("reads the application with its settings, and writes the Compose columns it changed", async () => {
    await withOrg(ex, A, async (tx) => {
      const row = await findApplicationComposeRow(tx, appId);
      expect(row).toMatchObject({ uuid: "appcompose00000000000001", build_pack: "dockercompose", compose_parsing_version: "5", docker_compose_location: "/docker-compose.yaml", docker_compose_raw: null, is_container_label_escape_enabled: true, include_coolify_default_variables: true });
      expect(await updateApplicationComposeColumns(tx, appId, { docker_compose_raw: "services:\n  web:\n    image: nginx\n", docker_compose: "services: {}\n", docker_compose_domains: '{"web":{"domain":"http:\\/\\/web.example.com"}}', fqdn: null, domain_port_overrides: JSON.stringify({ "https://a.example.com": 8080 }) })).toBe(true);
      const after = await findApplicationComposeRow(tx, appId);
      expect(after).toMatchObject({ docker_compose_raw: "services:\n  web:\n    image: nginx\n", docker_compose: "services: {}\n", docker_compose_domains: '{"web":{"domain":"http:\\/\\/web.example.com"}}' });
      const overrides = typeof after!.domain_port_overrides === "string" ? JSON.parse(after!.domain_port_overrides) : after!.domain_port_overrides;
      expect(overrides).toEqual({ "https://a.example.com": 8080 });
      // What a deployment reads of it: the Compose columns of its build, the server's wildcard domain.
      expect(await findDeploymentBuild(tx, appId)).toMatchObject({ docker_compose_location: "/docker-compose.yaml", docker_compose_custom_start_command: null, docker_compose_custom_build_command: null, is_raw_compose_deployment_enabled: false });
      expect((await findDeploymentApplicationById(tx, appId))?.server_wildcard_domain).toBeNull();
    });
  });

  it("inserts the variables it made without an order, and saves the columns it changed", async () => {
    await withOrg(ex, A, async (tx) => {
      const base = { orgId: A, isRequired: false, isShared: false, isLiteral: false, isMultiline: false, isRuntime: true, isBuildtime: true, isShownOnce: false, comment: null, version: "4.7.6" };
      const id = await insertApplicationComposeVariable(tx, appId, { ...base, uuid: "var0000000000000000000001", key: "SERVICE_URL_WEB", value: "fp1:ciphertext", isPreview: false });
      await insertApplicationComposeVariable(tx, appId, { ...base, uuid: "var0000000000000000000002", key: "SERVICE_URL_WEB", value: "fp1:ciphertext", isPreview: true });
      expect(await updateApplicationComposeVariable(tx, appId, id, { value: null, is_required: true, preserve_compose_null: false })).toBe(true);
      const rows = await listApplicationComposeVariables(tx, appId);
      expect(rows.map((r) => ({ key: r.key, value: r.value, order: r.order, is_preview: r.is_preview, is_required: r.is_required, preserve_compose_null: r.preserve_compose_null, version: r.version }))).toEqual([
        { key: "SERVICE_URL_WEB", value: null, order: null, is_preview: false, is_required: true, preserve_compose_null: false, version: "4.7.6" },
        { key: "SERVICE_URL_WEB", value: "fp1:ciphertext", order: null, is_preview: true, is_required: false, preserve_compose_null: false, version: "4.7.6" },
      ]);
    });
  });

  it("inserts and updates its volumes and file mounts, and deletes the mounts it let go", async () => {
    await withOrg(ex, A, async (tx) => {
      const volume = await insertApplicationComposeVolume(tx, A, appId, "vol0000000000000000000001", "appcompose00000000000001_data", "/data");
      expect(await updateApplicationComposeVolume(tx, appId, volume, "/var/data")).toBe(true);
      expect((await listApplicationComposeVolumes(tx, appId)).map((v) => [v.name, v.mount_path, v.ignores_compose_driver_options])).toEqual([["appcompose00000000000001_data", "/var/data", false]]);
      const file = await insertApplicationComposeFile(tx, A, appId, "fil0000000000000000000001", { fsPath: "/data/coolify/applications/appcompose00000000000001/conf", variableFsPath: null, mountPath: "/conf", content: null, isDirectory: true });
      expect(await updateApplicationComposeFile(tx, appId, file, { fsPath: "/data/coolify/applications/appcompose00000000000001/conf.json", variableFsPath: "/srv/conf.json", mountPath: "/conf", content: "fp1:content", isDirectory: false })).toBe(true);
      const listed = async () => (await listApplicationComposeFiles(tx, appId)).map((f) => ({ fs_path: f.fs_path, variable_fs_path: f.variable_fs_path, content: f.content, is_directory: f.is_directory, is_host_file: f.is_host_file, has_backups: f.has_backups, is_based_on_git: f.is_based_on_git }));
      expect(await listed()).toEqual([
        { fs_path: "/data/coolify/applications/appcompose00000000000001/conf.json", variable_fs_path: "/srv/conf.json", content: "fp1:content", is_directory: false, is_host_file: false, has_backups: false, is_based_on_git: false },
      ]);
      // DP-203: a preserved repository's file is a file of the repository; an update without the flag keeps it.
      const values = { fsPath: "/data/coolify/applications/appcompose00000000000001/conf.json", variableFsPath: null, mountPath: "/conf", content: null, isDirectory: false };
      expect(await updateApplicationComposeFile(tx, appId, file, { ...values, isBasedOnGit: true })).toBe(true);
      expect(await updateApplicationComposeFile(tx, appId, file, values)).toBe(true);
      expect((await listed()).map((f) => f.is_based_on_git)).toEqual([true]);
      expect(await deleteApplicationComposeFiles(tx, appId, [file])).toBe(1);
      expect(await listApplicationComposeFiles(tx, appId)).toEqual([]);
    });
  });

  it("another org sees and changes nothing of it", async () => {
    await withOrg(ex, B, async (tx) => {
      expect(await findApplicationComposeRow(tx, appId)).toBeNull();
      expect(await listApplicationComposeVariables(tx, appId)).toEqual([]);
      expect(await listApplicationComposeVolumes(tx, appId)).toEqual([]);
      expect(await updateApplicationComposeColumns(tx, appId, { docker_compose: "x" })).toBe(false);
      expect(await updateApplicationComposeVolume(tx, appId, 1, "/x")).toBe(false);
    });
  });
});
