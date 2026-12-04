// DP-313: rclone for SFTP, FTPS and WebDAV storages (s3-storages/rclone.ts) against Coolify's RcloneTransfer and
// S3Storage (91b7e3e): the obscured password is the one `rclone reveal` reads (rclone's own obscure_test.go vectors),
// the config lines, the remote path below the storage's directory, and the cleanup after a failed upload
// (tests/Unit/RcloneTransferTest.php's command, word for word).
import { pickHostKey, rcloneConfig, rcloneObscure, rclonePartialCleanupCommands, rcloneRemotePath, serverEndpoint, splitServerEndpoint, type RcloneRemote } from "@deploy-core-worker/s3-storages/rclone";
import { deleteRcloneFiles, rcloneDeleteFileCommand, rcloneEmptyDirectoryCommands, rcloneStorageFileSize, streamRcloneCopy } from "@deploy-core-worker/s3-storages/rclone-storage";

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

  // DP-325: rclone 1.75.2's sftp backend has `host_keys` (backend/sftp/sftp.go: "Comma-separated list of "algo
  // base64-key" entries"), and reads `key_pem` on one line with \n for each line break (S3Storage::rcloneConfig()).
  it("logs an SFTP storage in with its private key as key_pem, without the password", async () => {
    const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\r\nb3BlbnNzaC1rZXktdjE=\r\nAAAA\r\n-----END OPENSSH PRIVATE KEY-----\r\n";
    expect(await rcloneConfig({ type: "sftp", endpoint: "sftp://h", key: "u1", secret: "", sftpHostKey: "ssh-ed25519 AAAAkey", privateKeyPem: pem }, iv("a"))).toBe(
      "[storage]\ntype = sftp\nhost = h\nport = 22\nshell_type = none\nhost_keys = ssh-ed25519 AAAAkey\nuser = u1\nkey_pem = -----BEGIN OPENSSH PRIVATE KEY-----\\nb3BlbnNzaC1rZXktdjE=\\nAAAA\\n-----END OPENSSH PRIVATE KEY-----\n",
    );
    // Only SFTP logs in with a key.
    expect(await rcloneConfig({ type: "ftps", endpoint: "ftps://h", key: "u1", secret: "potato", sftpHostKey: null, privateKeyPem: pem }, iv("a"))).toContain("pass = YWFhYWFhYWFhYWFhYWFhYXMaGgIlEQ\n");
  });

  it("deletes a backup's copies as deleteBackupsFromFileStorage() does: a missing file counts, then the directories left empty", async () => {
    const s = { type: "sftp" as const, endpoint: "sftp://h/backups", key: "u", secret: "p", sftpHostKey: "ssh-ed25519 AAAAkey" };
    expect(rcloneDeleteFileCommand(s, "c1", "/data/coolify/backups/db/x.dmp")).toBe(
      `docker exec 'c1' sh -c 'rclone --config /tmp/rclone.conf --contimeout 15s deletefile '\\''storage:/backups/data/coolify/backups/db/x.dmp'\\''; rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 3 ] || [ "$rc" -eq 4 ]'`,
    );
    const dirs = rcloneEmptyDirectoryCommands(s, "c1", ["/data/coolify/backups/db/x.dmp", "/data/coolify/backups/db/y.dmp"]);
    expect(dirs).toHaveLength(1);
    expect(dirs[0]).toContain("rmdir '\\''storage:/backups/data/coolify/backups/db'\\'' 2>/dev/null && ");
    expect(dirs[0]).toContain("rmdir '\\''storage:/backups/data'\\'' 2>/dev/null || true");
    expect(dirs[0]).not.toContain("'\\''storage:/backups'\\''");
    expect(rcloneEmptyDirectoryCommands({ type: "webdav", endpoint: "https://h/dav" }, "c1", ["/x.dmp"])).toEqual([]);

    const batches: string[][] = [];
    const remote: RcloneRemote = async (commands) => {
      batches.push(commands);
      return { output: "" };
    };
    await deleteRcloneFiles(remote, s, ["/data/coolify/backups/db/x.dmp"], "c1");
    const flat = batches.flat();
    expect(flat[0]).toBe("docker rm -f 'c1' >/dev/null 2>&1 || true");
    expect(flat[1]).toMatch(/^docker run -d --rm --name 'c1' --label coolify\.type=rclone --entrypoint sleep '.+' 900 >\/dev\/null$/);
    expect(flat[2]).toMatch(/^echo '[A-Za-z0-9+/=]+' \| base64 -d \| docker exec -i 'c1' sh -c 'umask 077 && cat > \/tmp\/rclone\.conf'$/);
    expect(flat[3]).toBe(rcloneDeleteFileCommand(s, "c1", "/data/coolify/backups/db/x.dmp"));
    expect(flat.at(-1)).toBe("docker rm -f 'c1' >/dev/null 2>&1 || true");

    const failing: RcloneRemote = async (commands, throwError) => {
      if (throwError && commands[0]!.includes("deletefile")) throw new Error("permission denied");
      return { output: "" };
    };
    await expect(deleteRcloneFiles(failing, { ...s, type: "webdav", endpoint: "https://h/dav" }, ["/x.dmp"], "c2")).rejects.toThrow("One or more backup files could not be deleted from the WebDAV storage.");
  });

  // DP-338: streamedDownload() of an SFTP, FTPS or WebDAV copy, brought to the server with rclone and streamed from there.
  it("streams a copy through the server, and deletes the temporary file when the stream ends", async () => {
    const s = { type: "webdav" as const, endpoint: "https://dav.example.com/remote.php", key: "u", secret: "p", sftpHostKey: null };
    const commands: string[] = [];
    const remote: RcloneRemote = async (batch) => {
      commands.push(...batch);
      return { output: batch[0]!.includes("'lsf' '--format' 's'") ? "4\n" : "" };
    };
    const asked: string[] = [];
    const file = await streamRcloneCopy(remote, async (path) => (asked.push(path), { body: new Response("dump").body!, size: 4 }), s, "/data/coolify/backups/x.dmp", "abc");
    expect(asked).toEqual(["/tmp/freeploy-backup-download-abc"]);
    expect(commands).toContain("docker exec 'rclone-download-abc' rclone --config /tmp/rclone.conf --contimeout 15s 'copyto' 'storage:data/coolify/backups/x.dmp' '/tmp/download'");
    expect(commands).toContain("docker cp 'rclone-download-abc:/tmp/download' '/tmp/freeploy-backup-download-abc'");
    expect(commands.at(-1)).toBe("docker rm -f 'rclone-download-abc' >/dev/null 2>&1 || true");
    expect(commands).not.toContain("rm -f '/tmp/freeploy-backup-download-abc'");
    expect([file!.size, await new Response(file!.body).text()]).toEqual([4, "dump"]);
    expect(commands.at(-1)).toBe("rm -f '/tmp/freeploy-backup-download-abc'");
  });

  it("gives way (null) when the storage has no such file, and reads a file's size", async () => {
    const s = { type: "ftps" as const, endpoint: "ftps://h/backups", key: "u", secret: "p", sftpHostKey: null };
    const commands: string[] = [];
    const missing: RcloneRemote = async (batch) => (commands.push(...batch), { output: batch[0]!.includes("'lsf'") ? null : "" });
    expect(await streamRcloneCopy(missing, async () => Promise.reject(new Error("no download expected")), s, "/x.dmp", "def")).toBeNull();
    expect(commands.some((c) => c.includes("copyto"))).toBe(false);
    expect(commands).toContain("docker rm -f 'rclone-download-def' >/dev/null 2>&1 || true");
    const sized: RcloneRemote = async (batch) => ({ output: batch[0]!.includes("'lsf' '--format' 's' 'storage:/backups/x.dmp'") ? "123\n" : "" });
    expect(await rcloneStorageFileSize(sized, s, "/x.dmp", "c3")).toBe(123);
    expect(await rcloneStorageFileSize(missing, s, "/x.dmp", "c4")).toBeNull();
  });

  it("pins the preferred host key ssh-keyscan reads", () => {
    expect(pickHostKey("# h:22 SSH-2.0\nh ssh-rsa AAAArsa\nh ecdsa-sha2-nistp256 AAAAec\nh ssh-ed25519 AAAAed\n")).toBe("ssh-ed25519 AAAAed");
    expect(pickHostKey("h ssh-rsa AAAArsa\n")).toBe("ssh-rsa AAAArsa");
    expect(pickHostKey("")).toBeNull();
  });
});
