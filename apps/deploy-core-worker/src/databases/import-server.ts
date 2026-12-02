// DP-148: a server reached from a request — instant_remote_process() and the SSH executor's /upload over the server's
// SshSession — for what Coolify runs on the server while it answers (an import's checks and helpers, an upload's
// chunks, a backup file's delete). Only where SSH_SESSION is bound; the callers check that first.
import type { Env } from "../env.js";
import { uploadFile, type ExecutorConn } from "../executor.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { remoteOn, type Remote } from "./backup-files.js";

export interface ServerAccess {
  remote: Remote;
  upload(path: string, bytes: Uint8Array): Promise<void>;
}

/** The server with this uuid and connection, through its SshSession. */
export function importServerAccess(env: Pick<Env, "SSH_SESSION">, server: { uuid: string; conn: ExecutorConn }): ServerAccess {
  if (!env.SSH_SESSION) throw new Error("SSH_SESSION is not bound to this Worker.");
  const fetcher = sessionFetch(env.SSH_SESSION, server.uuid);
  return { remote: remoteOn(fetcher, server.conn), upload: (path, bytes) => uploadFile(fetcher, server.conn, path, bytes, "0600") };
}
