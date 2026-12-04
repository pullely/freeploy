// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/project/shared/file-browser.blade.php and
// app/Livewire/Project/Shared/FileBrowser.php (Apache-2.0), modified.
//
// …/application/{uuid}/files, …/database/{uuid}/files and …/service/{uuid}/files (project.{application,database,
// service}.files, DP-336): Coolify's experimental file browser (its beta badge) of the resource's running container —
// the container to choose when there are several, the breadcrumb, the folder's entries (folders first), and Upload
// (the button or a file dropped on the list), New file, New folder, Refresh, and per entry Edit (text up to 5 MB),
// Download (a folder as .tar.gz), Rename, the permissions (chmod) and Delete. deploy-core runs each as docker exec on the
// resource's server (DP-324). Only who may update the resource sees the page (canAccessTerminal).
//
// Not Coolify's: the editor is a plain text area (Coolify's is Monaco) with the language as a badge, and an upload is
// at most the limit deploy-core answers (16 MB; Coolify's is 1 GB).
import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { Layout, useSignedIn } from "../layout/Layout";
import { redirect } from "../lib/nav";
import { downloadFromEdge, getJson } from "../lib/api";
import { notify } from "../lib/toast";
import { Reicon } from "../components/Reicon";
import { Button, Empty, FormInput, FormTextarea, Listbox, Loading, ModalConfirmation, ModalInput, SettingsSection } from "../components/Coolify";
import { TableDropdown } from "../components/CoolifyList";
import { environmentPath, environmentUuidFromPath, limit, projectUuidFromPath } from "./ProjectChrome";
import { resourceApi, resourceFrame, resourceUuidFromPath, type ResourceKind, type ResourceSectionData } from "./ApplicationSection";
import { ResourceWorkspace } from "./ResourceWorkspace";
import { BetaBadge } from "./ServerChrome";
import { sendJson, showError } from "./ApplicationResource";
import { breadcrumbs, bytesToBase64, childPath, downloadQuery, entryModified, entrySize, formatBytes, guessLanguage, type FileEntry } from "../lib/container-files";

interface FilesPage {
  resource: { kind: ResourceKind; uuid: string; name: string };
  containers: string[];
  container: string | null;
  containerRunning: boolean;
  unavailable: string | null;
  experimental: true;
  limits: { edit: number; upload: number; download: number };
}

type Data = ResourceSectionData & FilesPage;

interface Listing {
  path: string;
  entries: FileEntry[];
  shellUnavailable: boolean;
  message?: string;
}

interface Editor {
  dir: string;
  name: string;
  path: string;
  content: string;
  language: string;
}

function useFilesPage(kind: ResourceKind) {
  const { me } = useSignedIn();
  const projectUuid = projectUuidFromPath();
  const environmentUuid = environmentUuidFromPath();
  const uuid = resourceUuidFromPath(kind);
  const base = `${resourceApi(kind, me.team?.id, uuid)}/files`;
  const [data, setData] = useState<Data | null>(null);
  useEffect(() => {
    void (async () => {
      const r = await getJson<Data>(base);
      if (!r.data) {
        if (r.status === 404) redirect(environmentPath(projectUuid, environmentUuid));
        return;
      }
      const frame = resourceFrame(r.data);
      if (frame.project.uuid !== projectUuid || frame.environment.uuid !== environmentUuid) return redirect("/projects");
      setData(r.data);
    })();
  }, [base, projectUuid, environmentUuid]);
  useEffect(() => {
    if (data) document.title = `${limit(resourceFrame(data).name, 10)} > Files | Freeploy`;
  }, [data]);
  return { me, base, data };
}

/** A name asked in a dialog (New file, New folder, Rename, the permissions). */
function NameDialog(props: { title: string; label: string; initial?: string; placeholder?: string; submit: string; trigger: ReactNode; text?: ReactNode; onSubmit: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(props.initial ?? "");
  return (
    <ModalInput
      title={props.title}
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setValue(props.initial ?? "");
      }}
      trigger={props.trigger}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          setOpen(false);
          props.onSubmit(value);
        }}
      >
        {props.text ? <p className="text-sm text-neutral-500 dark:text-fg-dim">{props.text}</p> : null}
        <FormInput label={props.label} value={value} onChange={setValue} required {...(props.placeholder ? { placeholder: props.placeholder } : {})} />
        <div className="flex justify-end">
          <Button type="submit" highlighted>
            {props.submit}
          </Button>
        </div>
      </form>
    </ModalInput>
  );
}

function FilesContent({ kind }: { kind: ResourceKind }) {
  const { me, base, data } = useFilesPage(kind);
  const [container, setContainer] = useState<string | null>(null);
  const [listing, setListing] = useState<Listing | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [saving, setSaving] = useState(false);
  const [dragging, setDragging] = useState(false);
  const uploadInput = useRef<HTMLInputElement | null>(null);

  const post = useCallback(<T,>(body: Record<string, unknown>) => sendJson<T>("POST", base, { container, ...body }), [base, container]);

  /** loadEntries(): the folder (the working directory without a path). */
  const list = useCallback(
    async (path: string | null, label = "Loading files...") => {
      if (!container) return;
      setBusy(label);
      const r = await sendJson<Listing>("POST", base, { action: "list", container, ...(path === null ? {} : { path }) });
      setBusy(null);
      if (!r.ok) {
        if (listing === null) setLoadFailed(true);
        showError(r.error);
        return;
      }
      setLoadFailed(false);
      setListing(r.data);
    },
    [base, container, listing],
  );

  useEffect(() => {
    if (data && container === null) setContainer(data.container);
  }, [data, container]);
  useEffect(() => {
    if (container) void list(null);
    // Only when the container changes (loadFiles(), selectContainer()).
  }, [container]);

  if (!data) return null;
  const dir = listing?.path ?? "/";

  /** An action that changes the folder: its toast, then the folder again. */
  async function change(label: string, body: Record<string, unknown>) {
    setBusy(label);
    const r = await post<{ message: string }>({ path: dir, ...body });
    setBusy(null);
    if (!r.ok) return showError(r.error);
    notify.success(r.data.message);
    await list(dir, "Loading files...");
  }

  async function openEditor(name: string) {
    setBusy("Opening file...");
    const r = await post<{ path: string; content: string }>({ action: "read", path: dir, name });
    setBusy(null);
    if (!r.ok) return showError(r.error);
    setEditor({ dir, name, path: r.data.path, content: r.data.content, language: guessLanguage(name) });
  }

  async function saveEditor() {
    if (!editor) return;
    setSaving(true);
    const r = await post<{ message: string }>({ action: "write", path: editor.dir, name: editor.name, content: editor.content });
    setSaving(false);
    if (!r.ok) return showError(r.error);
    notify.success(r.data.message);
    setEditor(null);
    await list(dir);
  }

  async function upload(file: File) {
    if (file.size > data!.limits.upload) {
      notify.error(`This file is larger than ${formatBytes(data!.limits.upload)} and cannot be uploaded here. Use the terminal or a volume instead.`);
      return;
    }
    setBusy("Uploading file...");
    const contentBase64 = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
    setBusy(null);
    await change("Uploading file...", { action: "upload", name: file.name, contentBase64 });
  }

  async function download(entry: FileEntry) {
    setBusy(entry.type === "dir" ? "Preparing folder download..." : "Preparing file download...");
    const r = await downloadFromEdge(`${base}/download?${downloadQuery(container!, dir, entry.name)}`, entry.type === "dir" ? `${entry.name}.tar.gz` : entry.name);
    setBusy(null);
    if (!r.ok) notify.error(r.message);
  }

  const ready = data.containerRunning && container !== null && listing !== null && !listing.shellUnavailable;

  const actions = ready ? (
    <>
      <input
        ref={uploadInput}
        type="file"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void upload(f);
        }}
      />
      <Button tooltip="Upload a file to this folder" onClick={() => uploadInput.current?.click()}>
        Upload
      </Button>
      <TableDropdown
        trigger={(open) => (
          <button type="button" className="button" aria-haspopup="menu" aria-expanded={open}>
            New
            <Reicon name="chevron-down" className="size-3.5" />
          </button>
        )}
      >
        {(close) => (
          <div className="contents" onClick={close}>
            <NameDialog
              title="New file"
              label="File name"
              placeholder="config.yml"
              submit="Create file"
              trigger={
                <button type="button" role="menuitem" className="listbox-option justify-start!">
                  <Reicon name="file" className="size-3.5 shrink-0" />
                  <span className="flex-1 text-left">New file</span>
                </button>
              }
              onSubmit={(name) => void change("Creating file...", { action: "create", name })}
            />
            <NameDialog
              title="New folder"
              label="Folder name"
              placeholder="plugins"
              submit="Create folder"
              trigger={
                <button type="button" role="menuitem" className="listbox-option justify-start!">
                  <Reicon name="folder" className="size-3.5 shrink-0" />
                  <span className="flex-1 text-left">New folder</span>
                </button>
              }
              onSubmit={(name) => void change("Creating folder...", { action: "mkdir", name })}
            />
          </div>
        )}
      </TableDropdown>
      <Button tooltip="Refresh this folder" onClick={() => void list(dir)}>
        Refresh
      </Button>
    </>
  ) : null;

  const badges = (
    <>
      <BetaBadge />
      {data.containerRunning && data.containers.length > 1 ? (
        <div className="-my-0.5 w-full sm:w-72">
          <Listbox
            id="file-browser-container"
            searchable
            searchPlaceholder="Search containers"
            options={data.containers.map((name) => ({ value: name, label: name }))}
            value={container}
            onChange={(name) => {
              setEditor(null);
              setListing(null);
              setContainer(name);
            }}
          />
        </div>
      ) : null}
    </>
  );

  let body: ReactNode;
  if (!data.containerRunning || container === null) {
    body = <Empty title="Container is not running" description={data.unavailable && data.unavailable !== "Container is not running." ? data.unavailable : "Start the container to browse its files."} iconName="folder" />;
  } else if (loadFailed) {
    body = (
      <>
        <Empty title="Could not load files" description="Check the server connection and try again." />
        <div className="flex justify-center pb-4">
          <Button onClick={() => void list(null)}>Retry</Button>
        </div>
      </>
    );
  } else if (listing === null) {
    body = (
      <div className="flex justify-center py-12">
        <Loading text="Loading files..." />
      </div>
    );
  } else if (listing.shellUnavailable) {
    body = <Empty title="File browser is not available" description={listing.message ?? "Freeploy cannot open the files of this container."} iconName="folder" />;
  } else {
    const crumbs = breadcrumbs(listing.path);
    body = (
      <div className="relative">
        {busy ? (
          <div className="absolute inset-0 z-10">
            <div className="flex h-full items-start justify-center">
              <div className="sticky top-[40vh] mt-12 inline-flex items-center gap-2 rounded-md bg-white px-3 py-1.5 text-[13px] text-neutral-500 shadow-sm ring-1 ring-black/5 dark:bg-coolgray-100 dark:text-fg-dim dark:ring-white/10">
                <Loading text={busy} />
              </div>
            </div>
          </div>
        ) : null}
        <div className={`transition-[filter,opacity] duration-150 motion-reduce:transition-none ${busy ? "pointer-events-none select-none blur-[2px] opacity-60" : ""}`}>
          <div className="flex flex-wrap items-center px-4 py-2.5 text-sm">
            {crumbs.map((c, i) => (
              <span key={c.path} className="contents">
                {i > 1 ? <span className="text-neutral-500">/</span> : null}
                <button
                  type="button"
                  className={i === crumbs.length - 1 ? "text-current font-medium cursor-default" : "cursor-pointer text-neutral-500 underline-offset-4 hover:text-current hover:underline"}
                  onClick={() => i !== crumbs.length - 1 && void list(c.path)}
                >
                  {c.label}
                </button>
              </span>
            ))}
          </div>
          <div
            onDragOver={(e: DragEvent) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={(e: DragEvent) => {
              e.preventDefault();
              setDragging(false);
            }}
            onDrop={(e: DragEvent) => {
              e.preventDefault();
              setDragging(false);
              const f = e.dataTransfer.files[0];
              if (f) void upload(f);
            }}
            className={`transition-[box-shadow] duration-150 ease-out motion-reduce:transition-none ${dragging ? "ring-2 ring-coollabs/40 dark:ring-white/30" : ""}`}
          >
            {listing.entries.length === 0 ? (
              <Empty size="sm" title="This folder is empty" description="Upload a file to get started." iconName="folder" />
            ) : (
              <div className="data-table w-full">
                <div className="data-table-header file-table-grid">
                  <span></span>
                  <span>Name</span>
                  <span>Perms</span>
                  <span>Owner</span>
                  <span>Group</span>
                  <span className="text-right">Size</span>
                  <span>Modified</span>
                  <span className="text-right">Actions</span>
                </div>
                {listing.entries.map((entry) => (
                  <div key={entry.name} className="data-table-row file-table-grid">
                    <div className="flex items-center">
                      <Reicon name={entry.type === "dir" ? "folder-filled" : "file"} className={`size-4 ${entry.type === "dir" ? "text-coollabs dark:text-neutral-200" : "text-neutral-500 opacity-70"}`} />
                    </div>
                    <div className="min-w-0">
                      {entry.type === "dir" ? (
                        <button type="button" className="block w-full cursor-pointer truncate text-left font-medium hover:text-coollabs hover:underline dark:hover:text-white" onClick={() => void list(childPath(listing.path, entry.name))}>
                          {entry.name}
                        </button>
                      ) : (
                        <span className="block truncate">{entry.name}</span>
                      )}
                    </div>
                    <div className="min-w-0">
                      <NameDialog
                        title="Change permissions"
                        label="Octal mode"
                        initial={entry.perms}
                        placeholder="644"
                        submit="Apply"
                        text={
                          <>
                            Set the octal permission mode for <span className="font-medium">{entry.name}</span>.
                          </>
                        }
                        trigger={
                          <button type="button" title="Edit permissions" className="cursor-pointer rounded-md px-1.5 py-0.5 font-mono text-xs text-neutral-500 hover:bg-black/5 hover:text-current dark:hover:bg-white/[0.06]">
                            {entry.perms || "-"}
                          </button>
                        }
                        onSubmit={(mode) => void change("Updating permissions...", { action: "chmod", name: entry.name, mode })}
                      />
                    </div>
                    <div className="min-w-0 truncate text-neutral-500">{entry.owner || "-"}</div>
                    <div className="min-w-0 truncate text-neutral-500">{entry.group || "-"}</div>
                    <div className="text-right text-neutral-500 tabular-nums">{entrySize(entry)}</div>
                    <div className="text-neutral-500 tabular-nums">{entryModified(entry.mtime)}</div>
                    <div className="flex items-center justify-end">
                      <TableDropdown
                        trigger={(open) => (
                          <button type="button" className="icon-button" title="File actions" aria-label="File actions" aria-haspopup="menu" aria-expanded={open}>
                            <Reicon name="dots-horizontal" className="size-4" />
                          </button>
                        )}
                      >
                        {(close) => (
                          <div className="contents">
                            {entry.type !== "dir" ? (
                              <button
                                type="button"
                                role="menuitem"
                                className="listbox-option justify-start!"
                                onClick={() => {
                                  close();
                                  void openEditor(entry.name);
                                }}
                              >
                                Edit
                              </button>
                            ) : null}
                            <button
                              type="button"
                              role="menuitem"
                              className="listbox-option justify-start!"
                              onClick={() => {
                                close();
                                void download(entry);
                              }}
                            >
                              Download
                            </button>
                            <div className="contents" onClick={close}>
                              <NameDialog
                                title="Rename"
                                label="New name"
                                initial={entry.name}
                                submit="Rename"
                                trigger={
                                  <button type="button" role="menuitem" className="listbox-option justify-start!">
                                    Rename
                                  </button>
                                }
                                onSubmit={(newName) => void change("Renaming...", { action: "rename", name: entry.name, newName })}
                              />
                            </div>
                            <div className="my-1 border-t border-neutral-200 dark:border-white/[0.08]" />
                            <div className="row-actions-danger contents" onClick={close}>
                              <ModalConfirmation
                                title="Delete this item?"
                                trigger={
                                  <button type="button" role="menuitem" className="listbox-option justify-start!">
                                    Delete
                                  </button>
                                }
                                actions={[`This permanently deletes ${entry.name} inside the container. This cannot be undone.`]}
                                confirmationText={null}
                                step2ButtonText="Delete"
                                onSubmit={async () => {
                                  await change(entry.type === "dir" ? "Deleting folder..." : "Deleting file...", { action: "delete", name: entry.name });
                                }}
                              />
                            </div>
                          </div>
                        )}
                      </TableDropdown>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <ResourceWorkspace data={data} orgId={me.team?.id} active="Files">
      <div className="min-w-0">
        <SettingsSection title="Files" helper="Browse and manage files inside the running container." flush badges={badges} actions={actions}>
          {body}
        </SettingsSection>
        <ModalInput title="Edit file" open={editor !== null} onOpenChange={(o) => !o && setEditor(null)} closeOutside={false}>
          {editor ? (
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                void saveEditor();
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <p className="truncate font-mono text-xs text-neutral-500">{editor.path}</p>
                {editor.language ? <span className="shrink-0 rounded-md bg-coollabs/10 px-1.5 py-0.5 font-mono text-[11px] text-coollabs dark:bg-white/[0.08] dark:text-neutral-200">{editor.language}</span> : null}
              </div>
              <div className="file-editor-text flex min-w-0 flex-col [&_textarea]:h-full [&_.form-control]:h-full">
                <FormTextarea id="file-editor" value={editor.content} onChange={(content) => setEditor({ ...editor, content })} rows={24} />
              </div>
              <div className="flex justify-end gap-2">
                <Button onClick={() => setEditor(null)}>Cancel</Button>
                <Button type="submit" highlighted disabled={saving}>
                  Save
                </Button>
              </div>
            </form>
          ) : null}
        </ModalInput>
      </div>
    </ResourceWorkspace>
  );
}

export function ContainerFilesPage({ kind }: { kind: ResourceKind }) {
  return (
    <Layout title="Projects" href="/projects" navHref="/projects" documentTitle="Files">
      <FilesContent kind={kind} />
    </Layout>
  );
}
