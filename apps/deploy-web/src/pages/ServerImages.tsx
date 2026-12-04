// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/docker-images.blade.php and
// app/Livewire/Server/DockerImages.php (Apache-2.0), modified.
//
// /server/{uuid}/images: the Docker images on the server. load() reads nothing from a server that is not validated,
// so the list is its "No images found" state. DP-302: a validated server's images, the containers using them and the
// disk usage are read over the SSH executor, and an image no container uses can be deleted. A read that fails shows
// its error in the section (and Coolify's error toast), never "No images found". The column sorts and pages of
// Coolify's table are not ported: the list keeps `docker image ls`'s order (newest first).
import { useCallback, useEffect, useState } from "react";
import { Layout } from "../layout/Layout";
import { Reicon } from "../components/Reicon";
import { Button, Callout, CopyButton, Empty, ModalConfirmation, SettingsSection, StatusBadge } from "../components/Coolify";
import { limit, ServerWorkspace, useServerPage, type ServerPageData } from "./ServerChrome";
import { postJson, summarize } from "../lib/api";
import { notify } from "../lib/toast";
import { imagesListState, shownImages, type DockerImageRow } from "../lib/server-pages";

interface ImagesAnswer {
  images: DockerImageRow[];
  usage: { size: string | null; reclaimable: string | null } | null;
}

function ServerImagesContent() {
  const title = useCallback((name: string) => `${limit(name, 10)} > Images | Freeploy`, []);
  const { me, base, data, act } = useServerPage<ServerPageData>("images", title);
  const [search, setSearch] = useState("");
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
  if (!data) return null;
  const { server, canUpdate } = data;
  const shown = shownImages(images, search);
  const state = imagesListState({ loaded, error, shown: shown.length, search });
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
                onChange={(e) => setSearch(e.target.value)}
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
                  <span>Repository</span>
                  <span>Tag</span>
                  <span>Image ID</span>
                  <span>Created</span>
                  <span>Size</span>
                  <span>Used by</span>
                  <span className="text-right">Actions</span>
                </div>
                {shown.map((image) => (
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
