// DP-154: the storage page's writes on the server — LocalFileVolume::saveStorageOnServer() and deleteStorageOnServer() —
// replayed against Coolify's own PHP. fixtures/deployments `storage.*` runs (files-cases.py) call them on an
// application's first file storage on a faked server; here databases/content-files.ts runs each case against an
// executor that plays the same server: the same processes in the same order, the same exception message, the same row
// changes, and FileStorageChanged where Coolify dispatched it.
import { goldenRun, runCases, type GoldenRun } from "./deployment-goldens";
import { newWorld, replayExecutor } from "./deployment-fixtures";
import { StorageIsAFileError, deleteStorageOnServer, saveStorageOnServer, type ContentFile } from "@deploy-core-worker/databases/content-files";

const WORKDIR = "/data/coolify/applications/app0000000000000000000001";
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
/** "Coolify" reads "Freeploy" in what Freeploy says. */
const brand = (message: string): string => message.replace(/Coolify/g, "Freeploy");

const cases = runCases.filter((run) => run.id.startsWith("storage."));

describe("the storage page's save and delete on the server, replayed against Coolify's LocalFileVolume", () => {
  it("has the runs of every branch", () => {
    expect(cases.length).toBeGreaterThanOrEqual(20);
  });

  it.each(cases.map((run) => [run.id, run.about, run] as const))("%s — %s", async (_id, _about, run) => {
    const golden = goldenRun(run.id) as GoldenRun & { storage: { is_directory: boolean; content: string | null } };
    const world = newWorld(run);
    const executor = replayExecutor(world, golden.processes);
    const storage = run.fileStorages[0]!;
    const file: ContentFile = {
      fs_path: text(storage.fs_path)!,
      mount_path: text(storage.mount_path),
      content: text(storage.content),
      is_directory: storage.is_directory === true,
      is_host_file: storage.is_host_file === true,
      is_based_on_git: storage.is_based_on_git === true,
      chown: text(storage.chown),
      chmod: text(storage.chmod),
    };
    let thrown: unknown = null;
    let changed = 0;
    let row = { is_directory: file.is_directory, content: file.content };
    try {
      if ((run as { storageAction?: string }).storageAction === "delete") await deleteStorageOnServer(executor, file, WORKDIR);
      else if ((await saveStorageOnServer(executor, file, WORKDIR)).replacedEmptyDirectory) changed++;
    } catch (e) {
      thrown = e;
      // The row the caller saves, and FileStorageChanged, for a directory mount that is a file on the server.
      if (e instanceof StorageIsAFileError) {
        row = { is_directory: false, content: e.content };
        changed++;
      }
    }
    expect(world.mismatch).toBeNull();
    expect(world.processes.map((p) => p.script)).toEqual(golden.processes.map((p) => p.script));
    // The exception's class is PHP's; its message is what the page shows.
    expect(thrown === null ? null : brand((thrown as Error).message)).toBe(golden.thrown === null ? null : brand(golden.thrown.replace(/^[A-Za-z\\]+: /, "")));
    expect(row).toEqual(golden.storage);
    expect(Array<string>(changed).fill("FileStorageChanged")).toEqual(golden.jobs);
  });
});
