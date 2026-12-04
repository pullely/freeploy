// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/project/database/{import,import-form}.blade.php and
// app/Livewire/Project/Database/{Import,ImportForm}.php (Apache-2.0), modified.
//
// DP-148: the "Import backup" dialog of a database's Backups page — the restore's options and the import command,
// then the source: a file on the server (a backup execution's file, or any path), a file uploaded in chunks of
// 8 MiB, or a file in an S3 storage; the restore's output follows its status until it ends.
import { useCallback, useEffect, useRef, useState } from "react";
import { edgeBase, getJson, postJson, sessionToken, summarize } from "../lib/api";
import { notify } from "../lib/toast";
import { isPasswordConfirmationRequired } from "../lib/password-confirmation";
import { Button, Checkbox, Empty, FormInput, FormTextarea, Listbox, ModalConfirmation } from "../components/Coolify";

interface ImportInfo {
  supported: boolean;
  status: string;
  running: boolean;
  resourceDbType: string;
  sqliteFiles: string[];
  availableS3Storages: Array<{ uuid: string; name: string; description: string | null }>;
  restoreCommandText: string;
  canRun: boolean;
  canUpdate: boolean;
}

interface ImportRun {
  id: number;
  status: string;
  exitCode: number | null;
  output: string | null;
}

/** The size of one upload request (the API takes at most 8 MiB). */
const CHUNK = 8 * 1024 * 1024;
const TERMINAL = ["finished", "error", "killed", "cancelled", "closed"];

/** Dropzone's chunked upload: each chunk a multipart request with dzuuid, dzchunkindex and dztotalchunkcount. */
async function uploadInChunks(api: string, file: File, onProgress: (percent: number) => void): Promise<{ uploadId: string } | { error: string }> {
  const uploadId = crypto.randomUUID();
  const total = Math.max(1, Math.ceil(file.size / CHUNK));
  for (let index = 0; index < total; index++) {
    const form = new FormData();
    form.set("upload_id", uploadId);
    form.set("dzuuid", uploadId);
    form.set("dzchunkindex", String(index));
    form.set("dztotalchunkcount", String(total));
    form.set("dzTotalFilesize", String(file.size));
    form.set("file", file.slice(index * CHUNK, (index + 1) * CHUNK), file.name);
    const token = sessionToken();
    let res: Response;
    try {
      res = await fetch(`${edgeBase()}${api}/import/uploads`, { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: form });
    } catch {
      return { error: "Network error. Please try again." };
    }
    if (!res.ok) {
      const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      return { error: json?.error?.message ?? "Something went wrong." };
    }
    onProgress(Math.round(((index + 1) / total) * 100));
  }
  return { uploadId };
}

export function DatabaseImport(props: { api: string; initialPath?: string | null }) {
  const { api } = props;
  const [info, setInfo] = useState<ImportInfo | null>(null);
  const [dumpAll, setDumpAll] = useState(false);
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [keepOwners, setKeepOwners] = useState(false);
  const [restoreMysqlUsers, setRestoreMysqlUsers] = useState(false);
  const [sqliteDatabase, setSqliteDatabase] = useState<string | null>(null);
  const [command, setCommand] = useState("");
  const [showCommand, setShowCommand] = useState(false);
  const [restoreType, setRestoreType] = useState<"file" | "s3" | null>(props.initialPath ? "file" : null);
  const [customLocation, setCustomLocation] = useState(props.initialPath ?? "");
  const [fileSource, setFileSource] = useState<{ type: "server"; path: string } | { type: "upload"; uploadId: string; name: string; size: number } | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [s3StorageUuid, setS3StorageUuid] = useState<string | null>(null);
  const [s3Path, setS3Path] = useState("");
  const [s3FileSize, setS3FileSize] = useState<number | null>(null);
  const [run, setRun] = useState<ImportRun | null>(null);

  useEffect(() => {
    void (async () => {
      const r = await getJson<ImportInfo>(`${api}/import`);
      if (!r.data) return;
      setInfo(r.data);
      setCommand(r.data.restoreCommandText);
      setSqliteDatabase(r.data.sqliteFiles[0] ?? null);
    })();
  }, [api]);

  const options = { dumpAll, replaceExisting, keepOwners, restoreMysqlUsers, sqliteDatabase };
  // refreshRestoreCommandText(): the script for the options as they are.
  useEffect(() => {
    if (!info?.supported) return;
    void (async () => {
      const r = await postJson<{ command: string }>(`${api}/import/command`, { dumpAll, replaceExisting, keepOwners, restoreMysqlUsers, sqliteDatabase });
      if (r.ok) setCommand(r.data.command);
    })();
  }, [api, info?.supported, dumpAll, replaceExisting, keepOwners, restoreMysqlUsers, sqliteDatabase]);

  // The activity monitor: the import's status until it ends (or the page is left: DP-255, no full load stops it).
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const poll = useCallback(
    async (id: number) => {
      while (alive.current) {
        const r = await getJson<ImportRun>(`${api}/import/${id}`);
        if (r.data) setRun(r.data);
        if (r.data && TERMINAL.includes(r.data.status)) return;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    },
    [api],
  );

  if (!info) return null;
  if (!info.supported) return <Empty size="sm" title="Restore is not supported" description="This database type does not currently support backup imports." iconName="database" />;
  if (!info.running) return <Empty size="sm" title="Start the database first" description="The database must be running before Freeploy can restore a backup." iconName="database" />;

  const type = info.resourceDbType;
  const isPostgres = type === "standalone-postgresql";
  const isMysql = type === "standalone-mysql" || type === "standalone-mariadb";

  async function checkFile() {
    const r = await postJson<{ path: string; message: string }>(`${api}/import/check`, { path: customLocation });
    if (!r.ok) return notify.error(summarize(r.error.messages));
    setFileSource({ type: "server", path: r.data.path });
    notify.success(r.data.message);
  }
  async function upload(file: File) {
    setProgress(0);
    setFileSource(null);
    setCustomLocation("");
    const r = await uploadInChunks(api, file, setProgress);
    setProgress(null);
    if ("error" in r) return notify.error(r.error);
    setFileSource({ type: "upload", uploadId: r.uploadId, name: file.name, size: file.size });
  }
  async function checkS3File() {
    const r = await postJson<{ path: string; size: number; message: string }>(`${api}/import/check-s3`, { s3StorageUuid, path: s3Path });
    if (!r.ok) {
      setS3FileSize(null);
      return notify.error(summarize(r.error.messages));
    }
    setS3FileSize(r.data.size);
    notify.success(r.data.message);
  }
  async function start(body: Record<string, unknown>) {
    const r = await postJson<{ id: number; message: string }>(`${api}/import`, { ...body, ...options });
    // DP-266: a 423 keeps the file for the dialog's next try.
    if (!r.ok && isPasswordConfirmationRequired(r.error)) return { passwordRequired: true } as const;
    setFileSource(null);
    if (!r.ok) return notify.error(summarize(r.error.messages));
    notify.success(r.data.message);
    setRun({ id: r.data.id, status: "queued", exitCode: null, output: null });
    void poll(r.data.id);
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-[13px] text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
        <p className="font-semibold">Restoring a backup changes database data</p>
        <p className="mt-1">Review the source and import command before continuing. Existing objects can cause the import to fail unless replacement is enabled.</p>
      </div>
      {!info.canRun ? <p className="text-[13px] text-amber-700 dark:text-amber-300">Importing a backup is not available yet: the SSH executor is not bound.</p> : null}
      <section className="flex flex-col gap-4">
        <h3 className="text-sm font-semibold text-black dark:text-fg">Restore configuration</h3>
        {isPostgres && dumpAll ? <p className="text-[13px] text-amber-700 dark:text-amber-300">Restoring all databases needs a PostgreSQL superuser (it recreates databases and roles). Only use a backup you trust.</p> : null}
        {type !== "standalone-sqlite" ? (
          <div className="max-w-sm">
            <Listbox
              id="dumpAll"
              label="Backup contents"
              value={dumpAll ? "1" : "0"}
              onChange={(v) => setDumpAll(v === "1")}
              options={[
                { value: "1", label: "Backup contains all databases" },
                { value: "0", label: "Backup contains one database" },
              ]}
            />
          </div>
        ) : null}
        {isPostgres && !dumpAll ? (
          <>
            <Checkbox id="replaceExisting" label="Replace objects that already exist" helper="Archive backups: drops matching tables, functions, types, and other PostgreSQL objects before restoring them. SQL backups: recreates the database before the restore." checked={replaceExisting} onChange={setReplaceExisting} />
            <Checkbox id="keepOwners" label="Keep owners and privileges" helper="Archive backups: restores object owners and GRANTs from the backup. Leave this off for backups from another server: its roles usually do not exist here, and the whole restore would be rolled back." checked={keepOwners} onChange={setKeepOwners} />
          </>
        ) : null}
        {isMysql && dumpAll ? <Checkbox id="restoreMysqlUsers" label="Restore users and privileges (mysql system database)" helper="Off: the system databases (mysql, sys) of the backup are skipped, so this database keeps its own users and passwords. On: the users, passwords, and privileges of the backup replace the current ones." checked={restoreMysqlUsers} onChange={setRestoreMysqlUsers} /> : null}
        {type === "standalone-sqlite" && info.sqliteFiles.length ? (
          <div className="max-w-sm">
            <Listbox id="sqliteDatabase" label="Restore into" helper="The database file the backup replaces." value={sqliteDatabase} onChange={setSqliteDatabase} options={info.sqliteFiles.map((f) => ({ value: f, label: f }))} />
          </div>
        ) : null}
        {type === "standalone-mongodb" ? <Checkbox id="replaceExisting" label="Replace collections that already exist" helper="Drops each collection from the backup before restoring it. Without this option, documents that already exist are skipped." checked={replaceExisting} onChange={setReplaceExisting} /> : null}
        <div>
          <button type="button" className="text-xs font-medium text-neutral-500 hover:text-black dark:text-fg-dim dark:hover:text-fg" onClick={() => setShowCommand(!showCommand)}>
            {showCommand ? "Hide import command" : "Show import command"}
          </button>
          {showCommand ? <FormTextarea id="restoreCommandText" label="Import command" rows={10} value={command} onChange={() => undefined} disabled monospace helper="Freeploy detects the backup format (SQL, archive, gzip, bz2, xz, zip, or tar) before it changes the database." /> : null}
        </div>
      </section>

      <section className="flex flex-col gap-4 border-t border-neutral-200 pt-6 dark:border-white/[0.06]">
        <h3 className="text-sm font-semibold text-black dark:text-fg">Backup source</h3>
        <div className="flex gap-3">
          <Button highlighted={restoreType === "file"} onClick={() => setRestoreType("file")}>
            File
          </Button>
          {info.availableS3Storages.length ? (
            <Button highlighted={restoreType === "s3"} onClick={() => setRestoreType("s3")}>
              Storage
            </Button>
          ) : null}
        </div>
        {restoreType === "file" ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="min-w-0 flex-1">
                <FormInput id="customLocation" label="File path on the server" placeholder="/home/user/backup.sql.gz" value={customLocation} onChange={(v) => (setCustomLocation(v), fileSource?.type === "server" && setFileSource(null))} />
              </div>
              <Button disabled={!customLocation} onClick={() => void checkFile()}>
                Check file
              </Button>
            </div>
            <label className="text-[13px] text-neutral-600 dark:text-fg-dim">
              Or upload a backup file:
              <input type="file" className="mt-1 block" onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} />
            </label>
            {progress !== null ? <p className="text-[12px]">Uploading… {progress}%</p> : null}
            {fileSource ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-neutral-200 p-3 dark:border-white/[0.08]">
                <p className="truncate text-[12px] font-medium">{fileSource.type === "server" ? fileSource.path : `${fileSource.name} (${(fileSource.size / 1024 / 1024).toFixed(2)} MB)`}</p>
                <ModalConfirmation
                  title="Restore Database from File?"
                  buttonTitle="Restore from file"
                  actions={["Copy backup file to database container", "Execute restore command"]}
                  warningMessage="Existing objects can cause the import to fail unless replacement is enabled."
                  confirmationText={null}
                  onSubmit={() => start(fileSource.type === "server" ? { source: "server", path: fileSource.path } : { source: "upload", uploadId: fileSource.uploadId })}
                  confirmWithPassword
                />
              </div>
            ) : null}
          </div>
        ) : null}
        {restoreType === "s3" ? (
          <div className="flex flex-col gap-3">
            <div className="grid gap-4 sm:grid-cols-2">
              <Listbox id="s3StorageUuid" label="Storage" placeholder="Select storage" value={s3StorageUuid} onChange={(v) => (setS3StorageUuid(v), setS3FileSize(null))} options={info.availableS3Storages.map((s) => ({ value: s.uuid, label: s.name + (s.description ? ` - ${s.description}` : "") }))} />
              <FormInput id="s3Path" label="File path" helper="Path to the backup file in the storage, e.g., /backups/database-2025-01-15.gz" placeholder="/backups/database-backup.gz" value={s3Path} onChange={(v) => (setS3Path(v), setS3FileSize(null))} />
            </div>
            <div className="flex justify-end">
              <Button disabled={!s3StorageUuid || !s3Path} onClick={() => void checkS3File()}>
                Check file
              </Button>
            </div>
            {s3FileSize !== null ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-neutral-200 p-3 dark:border-white/[0.08]">
                <p className="truncate text-[12px] font-medium">{s3Path}</p>
                <ModalConfirmation
                  title="Restore Database from Storage?"
                  buttonTitle="Restore from storage"
                  actions={["Download backup from the storage", "Copy file into database container", "Execute restore command"]}
                  warningMessage="Existing objects can cause the import to fail unless replacement is enabled."
                  confirmationText={null}
                  onSubmit={() => start({ source: "s3", s3StorageUuid, path: s3Path })}
                  confirmWithPassword
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {run ? (
        <section className="flex flex-col gap-2 border-t border-neutral-200 pt-6 dark:border-white/[0.06]">
          <h3 className="text-sm font-semibold text-black dark:text-fg">Database Restore Output</h3>
          <p className="text-[12px]">
            Status: {run.status}
            {run.exitCode !== null ? ` (exit code ${run.exitCode})` : ""}
          </p>
          <pre className="max-h-96 overflow-auto rounded-lg bg-neutral-950 p-3 text-[12px] whitespace-pre-wrap text-neutral-100">{run.output ?? (TERMINAL.includes(run.status) ? "" : "Waiting for the restore to finish…")}</pre>
        </section>
      ) : null}
    </div>
  );
}
