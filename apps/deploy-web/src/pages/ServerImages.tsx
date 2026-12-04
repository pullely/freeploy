// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/docker-images.blade.php and
// app/Livewire/Server/DockerImages.php (Apache-2.0), modified.
//
// /server/{uuid}/images: the Docker images on the server. load() reads nothing from a server that is not validated,
// so the list is its "No images found" state. DP-302: a validated server's images, the containers using them and the
// disk usage are read over the SSH executor, and an image no container uses can be deleted. A read that fails shows
// its error in the section (and Coolify's error toast), never "No images found". DP-331: the table's column sorts
// (setSort(): the first click of Created and Size sorts descending) and its pages of 10 (1–100 rows a page); with no
// sort the list keeps `docker image ls`'s order (newest first). A new search or sort goes back to the first page.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Layout } from "../layout/Layout";
import { Reicon } from "../components/Reicon";
import { Button, Callout, CopyButton, Empty, ModalConfirmation, SettingsSection, StatusBadge } from "../components/Coolify";
import { PAGER_BUTTON, PageSizeSelect } from "../components/CoolifyList";
import { limit, ServerWorkspace, useServerPage, type ServerPageData } from "./ServerChrome";
import { postJson, summarize } from "../lib/api";
import { notify } from "../lib/toast";
import { imagesListState, pageOf, shownImages, sortedImages, type DockerImageRow } from "../lib/server-pages";

interface ImagesAnswer {
  images: DockerImageRow[];
  usage: { size: string | null; reclaimable: string | null } | null;
}

/** <x-table.sort-header> over setSort(): the first click sorts by `first`, the next flips the direction. */
function SortHeader({ label, column, first = "asc", sort, onSort }: { label: string; column: string; first?: "asc" | "desc"; sort: string; onSort: (sort: string) => void }) {
  const asc = `${column}_asc`;
  const desc = `${column}_desc`;
  const firstValue = first === "desc" ? desc : asc;
  const otherValue = first === "desc" ? asc : desc;
  const sorted = sort === asc || sort === desc;
  return (
    <button
      type="button"
      onClick={() => onSort(sort === firstValue ? otherValue : firstValue)}
      aria-label={`Sort by ${label.toLowerCase()}${sort === asc ? ", sorted ascending" : sort === desc ? ", sorted descending" : ""}`}
      className={["table-sort-header group", sorted ? "is-sorted" : ""].filter(Boolean).join(" ")}
    >
      <span className="truncate">{label}</span>
      <svg className={["table-sort-header-icon", sorted ? "is-visible" : "", sort === desc ? "rotate-180" : ""].filter(Boolean).join(" ")} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" d="M6 15l6-6 6 6" />
      </svg>
    </button>
  );
}

function ServerImagesContent() {
  const title = useCallback((name: string) => `${limit(name, 10)} > Images | Freeploy`, []);
  const { me, base, data, act } = useServerPage<ServerPageData>("images", title);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("");
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(10);
  const [loaded, setLoaded] = useState(false);
  const [images, setImages] = useState<DockerImageRow[]>([]);
  const [usage, setUsage] = useState<ImagesAnswer["usage"]>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const r = await postJson<ImagesAnswer>(`${base}/images`, {});
    if (r.ok) {
      setImages(r.data.images);
      setUsage(r.data.usage);
      setError(null);
    } else {
      // handleError(): the error toast; the section keeps the message so the list never reads as empty.
      const message = summarize(r.error.messages);
      notify.error(message);
      setImages([]);
      setUsage(null);
      setError(message);
    }
    // finally { $this->loaded = true; }
    setLoaded(true);
  }, [base]);
  // wire:init="load"
  useEffect(() => {
    if (data) void load();
  }, [data, load]);
  const matching = useMemo(() => sortedImages(shownImages(images, search), sort), [images, search, sort]);
  const shown = pageOf(matching, page, perPage);
  if (!data) return null;
  const { server, canUpdate } = data;
  const state = imagesListState({ loaded, error, shown: shown.total, search });
  const onSort = (next: string) => {
    setSort(next);
    setPage(1);
  };
  return (
    <ServerWorkspace server={server} orgId={me.team?.id} active="docker-images" canUpdate={canUpdate}>
      <div className="application-settings-form w-full min-w-0">
        <SettingsSection
          id="server-docker-images-section"
          title="Images"
          helper="Docker images stored on this server. Images that no container uses can be deleted here."
          flush
          badges={
            usage ? (
              <>
                <StatusBadge label={`Total ${usage.size ?? ""}`} type="neutral" />
                <StatusBadge label={`Reclaimable ${usage.reclaimable ?? ""}`} type="warning" />
              </>
            ) : undefined
          }
          actions={
            <Button onClick={() => void load()}>
              <Reicon name="refresh" className="size-3.5" />
              Refresh
            </Button>
          }
        >
          <div className="border-b border-neutral-200 p-3 dark:border-white/[0.08]">
            <div className="relative w-full max-w-sm">
              <Reicon name="search" className="pointer-events-none absolute top-1/2 left-2.5 z-10 size-3.5 -translate-y-1/2 text-neutral-400 dark:text-fg-faint" />
              <input
                type="search"
                placeholder="Search images by repository, tag or ID"
                aria-label="Search images"
                value={search}
                onChange={(e) => {
                  // updatedSearch(): resetPage()
                  setSearch(e.target.value);
                  setPage(1);
                }}
                className="h-8! w-full rounded-lg! border-neutral-200! bg-white! py-0! pr-8! pl-8! text-[12px]! shadow-none! placeholder:text-neutral-400 focus:border-accent! focus:ring-0! dark:border-white/[0.08]! dark:bg-white/[0.035]! dark:text-fg! dark:placeholder:text-fg-faint"
              />
            </div>
          </div>
          {state === "loading" ? (
            <div role="status">
              <span className="sr-only">Reading images from the Docker daemon</span>
            </div>
          ) : state === "error" ? (
            <div className="p-6" role="alert">
              <Callout type="warning"title="Could not read the images on this server">
                {error}
              </Callout>
            </div>
          ) : state === "list" ? (
            <div className="overflow-x-auto">
              <div className="data-table">
                <div className="data-table-header server-images-table-grid">
                  <SortHeader label="Repository" column="repository" sort={sort} onSort={onSort} />
                  <SortHeader label="Tag" column="tag" sort={sort} onSort={onSort} />
                  <SortHeader label="Image ID" column="id" sort={sort} onSort={onSort} />
                  <SortHeader label="Created" column="created" first="desc" sort={sort} onSort={onSort} />
                  <SortHeader label="Size" column="size" first="desc" sort={sort} onSort={onSort} />
                  <SortHeader label="Used by" column="used" sort={sort} onSort={onSort} />
                  <span className="text-right">Actions</span>
                </div>
                {shown.rows.map((image) => (
                  <div key={image.reference} className="data-table-row server-images-table-grid border-b border-neutral-200 last:border-b-0 dark:border-white/[0.08]">
                    <div className="min-w-0 truncate text-[12px] font-medium text-neutral-950 dark:text-fg" title={image.repository}>
                      {image.repository}
                    </div>
                    <div className="min-w-0 truncate text-[11px] text-neutral-600 dark:text-fg-dim">{image.tag}</div>
                    <div className="flex min-w-0 items-center gap-1">
                      <span className="truncate font-mono text-[11px] text-neutral-600 dark:text-fg-dim">{image.short_id}</span>
                      <CopyButton value={image.id} label="Copy image ID" />
                    </div>
                    <div className="truncate text-[11px] text-neutral-600 dark:text-fg-dim">{image.created}</div>
                    <div className="text-[11px] text-neutral-600 dark:text-fg-dim">{image.size}</div>
                    <div className="min-w-0">
                      {image.containers.length === 0 ? (
                        <StatusBadge label="Unused" type="warning" />
                      ) : (
                        <span className="block truncate text-[11px] text-neutral-600 dark:text-fg-dim" title={image.containers.join(", ")}>
                          {image.containers.join(", ")}
                        </span>
                      )}
                    </div>
                    <div className="flex justify-end">
                      {image.containers.length === 0 && canUpdate ? (
                        <ModalConfirmation
                          title="Delete Docker Image?"
                          actions={[`Delete ${image.reference} from this server.`, "It has to be pulled or built again before it can be used."]}
                          confirmationText={image.reference}
                          confirmationLabel="Confirm by entering the image reference"
                          shortConfirmationLabel="Image"
                          step2ButtonText="Delete Image"
                          trigger={
                            <button type="button" className="icon-button shrink-0 text-red-500 hover:text-red-600 dark:text-red-400 dark:hover:text-red-300" title="Delete image" aria-label={`Delete ${image.reference}`}>
                              <Reicon name="trash" className="size-3.5" />
                            </button>
                          }
                          onSubmit={async () => {
                            if (await act("images/delete", { reference: image.reference })) await load();
                          }}
                        />
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
              <footer className="pager flex min-h-11 items-center justify-between border-t border-neutral-200 px-4 text-[11px] text-neutral-500 dark:border-white/[0.08] dark:text-fg-faint">
                <div className="flex items-center gap-3">
                  <span className="inline-flex h-7 items-center whitespace-nowrap tabular-nums">{`${shown.from}-${shown.to} of ${shown.total}`}</span>
                  <PageSizeSelect
                    value={perPage}
                    onChange={(size) => {
                      // updatedPerPage(): clamped, then resetPage()
                      setPerPage(size);
                      setPage(1);
                    }}
                    options={[10, 25, 50, 100]}
                  />
                </div>
                <div className="flex items-center gap-1">
                  <button type="button" className={PAGER_BUTTON} aria-label="Previous page" disabled={shown.page <= 1} onClick={() => setPage(shown.page - 1)}>
                    <Reicon name="arrow-right" className="size-3.5 rotate-180" />
                  </button>
                  <button type="button" className={PAGER_BUTTON} aria-label="Next page" disabled={shown.page >= shown.lastPage} onClick={() => setPage(shown.page + 1)}>
                    <Reicon name="arrow-right" className="size-3.5" />
                  </button>
                </div>
              </footer>
            </div>
          ) : (
            <div className="p-6">
              <Empty
                size="sm"
                title={state === "no-match" ? "No matching images" : "No images found"}
                description={state === "no-match" ? "Try another repository, tag or ID, or clear the search." : "Images pulled or built on this server will appear here."}
                iconName="layers"
              />
            </div>
          )}
        </SettingsSection>
      </div>
    </ServerWorkspace>
  );
}

export function ServerImagesPage() {
  return (
    <Layout title="Servers" href="/servers" navHref="/servers" documentTitle="Images">
      <ServerImagesContent />
    </Layout>
  );
}
