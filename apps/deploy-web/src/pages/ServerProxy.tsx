// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/proxy/{show,dynamic-configurations,
// certificates-show,certificates,logs}.blade.php, resources/views/livewire/server/navbar.blade.php (the proxy's
// actions), resources/views/livewire/project/shared/get-logs.blade.php and
// app/Livewire/Server/Proxy/{Show,DynamicConfigurations,CertificatesShow,Logs}.php, app/Livewire/Server/Navbar.php
// (Apache-2.0), modified.
//
// /server/{uuid}/proxy, /proxy/dynamic, /proxy/certificates and /proxy/logs. Each reads the server's proxy from its
// row (GET …/proxy). DP-209: the dynamic configurations are read, added, edited and deleted on the server over the SSH
// executor (DynamicConfigurations, NewDynamicConfiguration, DynamicConfigurationNavbar). What else Coolify reads on the
// server — the proxy's configuration file, Traefik's acme.json and the proxy container's logs — answers that it is not
// available yet. A server that is not validated shows Coolify's "Server validation required" (the
// logs page its empty log viewer, as GetLogs reads nothing from such a server).
//
// The navbar's proxy actions (DP-129) sit above every proxy page for a server whose proxy is set and a member who may
// update it: Start Proxy, or Restart Proxy and Stop Proxy (each confirmed, with Coolify's dialogs), and Refresh Proxy
// Status. The start, restart and stop run in the server's Workflow; the page asks for the status again while it
// changes and shows Coolify's toasts of the change.
import { useCallback, useEffect, useRef, useState } from "react";
import { Layout } from "../layout/Layout";
import { Reicon } from "../components/Reicon";
import { Button, Callout, Empty, FormInput, FormTextarea, Loading, ModalConfirmation, ModalInput, SettingsSection, StatusBadge } from "../components/Coolify";
import { ServerWorkspace, useServerPage, ValidationRequired, type ServerPageData, type ServerSubMenu } from "./ServerChrome";
import { headline, proxyCanBeStopped, proxyStatusNotification, proxyTransitioning } from "../lib/server-pages";
import { toast } from "../lib/toast";

interface ProxyData extends ServerPageData {
  proxy: { type: string | null; status: string | null };
  proxySet: boolean;
}

export type ProxyPage = "configuration" | "dynamic-confs" | "certificates" | "logs";

const TITLES: Record<ProxyPage, string> = {
  configuration: "Proxy Configuration | Freeploy",
  "dynamic-confs": "Proxy Dynamic Configuration | Freeploy",
  certificates: "TLS Certificates | Freeploy",
  logs: "Proxy Logs | Freeploy",
};

/** Freeploy's: the proxy component (Server\Proxy) loads and saves its configuration file over SSH. */
export const PROXY_CONFIGURATION_UNAVAILABLE = "Reading the proxy configuration on the server needs the SSH executor, which is not available yet.";

/** <x-status-badge> of the proxy's status: str($status)->headline(), success while running. */
function ProxyStatus({ status }: { status: string | null }) {
  const s = status ?? "";
  return <StatusBadge label={headline(s)} type={s.includes("running") ? "success" : "neutral"} />;
}

/**
 * <livewire:project.shared.get-logs> without a container to read: the viewport's "No logs yet". Refresh asks the
 * API, which reads nothing from a server that is not functional and answers that a functional one needs the executor.
 */
export function LogsPanel({ load }: { load: () => Promise<string | null> }) {
  const [logs, setLogs] = useState("");
  const [loading, setLoading] = useState(false);
  const refresh = useCallback(async () => {
    setLoading(true);
    const text = await load();
    setLoading(false);
    if (text !== null) setLogs(text);
  }, [load]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const lines = logs.split("\n").filter((l) => l !== "");
  return (
    <div className="w-full min-w-0">
      <div className="flex items-center justify-end gap-1 border-b border-neutral-200 px-3 py-2 dark:border-white/[0.08]">
        <button type="button" title="Refresh Logs" className="icon-button" onClick={() => void refresh()} disabled={loading}>
          <Reicon name="refresh" className="size-3.5" />
        </button>
      </div>
      <div className="runtime-log-viewport logs-viewer-viewport relative flex min-w-0 w-full flex-col overflow-x-hidden overflow-y-auto scrollbar max-h-[min(40rem,70dvh)] sm:max-h-[40rem]">
        {lines.length === 0 ? (
          <div className="runtime-log-empty" role="status">
            <div>
              <p>No logs yet</p>
              <span>Logs will appear here when the container produces output.</span>
            </div>
          </div>
        ) : (
          <div id="logs" className="runtime-log-text-view font-logs max-w-full cursor-default text-[11px] leading-relaxed sm:text-xs">
            {lines.map((line, i) => (
              <div key={i} data-log-line className="log-line logs-viewer-line">
                <span data-line-text className="logs-viewer-line-text">
                  {line}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** How often, and how many times, the page asks for the proxy's status after an action. */
const POLL_MS = 3000;
const POLL_TIMES = 40;

/**
 * The navbar's proxy actions: Start Proxy (checkProxy, then startProxy), or Restart Proxy and Stop Proxy behind
 * Coolify's confirmations, and Refresh Proxy Status. After one the page reloads the proxy's status until it settles.
 */
function ProxyActions({ status, act, reload }: { status: string | null; act: <R extends object>(action: string) => Promise<R | null>; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [polls, setPolls] = useState(0);
  const previous = useRef(status);
  useEffect(() => {
    const note = proxyStatusNotification(previous.current, status);
    if (note) toast(note.message, { type: note.type === "error" ? "danger" : note.type });
    previous.current = status;
  }, [status]);
  useEffect(() => {
    if (polls <= 0) return;
    const timer = setTimeout(() => {
      void reload();
      // Ask a few times even before the Workflow marks the change, then until the status settles.
      setPolls((n) => (n > POLL_TIMES - 3 || proxyTransitioning(status) ? n - 1 : 0));
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [polls, status, reload]);
  async function run(action: string) {
    setBusy(true);
    const r = await act<{ proxy?: { status: string | null } }>(action);
    setBusy(false);
    await reload();
    if (r && action !== "proxy/check") setPolls(POLL_TIMES);
  }
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 px-1">
      {proxyCanBeStopped(status) ? (
        <>
          <ModalConfirmation
            title="Confirm Proxy Restart?"
            buttonTitle="Restart Proxy"
            actions={["This proxy will be stopped and started again.", "All resources hosted on Freeploy will be unavailable during the restart."]}
            confirmationText={null}
            step2ButtonText="Restart Proxy"
            trigger={
              <Button disabled={busy}>
                <Reicon name="restart" className="size-3.5" />
                Restart Proxy
              </Button>
            }
            onSubmit={() => run("proxy/restart")}
          />
          <ModalConfirmation
            title="Confirm Proxy Stopping?"
            buttonTitle="Stop Proxy"
            actions={["The Freeploy proxy will be stopped.", "All resources hosted on Freeploy will be unavailable."]}
            confirmationText={null}
            step2ButtonText="Stop Proxy"
            trigger={
              <Button error disabled={busy}>
                <Reicon name="stop-circle" className="size-3.5" />
                Stop Proxy
              </Button>
            }
            onSubmit={() => run("proxy/stop")}
          />
        </>
      ) : (
        <Button highlighted disabled={busy} onClick={() => void run("proxy/start")}>
          <Reicon name="play-circle" className="size-3.5" />
          Start Proxy
        </Button>
      )}
      <Button disabled={busy} onClick={() => void run("proxy/check")}>
        <Reicon name="refresh" className="size-3.5 opacity-70" />
        Refresh Proxy Status
      </Button>
    </div>
  );
}

interface DynamicFile {
  key: string;
  name: string;
  content: string | null;
}

/** dynamic-configurations.blade.php: the files Freeploy (Coolify) manages show a badge instead of Edit and Delete. */
const MANAGED_CONFIGURATIONS = ["coolify.yaml", "Caddyfile", "coolify.caddy", "default_redirect_503.yaml", "default_redirect_503.caddy"];

/** new-dynamic-configuration.blade.php: the filename and the configuration, saved over SSH. */
function DynamicConfigurationForm(props: { initial?: { fileName: string; value: string }; newFile: boolean; act: <R extends object>(action: string, body?: unknown) => Promise<R | null>; onSaved: () => void }) {
  const [fileName, setFileName] = useState(props.initial?.fileName ?? "");
  const [value, setValue] = useState(props.initial?.value ?? "");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="flex flex-col w-full gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        void props.act("proxy/dynamic/save", { fileName, value, newFile: props.newFile }).then((r) => {
          setBusy(false);
          if (r) props.onSaved();
        });
      }}
    >
      <FormInput id="fileName" label="Filename" required value={fileName} onChange={setFileName} />
      <FormTextarea id="value" label="Configuration" required rows={20} value={value} onChange={setValue} />
      <Button type="submit" disabled={busy}>
        Save
      </Button>
    </form>
  );
}

/**
 * DynamicConfigurations: Reload and + Add, then one section per file of the proxy's dynamic folder (its contents for
 * members who may update the server), with Edit and Delete (DynamicConfigurationNavbar) for the files Coolify does not
 * manage.
 */
function DynamicConfigurations({ canUpdate, act }: { canUpdate: boolean; act: <R extends object>(action: string, body?: unknown) => Promise<R | null> }) {
  const [files, setFiles] = useState<DynamicFile[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    const r = await act<{ files: DynamicFile[]; warning?: string }>("proxy/dynamic");
    setLoading(false);
    if (!r) return;
    if (r.warning) toast(r.warning, { type: "warning" });
    setFiles(r.files);
  }, [act]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <>
      <div className="flex flex-wrap items-center justify-end gap-3 px-1">
        <div className="flex items-center gap-2">
          <Button onClick={() => void load()} disabled={loading}>
            <Reicon name="refresh" className="size-3.5" />
            Reload
          </Button>
          {canUpdate ? (
            <ModalInput title="New Dynamic Configuration" open={adding} onOpenChange={setAdding} trigger={<Button>+ Add</Button>}>
              <DynamicConfigurationForm
                newFile
                act={act}
                onSaved={() => {
                  setAdding(false);
                  void load();
                }}
              />
            </ModalInput>
          ) : null}
        </div>
      </div>
      {loading && files === null ? <Loading text="Loading dynamic configurations" /> : null}
      {files && files.length > 0 ? (
        files.map((file) => (
          <SettingsSection
            key={file.key}
            title={file.name}
            actions={
              MANAGED_CONFIGURATIONS.includes(file.name) ? (
                <StatusBadge label="Managed" type="neutral" />
              ) : canUpdate ? (
                <div className="flex items-center gap-2">
                  <ModalInput title="Edit Configuration" open={editing === file.key} onOpenChange={(open) => setEditing(open ? file.key : null)} trigger={<Button>Edit</Button>}>
                    <DynamicConfigurationForm
                      initial={{ fileName: file.name, value: file.content ?? "" }}
                      newFile={false}
                      act={act}
                      onSaved={() => {
                        setEditing(null);
                        void load();
                      }}
                    />
                  </ModalInput>
                  <Button error onClick={() => void act("proxy/dynamic/delete", { fileName: file.key }).then((r) => r && load())}>
                    Delete
                  </Button>
                </div>
              ) : null
            }
          >
            {canUpdate ? (
              <FormTextarea id={`contents-${file.key}`} disabled rows={8} value={file.content ?? ""} onChange={() => undefined} />
            ) : (
              <p className="text-xs text-neutral-500 dark:text-fg-dim">You do not have permission to view the contents of this configuration.</p>
            )}
          </SettingsSection>
        ))
      ) : files !== null ? (
        <SettingsSection title="Dynamic configurations">
          <Empty size="sm" title="No dynamic configurations" description="Add a configuration file to extend the proxy at runtime." iconName="file-content" />
        </SettingsSection>
      ) : null}
    </>
  );
}

function ServerProxyContent({ page }: { page: ProxyPage }) {
  const title = useCallback(() => TITLES[page], [page]);
  const { me, data, act, reload } = useServerPage<ProxyData>("proxy", title);
  const loadLogs = useCallback(async () => (await act<{ logs: string }>("proxy/logs"))?.logs ?? null, [act]);
  // DynamicConfigurations::initLoadDynamicConfigurations and Certificates' x-init: the first load.
  const functional = data?.server.isFunctional ?? false;
  const traefik = data?.proxy.type === "TRAEFIK";
  useEffect(() => {
    if (!functional) return;
    // DynamicConfigurations loads its files itself (DP-209).
    if (page === "certificates" && traefik) void act("proxy/certificates");
  }, [functional, traefik, page, act]);

  if (!data) return null;
  const { server, proxy, canUpdate } = data;
  const sub: ServerSubMenu = page;

  let content;
  if (page === "configuration") {
    content = server.isFunctional ? (
      <div className="application-settings-form flex w-full flex-col gap-6">
        <SettingsSection id="server-proxy-overview-section" title="Proxy configuration" helper="Configure the reverse proxy and request handling for this server." actions={<ProxyStatus status={proxy.status} />}>
          <Callout type="warning" title="Not available yet">
            {PROXY_CONFIGURATION_UNAVAILABLE}
          </Callout>
        </SettingsSection>
      </div>
    ) : (
      <ValidationRequired title="Proxy" helper="Configure the reverse proxy for this server." description="Validate this server before configuring its proxy." iconName="servers" />
    );
  } else if (page === "dynamic-confs") {
    content = (
      <div className="application-settings-form flex w-full flex-col gap-6">
        {server.isFunctional ? (
          <DynamicConfigurations canUpdate={canUpdate} act={act} />
        ) : (
          <SettingsSection title="Dynamic configurations" helper="Manage additional runtime proxy configuration.">
            <Empty size="sm" title="Server validation required" description="Validate this server before loading proxy configuration." iconName="file-content" />
          </SettingsSection>
        )}
      </div>
    );
  } else if (page === "certificates") {
    content =
      server.isFunctional && traefik ? (
        <div className="application-settings-form flex w-full flex-col gap-6">
          <SettingsSection
            id="server-proxy-certificates-section"
            title="TLS certificates"
            helper="Review certificates stored in Traefik's acme.json file. Traefik renews every certificate in this file, also when no route uses its domain any more. Deleting an entry removes it from local ACME storage. It does not revoke the certificate at the certificate authority. If a route still uses the domain, Traefik requests a new certificate after the restart."
            actions={<Button onClick={() => void act("proxy/certificates")}>Refresh</Button>}
          />
        </div>
      ) : (
        <div className="application-settings-form w-full">
          <SettingsSection title="TLS certificates" helper="Review certificates stored by Traefik for this server.">
            <Empty
              size="sm"
              title={server.isFunctional ? "Traefik required" : "Server validation required"}
              description={server.isFunctional ? "TLS certificate management is available for the Traefik proxy." : "Validate this server before viewing its TLS certificates."}
              iconName="servers"
            />
          </SettingsSection>
        </div>
      );
  } else {
    content = (
      <div className="application-settings-form w-full">
        <SettingsSection
          title="Proxy logs"
          helper="Search, filter, follow, copy, or download recent output from the Freeploy proxy container."
          flush
          className="logs-settings-section"
          actions={<ProxyStatus status={proxy.status} />}
        >
          <div className="settings-log-panel">
            <LogsPanel load={loadLogs} />
          </div>
        </SettingsSection>
      </div>
    );
  }

  return (
    <ServerWorkspace server={server} orgId={me.team?.id} active="proxy" activeSub={sub} canUpdate={canUpdate} proxy={{ type: proxy.type, proxySet: data.proxySet }}>
      {data.proxySet && canUpdate ? (
        <div className="mb-4 w-full">
          <ProxyActions status={proxy.status} act={act} reload={reload} />
        </div>
      ) : null}
      {content}
    </ServerWorkspace>
  );
}

export function ServerProxyPage({ page }: { page: ProxyPage }) {
  return (
    <Layout title="Servers" href="/servers" navHref="/servers" documentTitle="Proxy">
      <ServerProxyContent page={page} />
    </Layout>
  );
}
