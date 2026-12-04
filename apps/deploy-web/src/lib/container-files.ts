// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Project/Shared/FileBrowser.php (guessLanguage, breadcrumbs),
// bootstrap/helpers/shared.php (formatBytes) and resources/views/livewire/project/shared/file-browser.blade.php (the
// size and modified columns) (Apache-2.0), modified.
//
// DP-336: the Files page's pure parts.

export interface FileEntry {
  name: string;
  type: "dir" | "file" | "symlink";
  size: number;
  mtime: number;
  perms: string;
  owner: string;
  group: string;
}

/** formatBytes(): base 1024, two decimals at most. */
export function formatBytes(bytes: number | null | undefined, precision = 2): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const pow = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${Number((bytes / 1024 ** pow).toFixed(precision))} ${units[pow]}`;
}

/** The size column: "-" for a folder. */
export const entrySize = (e: Pick<FileEntry, "type" | "size">): string => (e.type === "dir" ? "-" : formatBytes(e.size));

/** The modified column: Carbon's toDateTimeString() (YYYY-MM-DD HH:MM:SS, UTC here), "-" without a time. */
export function entryModified(mtime: number): string {
  if (!mtime) return "-";
  return new Date(mtime * 1000).toISOString().slice(0, 19).replace("T", " ");
}

/** breadcrumbs() */
export function breadcrumbs(path: string): Array<{ label: string; path: string }> {
  const crumbs = [{ label: "/", path: "/" }];
  let acc = "";
  for (const segment of path.split("/").filter((s) => s !== "")) {
    acc += `/${segment}`;
    crumbs.push({ label: segment, path: acc });
  }
  return crumbs;
}

/** open(): a folder's path below the current one. */
export const childPath = (dir: string, name: string): string => `${dir.replace(/\/+$/, "")}/${name}`;

const EXT_MAP: Record<string, string> = {
  js: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript",
  json: "json", php: "php", py: "python", rb: "ruby", go: "go",
  rs: "rust", java: "java", sh: "shell", bash: "shell", zsh: "shell",
  yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", env: "ini",
  conf: "ini", cnf: "ini", md: "markdown", markdown: "markdown", html: "html",
  htm: "html", xml: "xml", svg: "xml", css: "css", scss: "scss",
  sql: "sql", dockerfile: "dockerfile",
};

const NAME_MAP: Record<string, string> = {
  dockerfile: "dockerfile", containerfile: "dockerfile",
  ".gitignore": "ini", ".dockerignore": "ini", ".editorconfig": "ini",
  ".npmrc": "ini", ".gitconfig": "ini",
  ".bashrc": "shell", ".bash_profile": "shell", ".bash_aliases": "shell",
  ".profile": "shell", ".zshrc": "shell", ".zprofile": "shell",
};

/** guessLanguage(): the editor's language badge, by whole name, then by extension. */
export function guessLanguage(name: string): string {
  const base = (name.split("/").pop() ?? name).toLowerCase();
  if (NAME_MAP[base]) return NAME_MAP[base];
  if (base === ".env" || base.startsWith(".env.")) return "ini";
  const dot = base.lastIndexOf(".");
  // PATHINFO_EXTENSION: what follows the last dot (".bashrc" has the extension "bashrc").
  const ext = dot === -1 ? "" : base.slice(dot + 1);
  return EXT_MAP[ext] ?? "";
}

/** A file's bytes as base64, in slices (String.fromCharCode takes a bounded number of arguments). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The download's query: the container, the folder and the name. */
export function downloadQuery(container: string, dir: string, name: string): string {
  const q = new URLSearchParams();
  q.set("container", container);
  q.set("path", dir);
  q.set("name", name);
  return q.toString();
}
