// DP-167: an S3 endpoint with a path, moved with curl and a presigned URL — held to what Coolify's own PHP does
// (fixtures/s3/curl-transfer-goldens.json, emitted by fixtures/s3/curl-transfer-emit.php).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prepareCurlDownload, prepareCurlUpload, presignedObjectUrl, usesCurlTransfer } from "@deploy-core-worker/s3-storages/curl-transfer";
import { deleteObjectRequest } from "@deploy-core-worker/s3-storages/objects";

interface Transfer {
  case: string;
  direction: "upload" | "download";
  endpoint: string;
  usePathStyleEndpoint: boolean;
  skipTlsVerification: boolean;
  nonRoot: boolean;
  key: string;
  path: string;
  container: string;
  command: string;
  processes: Array<{ script: string; stdin: string }>;
}

const GOLDENS = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "s3", "curl-transfer-goldens.json"), "utf8")) as { now: string; usesCurlTransfer: Record<string, boolean>; transfers: Transfer[] };
const NOW = new Date(GOLDENS.now);

/** Coolify's `resolve` line pins the endpoint to the addresses its validation resolved; a Worker cannot (a departure). */
const withoutResolve = (config: string): string => config.replace(/^resolve = "[^"\n]*"\n/m, "");

describe("S3Storage's curl transfer, against Coolify's", () => {
  it.each(Object.entries(GOLDENS.usesCurlTransfer))("usesCurlTransfer(%j) is %s", (endpoint, expected) => {
    expect(usesCurlTransfer("s3", endpoint)).toBe(expected);
  });

  it("only an S3 storage uses it", () => {
    expect(usesCurlTransfer("sftp", "sftp://host/backups")).toBe(false);
    expect(usesCurlTransfer(null, "https://abc.supabase.co/storage/v1/s3")).toBe(true);
  });

  it.each(GOLDENS.transfers.map((t) => [`${t.case} ${t.direction}`, t] as const))("%s: the config written on stdin and the transfer", async (_name, t) => {
    const storage = { endpoint: t.endpoint, bucket: "freeploy-backups", region: "eu-central-1", key: "AKIAEXAMPLEKEY", secret: "s3cr3tS3cr3tS3cr3t", usePathStyleEndpoint: t.usePathStyleEndpoint, skipTlsVerification: t.skipTlsVerification };
    const transfer = t.direction === "upload" ? await prepareCurlUpload(storage, t.container, t.path, t.key, NOW, t.nonRoot) : await prepareCurlDownload(storage, t.container, t.key, t.path, NOW, t.nonRoot);
    expect(t.processes).toHaveLength(1);
    expect(transfer.write.command).toBe(t.processes[0]!.script);
    expect(transfer.write.stdin).toBe(withoutResolve(t.processes[0]!.stdin));
    expect(transfer.command).toBe(t.command);
  });

  it("the presigned URL holds no secret, and the endpoint's path stays encoded once", async () => {
    const c = { endpoint: "https://storage.example.com:8443/a/b%20c", bucket: "b", region: "r", key: "AK", secret: "SECRET-VALUE", usePathStyleEndpoint: true };
    const url = await presignedObjectUrl(c, "GET", "x y.dmp", NOW);
    expect(url).not.toContain("SECRET-VALUE");
    expect(url.startsWith("https://storage.example.com:8443/a/b%20c/b/x%20y.dmp?")).toBe(true);
  });

  it("an IP endpoint is addressed path-style, as the SDK's endpoint rules do", () => {
    expect(deleteObjectRequest({ endpoint: "http://93.184.216.34:9000/minio/", bucket: "bkt", region: "r", key: "k", secret: "s", usePathStyleEndpoint: false }, "/f.dmp").url).toBe("http://93.184.216.34:9000/minio/bkt/f.dmp");
    expect(deleteObjectRequest({ endpoint: "https://s3.example.com", bucket: "bkt", region: "r", key: "k", secret: "s", usePathStyleEndpoint: false }, "f.dmp").url).toBe("https://bkt.s3.example.com/f.dmp");
  });
});
