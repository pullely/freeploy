// The Files page (DP-324): Coolify's experimental FileBrowser and ContainerFilesystemService — the docker exec commands
// (every path checked and quoted), the listing and the editor's read, the actions on a running container of the
// resource only, the staged download, the audit line of each change and canAccessTerminal on every route. Before
// DP-324 no route served …/{uuid}/files: the console hid the page as not ported.
// The Worker's own module order (the router first), as its import cycle needs.
import "@deploy-core-worker/router";
import { withOrg } from "@saas/db/deploy";
import type { Env } from "@deploy-core-worker/env";
import { RemoteProcessError } from "@deploy-core-worker/executor";
import {
  FILES_MESSAGES,
  FilesError,
  MAX_UPLOAD_SIZE,
  base64Size,
  breadcrumbs,
  buildChmodCommand,
  buildListCommand,
  buildReadCommand,
  buildStageDownloadCommand,
  buildWriteCommand,
  childPath,
  formatBytes,
  normalizeDir,
  parseListing,
  parseReadOutput,
  sanitizeUploadName,
  validatePath,
} from "@deploy-core-worker/files/commands";
import { downloadFiles, removeAfterFirstChunk, runFilesAction, showFiles, type FilesContext, type FilesHost } from "@deploy-core-worker/files/page";
import { handleFiles, isFilesRoute, type FilesRunner } from "@deploy-core-worker/handlers/files";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

describe("ContainerFilesystemService's commands", () => {
  it("every path is checked (validateShellSafePath, absolute, no NUL) and quoted", () => {
    for (const bad of ["/a$(id)", "/a;rm -rf /", "/a|b", "/a`id`", "/a&b", "/a>b", "/a\nb", "/a\0b", "relative", "/a${HOME}"]) {
      expect(() => validatePath(bad)).toThrow(FilesError);
      expect(() => buildListCommand("web-1", bad)).toThrow(FilesError);
    }
    expect(buildListCommand("web-1", "/srv/it's")).toBe(
      "docker exec 'web-1' sh -c " +
        `'command -v find >/dev/null && command -v stat >/dev/null || exit 127; cd '\\''/srv/it'\\''\\'\\'''\\''s'\\'' 2>/dev/null || exit 0; find . ! -name . -prune -exec stat -c "%F\t%s\t%Y\t%a\t%U\t%G\t%n" -- {} + 2>/dev/null; exit 0'`,
    );
    expect(() => buildListCommand("bad name", "/")).toThrow("The container name is not valid.");
    expect(buildChmodCommand("web-1", "/a b", "0755")).toBe(`docker exec 'web-1' sh -c 'chmod 0755 -- '\\''/a b'\\'''`);
    expect(() => buildChmodCommand("web-1", "/a", "777; id")).toThrow(FILES_MESSAGES.invalidMode);
    expect(buildWriteCommand("web-1", "/a", b64("hi"))).toBe(`docker exec 'web-1' sh -c 'echo aGk= | base64 -d > '\\''/a'\\'''`);
    expect(buildReadCommand("web-1", "/etc/x")).toContain("echo OK; base64 --");
  });

  it("childPath(): one segment below the folder; sanitizeUploadName(): the basename", () => {
    expect(childPath("/app/", "x.txt")).toBe("/app/x.txt");
    expect(childPath("/", "x")).toBe("/x");
    for (const bad of ["", ".", "..", "a/b", "a\\b", "a\0b", "a;b"]) expect(() => childPath("/app", bad)).toThrow(FilesError);
    expect(sanitizeUploadName("C:\\Users\\me\\../../x.env")).toBe("x.env");
    expect(() => sanitizeUploadName("..")).toThrow(FILES_MESSAGES.invalidName);
    expect(normalizeDir("/app/")).toBe("/app");
    expect(breadcrumbs("/var/www")).toEqual([{ label: "/", path: "/" }, { label: "var", path: "/var" }, { label: "www", path: "/var/www" }]);
  });

  it("parseListing(): stat's lines, folders first, then by name", () => {
    const raw = ["regular file\t12\t1700000000\t644\troot\troot\t./b.txt", "directory\t4096\t1700000000\t755\troot\troot\t./Zed", "symbolic link\t7\t1\t777\tapp\tapp\t./a", "bad line"].join("\n");
    expect(parseListing(raw).map((e) => [e.name, e.type])).toEqual([["Zed", "dir"], ["a", "symlink"], ["b.txt", "file"]]);
    expect(parseListing(raw)[2]).toEqual({ name: "b.txt", type: "file", size: 12, mtime: 1700000000, perms: "644", owner: "root", group: "root" });
    expect(parseListing("")).toEqual([]);
  });

  it("read(): the text, or the editor's refusal for a binary or too large file", () => {
    expect(parseReadOutput(`OK\n${b64("héllo\n")}`)).toBe("héllo\n");
    expect(parseReadOutput("OK")).toBe("");
    expect(() => parseReadOutput("TOOBIG")).toThrow(FILES_MESSAGES.notEditable);
    expect(() => parseReadOutput("BINARY")).toThrow(FILES_MESSAGES.notEditable);
    expect(() => parseReadOutput(`OK\n${Buffer.from([0x61, 0, 0x62]).toString("base64")}`)).toThrow(FILES_MESSAGES.notEditable);
    expect(() => parseReadOutput(`OK\n${Buffer.from([0xff, 0xfe]).toString("base64")}`)).toThrow(FILES_MESSAGES.notEditable);
    expect(() => parseReadOutput("nope")).toThrow(FILES_MESSAGES.couldNotRead);
  });

  it("the staged download: the SSH user's file (umask 077), docker with sudo for a non-root user", () => {
    const tmp = `/tmp/freeploy-files-download-${"a".repeat(32)}`;
    const root = buildStageDownloadCommand("root", "web-1", "/app/x", false, tmp);
    expect(root).toBe(`umask 077; find /tmp -maxdepth 1 -name 'freeploy-files-*' -mmin +60 -delete 2>/dev/null; docker exec 'web-1' cat -- '/app/x' > '${tmp}' || { rm -f '${tmp}'; exit 1; }`);
    expect(buildStageDownloadCommand("deploy", "web-1", "/app", true, tmp)).toContain(`sudo docker exec 'web-1' tar czf - -C '/app' . > '${tmp}'`);
    expect(() => buildStageDownloadCommand("root", "web-1", "/app", true, "/etc/passwd")).toThrow(FilesError);
  });

  it("the sizes", () => {
    expect(formatBytes(1024 ** 3)).toBe("1 GB");
    expect(formatBytes(MAX_UPLOAD_SIZE)).toBe("16 MB");
    expect(base64Size(b64("hello"))).toBe(5);
    expect(base64Size("not base64!")).toBeNull();
  });

  it("the routes", () => {
    expect(isFilesRoute(["abc", "files"])).toBe(true);
    expect(isFilesRoute(["abc", "files", "download"])).toBe(true);
    expect(isFilesRoute(["abc", "files", "other"])).toBe(false);
    expect(isFilesRoute(["abc", "terminal"])).toBe(false);
  });
});

describe("removeAfterFirstChunk", () => {
  it("removes the temp file once the first bytes arrived, and only once", async () => {
    let removed = 0;
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
        c.enqueue(new Uint8Array([2]));
        c.close();
      },
    });
    const out = removeAfterFirstChunk(source, async () => void removed++);
    const bytes = new Uint8Array(await new Response(out).arrayBuffer());
    expect([...bytes]).toEqual([1, 2]);
    expect(removed).toBe(1);
  });
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetcher = (handler: (req: Request) => Promise<Response> | Response): Fetcher =>
  ({ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) }) as unknown as Fetcher;
function env(write: boolean): Env {
  return {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(async (req) => {
      const { action } = (await req.json()) as { action: string };
      const allow = action === "deploy.resource.write" ? write : true;
      return json({ data: { decision: allow ? "allow" : "deny", allow } });
    }),
  } as Env;
}
const actor = { subjectId: "usr_1", subjectType: "user" };

describe("the Files page over the fixture's database", () => {
  let fixture: FixtureDatabase;
  beforeAll(async () => {
    fixture = await fixtureDatabase();
  }, 120_000);
  afterAll(async () => fixture?.pg.close());

  const ORG = ORG_UUID[1]!;
  const APP = "a1parityimageapp00000001";
  const CONTAINER = `${APP}-101`;
  const ps = JSON.stringify({ ID: "c1", Names: CONTAINER, State: "running" }) + "\n" + JSON.stringify({ ID: "c2", Names: `${APP}-pr-2`, State: "exited" });

  interface Seen {
    runs: Array<{ command: string; noSudo: boolean }>;
    uploads: Array<{ path: string; b64: string }>;
    downloads: string[];
  }
  function host(seen: Seen, script: { list?: string | RemoteProcessError; read?: string } = {}): FilesHost {
    return {
      async run(commands, opts = {}) {
        const c = commands[0]!;
        seen.runs.push({ command: c, noSudo: opts.noSudo === true });
        if (c.includes("docker ps")) return ps;
        if (c.includes("{{.Config.WorkingDir}}")) return "/app";
        if (c.includes("command -v find")) {
          if (script.list instanceof RemoteProcessError) throw script.list;
          return script.list ?? "regular file\t3\t1\t644\troot\troot\t./a.txt";
        }
        if (c.includes("echo OK; base64")) return script.read ?? `OK\n${b64("abc")}`;
        if (c.includes("du -sk")) return "file 3";
        return "";
      },
      user: async () => "root",
      upload: async (path, b) => void seen.uploads.push({ path, b64: b }),
      download: async (path) => {
        seen.downloads.push(path);
        return { body: new Response("abc").body!, size: 3 };
      },
    };
  }
  async function withCtx<T>(fn: (ctx: FilesContext, seen: Seen) => Promise<T>, script: Parameters<typeof host>[1] = {}, executor = true): Promise<T> {
    return fixture.inCase(async (db) => {
      const seen: Seen = { runs: [], uploads: [], downloads: [] };
      return withOrg(db, ORG, async (tx) => {
        await tx.execute("UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1");
        return fn({ tx, host: executor ? async () => host(seen, script) : null }, seen);
      });
    });
  }

  it("the page: the running containers of the resource, experimental", async () => {
    const page = await withCtx((ctx) => showFiles(ctx, "application", APP));
    expect(page).toMatchObject({ containers: [CONTAINER], container: CONTAINER, containerRunning: true, unavailable: null, experimental: true });
    expect((await withCtx((ctx) => showFiles(ctx, "application", APP), {}, false))!.unavailable).toBe(FILES_MESSAGES.unavailable);
    expect(await withCtx((ctx) => showFiles(ctx, "application", "nosuchapp"))).toBeNull();
  });

  it("an action only on a running container of the resource (guard())", async () => {
    await expect(withCtx((ctx) => runFilesAction(ctx, "application", APP, { action: "list", container: `${APP}-pr-2` }))).rejects.toThrow(FILES_MESSAGES.notRunning);
    await expect(withCtx((ctx) => runFilesAction(ctx, "application", APP, { action: "list", container: "someone-elses" }))).rejects.toThrow(FILES_MESSAGES.notRunning);
  });

  it("list: the working directory first, then the folder asked for; no shell is reported", async () => {
    const first = await withCtx((ctx) => runFilesAction(ctx, "application", APP, { action: "list", container: CONTAINER }));
    expect(first).toMatchObject({ action: "list", path: "/app", shellUnavailable: false, entries: [{ name: "a.txt", type: "file" }] });
    const noShell = await withCtx((ctx) => runFilesAction(ctx, "application", APP, { action: "list", container: CONTAINER, path: "/" }), { list: new RemoteProcessError("sh: not found", 127) });
    expect(noShell).toMatchObject({ path: "/", entries: [], shellUnavailable: true, message: FILES_MESSAGES.shellUnavailable });
    await expect(withCtx((ctx) => runFilesAction(ctx, "application", APP, { action: "list", container: CONTAINER, path: "/x;id" }))).rejects.toThrow(FilesError);
  });

  it("read and write: small content inline, large content through an uploaded file copied in, and an audit line", async () => {
    expect(await withCtx((ctx) => runFilesAction(ctx, "application", APP, { action: "read", container: CONTAINER, path: "/app", name: "a.txt" }))).toEqual({ action: "read", path: "/app/a.txt", content: "abc" });
    const small = await withCtx(async (ctx, seen) => ({ r: await runFilesAction(ctx, "application", APP, { action: "write", container: CONTAINER, path: "/app", name: "a.txt", content: "hi" }), seen }));
    expect(small.r).toMatchObject({ action: "write", path: "/app/a.txt", message: "Saved.", audit: { event: "ui.application.file_saved", context: expect.objectContaining({ application_uuid: APP, container: CONTAINER, path: "/app/a.txt" }) } });
    expect(small.seen.runs.at(-1)!.command).toBe(buildWriteCommand(CONTAINER, "/app/a.txt", b64("hi")));
    const big = "x".repeat(70 * 1024);
    const large = await withCtx(async (ctx, seen) => (await runFilesAction(ctx, "application", APP, { action: "write", container: CONTAINER, path: "/app", name: "a.txt", content: big }), seen));
    expect(large.uploads).toHaveLength(1);
    expect(large.uploads[0]!.path).toMatch(/^\/tmp\/freeploy-files-upload-[0-9a-f]{32}$/);
    expect(large.runs.map((r) => r.command).slice(-2)).toEqual([`docker cp '${large.uploads[0]!.path}' '${CONTAINER}:/app/a.txt'`, `rm -f '${large.uploads[0]!.path}'`]);
    await expect(withCtx((ctx) => runFilesAction(ctx, "application", APP, { action: "write", container: CONTAINER, path: "/app", name: "a.txt", content: "x".repeat(5_242_881) }))).rejects.toThrow(FILES_MESSAGES.tooLargeToSave);
  });

  it("upload: the basename, the size limit", async () => {
    const seen = await withCtx(async (ctx, s) => (await runFilesAction(ctx, "application", APP, { action: "upload", container: CONTAINER, path: "/app", name: "../../evil.sh", contentBase64: b64("#!/bin/sh") }), s));
    expect(seen.runs.find((r) => r.command.startsWith("docker cp"))!.command).toContain(`'${CONTAINER}:/app/evil.sh'`);
    await expect(withCtx((ctx) => runFilesAction(ctx, "application", APP, { action: "upload", container: CONTAINER, path: "/app", name: "a", contentBase64: "A".repeat(Math.ceil((MAX_UPLOAD_SIZE + 3) / 3) * 4) }))).rejects.toThrow(FILES_MESSAGES.uploadTooLarge);
    await expect(withCtx((ctx) => runFilesAction(ctx, "application", APP, { action: "upload", container: CONTAINER, path: "/app", name: "a", contentBase64: "%%%" }))).rejects.toThrow(FILES_MESSAGES.invalidUpload);
  });

  it("download: staged as the SSH user, streamed by /download, then removed", async () => {
    const r = await withCtx(async (ctx, seen) => {
      const file = await downloadFiles(ctx, "application", APP, { container: CONTAINER, path: "/app", name: "a.txt" });
      const text = await new Response(file!.body).text();
      return { file, text, seen };
    });
    expect(r.text).toBe("abc");
    expect(r.file!.filename).toBe("a.txt");
    const stage = r.seen.runs.find((x) => x.command.startsWith("umask 077"))!;
    expect(stage.noSudo).toBe(true);
    expect(r.seen.downloads[0]).toMatch(/^\/tmp\/freeploy-files-download-[0-9a-f]{32}$/);
    expect(r.seen.runs.at(-1)).toEqual({ command: `rm -f '${r.seen.downloads[0]}'`, noSudo: true });
  });

  it("the routes ask for canAccessTerminal (deploy.resource.write), reading included; a denial is a 404", async () => {
    const runner: FilesRunner = (_e, _o, fn) =>
      fixture.inCase((db) => withOrg(db, ORG, async (tx) => (await tx.execute("UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1"), fn({ tx, host: async () => host({ runs: [], uploads: [], downloads: [] }) }))));
    const audits: Array<{ event: string }> = [];
    const deps = { runner, audit: async (_a: unknown, event: string) => (audits.push({ event }), true) };
    const url = "https://x/files";
    expect((await handleFiles(env(false), "req", actor, ORG, "application", [APP, "files"], new Request(url), deps)).status).toBe(404);
    expect((await handleFiles(env(false), "req", actor, ORG, "application", [APP, "files"], new Request(url, { method: "POST", body: JSON.stringify({ action: "read", container: CONTAINER, path: "/app", name: "a.txt" }) }), deps)).status).toBe(404);
    expect((await handleFiles(env(false), "req", actor, ORG, "application", [APP, "files", "download"], new Request(`${url}/download`), deps)).status).toBe(404);
    const page = await handleFiles(env(true), "req", actor, ORG, "application", [APP, "files"], new Request(url), deps);
    expect(((await page.json()) as { data: { containers: string[]; experimental: boolean } }).data).toMatchObject({ containers: [CONTAINER], experimental: true });
    const saved = await handleFiles(env(true), "req", actor, ORG, "application", [APP, "files"], new Request(url, { method: "POST", body: JSON.stringify({ action: "delete", container: CONTAINER, path: "/app", name: "a.txt" }) }), deps);
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { data: Record<string, unknown> }).data).toEqual({ action: "delete", path: "/app/a.txt", message: "Deleted." });
    expect(audits).toEqual([{ event: "ui.application.file_deleted" }]);
    const refused = await handleFiles(env(true), "req", actor, ORG, "application", [APP, "files"], new Request(url, { method: "POST", body: JSON.stringify({ action: "chmod", container: CONTAINER, path: "/app", name: "a.txt", mode: "9" }) }), deps);
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toBe(FILES_MESSAGES.invalidMode);
    const dl = await handleFiles(env(true), "req", actor, ORG, "application", [APP, "files", "download"], new Request(`${url}/download?container=${CONTAINER}&path=/app&name=a.txt`), deps);
    expect(dl.headers.get("content-disposition")).toBe('attachment; filename="a.txt"');
    expect(await dl.text()).toBe("abc");
    expect((await handleFiles(env(true), "req", actor, ORG, "application", [APP, "files"], new Request(url, { method: "DELETE" }), deps)).status).toBe(405);
  });
});
