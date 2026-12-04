// DP-326: backup downloads through the org's "file download" S3 storage (s3-storages/file-downloads.ts) against Coolify's
// FileDownloadStorageService, PrepareFileDownloadJob and PreparesBackupDownloads (91b7e3e): the host commands
// (buildHostFileSizeCommand(), buildHostFileUploadCommand()), the presigned PUT with its signed Content-Disposition and
// the 15-minute GET link, the bucket checks of saveFileDownloadStorageSetting() (anonymous listing refused, the
// auto-delete lifecycle rule added beside the bucket's other rules), and the download closures that use it.
import {
  FILE_DOWNLOAD_MESSAGES,
  FILE_DOWNLOAD_PREFIX,
  ensureBucketIsPrivate,
  ensureLifecycleRule,
  fileDownloadUploadUrl,
  hostFileSizeCommand,
  hostFileUploadCommand,
  lifecycleWithDownloadRule,
  prepareBackupDownloadLink,
  type DownloadRemote,
} from "@deploy-core-worker/s3-storages/file-downloads";
import { downloadBackup, type BackupDownloadDeps } from "@deploy-core-worker/databases/backup-download";
import { downloadVolumeBackup, type VolumeBackupFileDeps } from "@deploy-core-worker/volume-backups/files";
import type { S3Http } from "@deploy-core-worker/s3-storages/connection";
import { md5 } from "@deploy-core-worker/helpers/docker";

const NOW = new Date("2026-12-04T10:00:00Z");
const S3 = { name: "Downloads", endpoint: "https://s3.example.com", bucket: "dl-bucket", region: "eu-central-1", key: "AKIADL", secret: "dl-secret", usePathStyleEndpoint: true };
const FILE = "/data/coolify/backups/databases/team-x/pg-uuid/pg-dump-postgres-1763633472.dmp";

describe("FileDownloadStorageService's commands and links", () => {
  it("reads the host file's size and PUTs it with curl and the signed headers", () => {
    expect(hostFileSizeCommand(FILE)).toBe(`sh -c 'if [ -f '\\''${FILE}'\\'' ]; then stat -L -c %s '\\''${FILE}'\\''; fi'`);
    expect(hostFileUploadCommand(FILE, "https://s3.example.com/dl-bucket/k?X-Amz-Signature=abc", { "Content-Disposition": 'attachment; filename="a.dmp"' })).toBe(
      `sh -c 'curl -fsS --retry 2 -H '\\''Content-Disposition: attachment; filename="a.dmp"'\\'' -T '\\''${FILE}'\\'' '\\''https://s3.example.com/dl-bucket/k?X-Amz-Signature=abc'\\'''`,
    );
    expect(() => hostFileSizeCommand("/data/x; rm -rf /")).toThrow();
  });

  it("presigns the PUT for one hour with its Content-Disposition signed", async () => {
    const upload = await fileDownloadUploadUrl(S3, `${FILE_DOWNLOAD_PREFIX}abc`, "pg dump.dmp", NOW);
    expect(upload.headers).toEqual({ "Content-Disposition": "attachment; filename=\"pg_dump.dmp\"; filename*=UTF-8''pg%20dump.dmp" });
    expect(upload.url).toMatch(
      /^https:\/\/s3\.example\.com\/dl-bucket\/coolify-file-downloads\/abc\?X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIADL%2F20261204%2Feu-central-1%2Fs3%2Faws4_request&X-Amz-Date=20261204T100000Z&X-Amz-SignedHeaders=content-disposition%3Bhost&X-Amz-Expires=3600&X-Amz-Signature=[0-9a-f]{64}$/,
    );
  });
});

describe("saveFileDownloadStorageSetting()'s checks", () => {
  it("refuses a bucket anonymous users can list, and one it cannot reach", async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const answer = (status: number): S3Http => async (url, init) => (seen.push({ url, auth: init.headers.authorization }), { status, headers: new Headers(), body: "" });
    await expect(ensureBucketIsPrivate(S3, answer(200))).rejects.toThrow(FILE_DOWNLOAD_MESSAGES.listable("dl-bucket"));
    expect(seen[0]).toEqual({ url: "https://s3.example.com/dl-bucket/?list-type=2&max-keys=1&prefix=coolify-file-downloads%2F", auth: undefined });
    await expect(ensureBucketIsPrivate(S3, answer(403))).resolves.toBeUndefined();
    await expect(ensureBucketIsPrivate(S3, async () => Promise.reject(new Error("getaddrinfo ENOTFOUND")))).rejects.toThrow('Could not connect to "Downloads". Check the endpoint. Your servers and browsers must reach it too. Error: getaddrinfo ENOTFOUND');
  });

  it("adds the auto-delete rule and keeps the bucket's other rules; Content-MD5 of the body", async () => {
    const other = "<Rule><ID>logs</ID><Filter><Prefix>logs/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>30</Days></Expiration></Rule>";
    const stale = "<Rule><ID>coolify-file-downloads</ID><Filter><Prefix>x/</Prefix></Filter><Status>Disabled</Status><Expiration><Days>9</Days></Expiration></Rule>";
    const body = lifecycleWithDownloadRule(`<?xml version="1.0"?><LifecycleConfiguration>${other}${stale}</LifecycleConfiguration>`);
    expect(body).toBe(
      `<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${other}<Rule><ID>coolify-file-downloads</ID><Filter><Prefix>coolify-file-downloads/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>`,
    );

    const requests: Array<{ method: string; url: string; headers: Record<string, string>; body?: string | undefined }> = [];
    const http: S3Http = async (url, init) => {
      requests.push({ method: init.method, url, headers: init.headers, body: init.body });
      if (init.method === "GET") return { status: 404, headers: new Headers({ "content-type": "application/xml" }), body: "<Error><Code>NoSuchLifecycleConfiguration</Code><Message>The lifecycle configuration does not exist</Message></Error>" };
      return { status: 200, headers: new Headers(), body: "" };
    };
    await ensureLifecycleRule(S3, http, () => NOW);
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET https://s3.example.com/dl-bucket/?lifecycle", "PUT https://s3.example.com/dl-bucket/?lifecycle"]);
    const put = requests[1]!;
    expect(put.body).toBe(lifecycleWithDownloadRule(null));
    expect(put.headers["content-md5"]).toBe(Buffer.from(md5(put.body!), "hex").toString("base64"));
    expect(put.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIADL\/20261204\/eu-central-1\/s3\/aws4_request, SignedHeaders=content-md5;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);

    const refused: S3Http = async () => ({ status: 403, headers: new Headers({ "content-type": "application/xml" }), body: "<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>" });
    await expect(ensureLifecycleRule(S3, refused, () => NOW)).rejects.toThrow(/^Could not add the auto-delete lifecycle rule to bucket "dl-bucket"\. The S3 provider must support lifecycle rules, and the key must be allowed to change them\. Error: [\s\S]*Access Denied/);
  });
});

describe("prepareBackupDownload() through the download storage", () => {
  function server(size: string, failUpload = false) {
    const commands: string[] = [];
    const remote: DownloadRemote = async (batch) => {
      commands.push(...batch);
      if (batch[0]!.includes("stat -L")) return { output: size };
      if (failUpload) throw new Error("curl: (22) The requested URL returned error: 403 https://s3.example.com/secret-link");
      return { output: "" };
    };
    return { commands, remote };
  }

  it("uploads the file from the server and answers a 15-minute link; streams without a storage, a file or above 5 GiB", async () => {
    const s = server("2048");
    const link = await prepareBackupDownloadLink(S3, s.remote, FILE, () => NOW);
    expect(link).toMatch(/^https:\/\/s3\.example\.com\/dl-bucket\/coolify-file-downloads\/[a-z0-9]{48}\?X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&.*X-Amz-SignedHeaders=host&X-Amz-Expires=900&X-Amz-Signature=[0-9a-f]{64}$/);
    expect(s.commands[0]).toBe(hostFileSizeCommand(FILE));
    expect(s.commands[1]).toContain(`sh -c 'curl -fsS --retry 2 -H '\\''Content-Disposition: attachment; filename="pg-dump-postgres-1763633472.dmp"; filename*=UTF-8`);
    expect(s.commands[1]).toContain(` -T '\\''${FILE}'\\'' '\\''https://s3.example.com/dl-bucket/coolify-file-downloads/`);
    expect(await prepareBackupDownloadLink(null, s.remote, FILE)).toBeNull();
    expect(await prepareBackupDownloadLink(S3, server("").remote, FILE)).toBeNull();
    expect(await prepareBackupDownloadLink(S3, server(String(5 * 1024 ** 3 + 1)).remote, FILE)).toBeNull();
  });

  it("answers PrepareFileDownloadJob's message when the upload fails, without the link or the endpoint", async () => {
    await expect(prepareBackupDownloadLink(S3, server("10", true).remote, FILE)).rejects.toThrow(FILE_DOWNLOAD_MESSAGES.failed);
  });

  it("the database and volume download closures answer the link first, and the failure's message", async () => {
    const execution = { id: "1", uuid: "x", filename: FILE, local_storage_deleted: false };
    const dbDeps: BackupDownloadDeps = {
      orgId: "org",
      secret: undefined,
      inOrg: async (fn) => fn({ execute: async () => ({ rows: [execution] }) } as never),
      server: async () => ({ uuid: "srv", conn: { host: "10.0.0.5", port: 22, user: "root", privateKey: "k", hostKey: "" } }),
      download: async () => {
        throw new Error("no stream expected");
      },
      downloadStorageLink: async (_server, path) => `https://link/${path.split("/").pop()}`,
    };
    const schedule = { id: "1", s3_storage_id: null, save_s3: false, disable_local_backup: false };
    expect(await downloadBackup(dbDeps, schedule, "x")).toEqual({ kind: "redirect", url: "https://link/pg-dump-postgres-1763633472.dmp" });
    expect(await downloadBackup({ ...dbDeps, downloadStorageLink: async () => Promise.reject(new Error(FILE_DOWNLOAD_MESSAGES.failed)) }, schedule, "x")).toEqual({ kind: "error", status: 500, message: FILE_DOWNLOAD_MESSAGES.failed });

    const volDeps: VolumeBackupFileDeps = {
      orgId: "org",
      secret: undefined,
      inOrg: async () => {
        throw new Error("no database read expected");
      },
      server: async () => ({ remote: async () => ({ output: null }), download: async () => Promise.reject(new Error("no stream expected")) }),
      downloadStorageLink: async () => "https://link/volume",
    };
    expect(await downloadVolumeBackup(volDeps, { id: "1", filename: "/data/coolify/backups/volumes/v.tar.gz", local_storage_deleted: false, s3_storage_id: null })).toEqual({ kind: "redirect", url: "https://link/volume" });
    // Without a download storage the archive streams, as before.
    const streamed = await downloadVolumeBackup(
      { ...volDeps, downloadStorageLink: async () => null, server: async () => ({ remote: async () => ({ output: null }), download: async () => ({ body: new Response("tar").body!, size: 3 }) }) },
      { id: "1", filename: "/data/coolify/backups/volumes/v.tar.gz", local_storage_deleted: false, s3_storage_id: null },
    );
    expect(streamed.kind).toBe("file");
  });
});
