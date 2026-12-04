// DP-313: rclone for SFTP, FTPS and WebDAV storages (s3-storages/rclone.ts) against Coolify's RcloneTransfer and
// S3Storage (91b7e3e): the obscured password is the one `rclone reveal` reads (rclone's own obscure_test.go vectors),
// the config lines, the remote path below the storage's directory, and the cleanup after a failed upload
// (tests/Unit/RcloneTransferTest.php's command, word for word).
import { pickHostKey, rcloneConfig, rcloneObscure, rclonePartialCleanupCommands, rcloneRemotePath, serverEndpoint, splitServerEndpoint } from "@deploy-core-worker/s3-storages/rclone";

const iv = (ch: string) => new Uint8Array(16).fill(ch.charCodeAt(0));

describe("rclone for SFTP, FTPS and WebDAV storages", () => {
  it("obscures a password as `rclone obscure` does", async () => {
    expect(await rcloneObscure("", iv("a"))).toBe("YWFhYWFhYWFhYWFhYWFhYQ");
    expect(await rcloneObscure("potato", iv("a"))).toBe("YWFhYWFhYWFhYWFhYWFhYXMaGgIlEQ");
    expect(await rcloneObscure("potato", iv("b"))).toBe("YmJiYmJiYmJiYmJiYmJiYp3gcEWbAw");
  });

  it("writes S3Storage::rcloneConfig()'s lines for each type", async () => {
    const base = { key: "u1", secret: "potato", sftpHostKey: "ssh-ed25519 AAAAkey" };
    expect(await rcloneConfig({ ...base, type: "sftp", endpoint: "sftp://[2001:db8::1]:2222/backups" }, iv("a"))).toBe(
      "[storage]\ntype = sftp\nhost = 2001:db8::1\nport = 2222\nshell_type = none\nhost_keys = ssh-ed25519 AAAAkey\nuser = u1\npass = YWFhYWFhYWFhYWFhYWFhYXMaGgIlEQ\n",
    );
    expect(await rcloneConfig({ ...base, type: "ftps", endpoint: "ftps://files.example.com" }, iv("a"))).toBe(
      "[storage]\ntype = ftp\nhost = files.example.com\nport = 21\nexplicit_tls = true\nuser = u1\npass = YWFhYWFhYWFhYWFhYWFhYXMaGgIlEQ\n",
    );
    expect(await rcloneConfig({ ...base, type: "webdav", endpoint: "https://dav.example.com/remote.php/dav" }, iv("a"))).toBe(
      "[storage]\ntype = webdav\nurl = https://dav.example.com/remote.php/dav\nvendor = other\nuser = u1\npass = YWFhYWFhYWFhYWFhYWFhYXMaGgIlEQ\n",
    );
    await expect(rcloneConfig({ ...base, type: "sftp", endpoint: "sftp://h", sftpHostKey: null })).rejects.toThrow("The SFTP host key of this storage is not saved yet. Validate the connection in the storage settings to save it.");
    await expect(rcloneConfig({ ...base, type: "ftps", endpoint: "ftps://h", key: "a\nb" })).rejects.toThrow("The storage user must not contain control characters.");
  });

  it("serverEndpoint() and splitServerEndpoint() round-trip the form's host, port and directory", () => {
    expect(serverEndpoint("sftp", " 2001:db8::1 ", "23", "/home//back ups/")).toBe("sftp://[2001:db8::1]:23/home/back%20ups");
    expect(splitServerEndpoint("sftp://[2001:db8::1]:23/home/back%20ups")).toEqual({ host: "2001:db8::1", port: "23", path: "home/back ups" });
    expect(serverEndpoint("ftps", "files.example.com")).toBe("ftps://files.example.com");
  });

  it("keeps the file's full path below the directory (SFTP, FTPS) or the URL (WebDAV)", () => {
    expect(rcloneRemotePath({ type: "sftp", endpoint: "sftp://h/backups" }, "/data/coolify/backups/x.dmp")).toBe("storage:/backups/data/coolify/backups/x.dmp");
    expect(rcloneRemotePath({ type: "ftps", endpoint: "ftps://h" }, "/data/x.dmp")).toBe("storage:data/x.dmp");
    expect(rcloneRemotePath({ type: "webdav", endpoint: "https://h/dav/backups" }, "/data/x.dmp")).toBe("storage:data/x.dmp");
  });

  it("deletes the partial files of a failed upload, and only of that file (RcloneTransferTest)", () => {
    expect(rclonePartialCleanupCommands({ type: "sftp", endpoint: "sftp://1.1.1.1/backups" }, "backup-of-x", "/data/coolify/backups/db/pg-[1].dmp")).toEqual([
      "docker exec 'backup-of-x' pkill -x rclone >/dev/null 2>&1 || true",
      "docker exec 'backup-of-x' rclone --config /tmp/rclone.conf --contimeout 15s 'delete' 'storage:/backups/data/coolify/backups/db' '--max-depth' '1' '--include' '/pg-\\[1\\].dmp.[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f].partial'",
    ]);
  });

  it("pins the preferred host key ssh-keyscan reads", () => {
    expect(pickHostKey("# h:22 SSH-2.0\nh ssh-rsa AAAArsa\nh ecdsa-sha2-nistp256 AAAAec\nh ssh-ed25519 AAAAed\n")).toBe("ssh-ed25519 AAAAed");
    expect(pickHostKey("h ssh-rsa AAAArsa\n")).toBe("ssh-rsa AAAArsa");
    expect(pickHostKey("")).toBeNull();
  });
});
