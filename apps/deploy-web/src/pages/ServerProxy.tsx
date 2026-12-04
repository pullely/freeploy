// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/proxy/{show,dynamic-configurations,
// certificates-show,certificates,logs}.blade.php, resources/views/livewire/server/navbar.blade.php (the proxy's
// actions), resources/views/livewire/project/shared/get-logs.blade.php and
// app/Livewire/Server/Proxy/{Show,DynamicConfigurations,CertificatesShow,Logs}.php, app/Livewire/Server/Navbar.php
// (Apache-2.0), modified.
//
// /server/{uuid}/proxy, /proxy/dynamic, /proxy/certificates and /proxy/logs. Each reads the server's proxy from its
// row (GET …/proxy). DP-209: the dynamic configurations are read, added, edited and deleted on the server over the SSH
// executor (DynamicConfigurations, NewDynamicConfiguration, DynamicConfigurationNavbar); the logs page shows the proxy
// container's last lines, or the read's error (DP-304). DP-305: the Configuration page shows, edits, saves and resets
// the proxy's docker-compose file over SSH (Server\Proxy's overview and file sections); a saved change applies on the
// proxy's next restart (the navbar's Restart Proxy), as the overview's callout says. Server\Proxy's Routing behavior
// section and Switch proxy are not ported yet. DP-303: TLS Certificates lists the certificates of Traefik's acme.json
// (and of Caddy's certificate store) read over SSH, without their keys. A server that is not validated shows Coolify's
// "Server validation required" (the logs page its empty log viewer, as GetLogs reads nothing from such a server).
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
import { certificatesListState, headline, logsReadState, proxyCanBeStopped, proxyConfigurationNotice, proxyConfigurationTitle, proxyHasCertificates, proxyStatusNotification, proxyTransitioning, type ProxyCertificateRow } from "../lib/server-pages";
import { postJson, summarize } from "../lib/api";
import { notify, toast } from "../lib/toast";

interface ProxyState {
  type: string | null;
  status: string | null;
  /** DP-305: the saved configuration differs from the applied one; the proxy waits for a restart. */
  configurationChanged?: boolean;
  restartRequired?: boolean;
}

interface ProxyData extends ServerPageData {
  proxy: ProxyState;
  proxySet: boolean;
}

export type ProxyPage = "configuration" | "dynamic-confs" | "certificates" | "logs";

const TITLES: Record<ProxyPage, string> = {
  configuration: "Proxy Configuration | Freeploy",
  "dynamic-confs": "Proxy Dynamic Configuration | Freeploy",
  certificates: "TLS Certificates | Freeploy",
  logs: "Proxy Logs | Freeploy",
};


/** DP-304: Traefik writes only errors to its container output (its default log level; the access log is a file). */
export const TRAEFIK_LOGS_HINT = "Traefik logs only errors here by default, so a proxy that serves traffic without errors can have none.";

/** <x-status-badge> of the proxy's status: str($status)->headline(), success while running. */
function ProxyStatus({ status }: { status: string | null }) {
  const s = status ?? "";
  return <StatusBadge label={headline(s)} type={s.includes("running") ? "success" : "neutral"} />;
}

/** DP-304: one read of a server container's logs (POST {base}/{path}): its lines, or its error. */
export async function readServerLogs(base: string, path: string): Promise<{ logs: string; error: string | null }> {
  return logsReadState(await postJson<{ logs: string }>(`${base}/${path}`, {}));
}

/**
 * <livewire:project.shared.get-logs> of one server container: the container's last lines, or the viewport's "No logs
 * yet" (with `emptyHint` under it). Refresh asks the API, which reads nothing from a server that is not functional;
 * DP-304: a read that fails shows its error in the viewport.
 */
export function LogsPanel({ load, emptyHint }: { load: () => Promise<{ logs: string; error: string | null }>; emptyHint?: string | undefined }) {
  const [logs, setLogs] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const refresh = useCallback(async () => {
    setLoading(true);
    const r = await load();
    setLoading(false);
    setLogs(r.logs);
    setError(r.error);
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
        {error !== null ? (
          <div className="runtime-log-empty" role="alert">
            <div>
              <p>Could not load the logs</p>
              <span>{error}</span>
            </div>
          </div>
        ) : lines.length === 0 ? (
          <div className="runtime-log-empty" role="status">
            <div>
              <p>No logs yet</p>
              <span>Logs will appear here when the container produces output.{emptyHint ? ` ${emptyHint}` : ""}</span>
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

/**
 * DP-303: Certificates (loadTraefikCertificates on x-init and Refresh): the proxy's certificates read over SSH — their
 * domains, resolver and expiry, never their keys — Coolify's "No TLS certificates found", or the read's error. Deleting
 * certificates and the acme.json backups are not ported.
 */
function TlsCertificates({ base, caddy }: { base: string; caddy: boolean }) {
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [certificates, setCertificates] = useState<ProxyCertificateRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    const r = await postJson<{ certificates: ProxyCertificateRow[] }>(`${base}/proxy/certificates`, {});
    if (r.ok) {
      setCertificates(r.data.certificates);
      setError(null);
    } else {
      // handleError(): the error toast; the section keeps the message so the page is never blank.
      const message = summarize(r.error.messages);
      notify.error(message);
      setCertificates([]);
      setError(message);
    }
    setLoading(false);
    setLoaded(true);
  }, [base]);
  useEffect(() => {
    void load();
  }, [load]);
  const state = certificatesListState({ loaded: loaded && !loading, error, count: certificates.length });
  return (
    <div className="application-settings-form flex w-full flex-col gap-6">
      <SettingsSection
        id="server-proxy-certificates-section"
        title="TLS certificates"
        helper={
          caddy
            ? "Review certificates stored in Caddy's certificate store on this server. Caddy renews them while a route uses their domain."
            : "Review certificates stored in Traefik's acme.json file. Traefik renews every certificate in this file, also when no route uses its domain any more."
        }
        actions={
          <Button disabled={loading} onClick={() => void load()}>
            Refresh
          </Button>
        }
      >
        {state === "loading" ? (
          <div role="status" className="p-4">
            <Loading />
            <span className="sr-only">Reading the TLS certificates on the server</span>
          </div>
        ) : state === "error" ? (
          <div role="alert">
            <Callout type="warning" title="Could not read the TLS certificates on this server">
              {error}
            </Callout>
          </div>
        ) : state === "empty" ? (
          <Empty size="sm" title="No TLS certificates found" description={caddy ? "Caddy's certificate store does not contain certificates." : "Traefik's ACME storage does not contain certificate entries."} iconName="shield-star" />
        ) : (
          <div className="overflow-hidden rounded-lg ring-1 ring-neutral-200 dark:ring-white/[0.08]">
            <div className="overflow-x-auto">
              <table className="w-full min-w-3xl">
                <thead>
                  <tr>
                    <th>Domain</th>
                    <th>{caddy ? "Issuer" : "Resolver"}</th>
                    <th>Alternative names</th>
                    <th>Expires</th>
                  </tr>
                </thead>
                <tbody>
                  {certificates.map((c) => (
                    <tr key={c.id}>
                      <td className="font-medium text-neutral-950 dark:text-fg">{c.main_domain}</td>
                      <td>
                        <span className="font-mono text-xs">{c.resolver}</span>
                        {c.store ? <span className="text-xs text-neutral-500 dark:text-fg-dim"> ({c.store})</span> : null}
                      </td>
                      <td>
                        {c.sans.length > 0 ? (
                          <div className="flex max-w-md flex-wrap gap-1">
                            {c.sans.map((d) => (
                              <span key={d} className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-xs text-neutral-700 dark:bg-white/[0.06] dark:text-fg-dim">
                                {d}
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="text-neutral-500 dark:text-fg-dim">None</span>
                        )}
                      </td>
                      <td>{c.expires_at ?? "Unknown"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </SettingsSection>
    </div>
  );
}

interface LoadedConfiguration {
  configuration: string | null;
  path: string | null;
  proxy: ProxyState;
}

/**
 * DP-305: Server\Proxy (proxy.blade.php) — the overview (the proxy's type and whether its saved configuration is the
 * running one) and, for Traefik and Caddy, the configuration file: loadProxyConfiguration on mount (no contents for a
 * member who may not update the server), Save (submit) and Reset configuration (resetProxyConfiguration, confirmed with
 * the server's name). The answers' proxy state updates the overview.
 */
function ProxyConfiguration(props: { serverName: string; proxy: ProxyState; canUpdate: boolean; act: <R extends object>(action: string, body?: unknown) => Promise<R | null>; reload: () => Promise<void> }) {
  const { act, reload } = props;
  const fileTitle = proxyConfigurationTitle(props.proxy.type);
  const [loaded, setLoaded] = useState<LoadedConfiguration | null>(null);
  const [value, setValue] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const apply = useCallback(
    (r: LoadedConfiguration | null, refresh: boolean) => {
      if (!r) return;
      setLoaded(r);
      setValue(r.configuration ?? "");
      if (refresh) void reload();
    },
    [reload],
  );
  useEffect(() => {
    if (!fileTitle) return;
    setLoading(true);
    void act<LoadedConfiguration>("proxy/configuration").then((r) => {
      setLoading(false);
      apply(r, false);
    });
  }, [fileTitle, act, apply]);
  const notice = proxyConfigurationNotice(props.proxy);
  const configuration = loaded?.configuration ?? null;
  return (
    <div className="application-settings-form flex w-full flex-col gap-6">
      <SettingsSection id="server-proxy-overview-section" title="Proxy configuration" helper="Configure the reverse proxy and request handling for this server." actions={<ProxyStatus status={props.proxy.status} />}>
        {notice.type === "warning" ? (
          <Callout type="warning" title={notice.title}>
            {notice.text}
          </Callout>
        ) : (
          <div className="flex items-start gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-neutral-500 dark:bg-white/[0.06] dark:text-fg-dim">
              <Reicon name="servers" className="size-4" />
            </div>
            <div>
              <p className="text-sm font-medium text-neutral-950 dark:text-fg">{headline(props.proxy.type ?? "")}</p>
              <p className="mt-1 text-xs text-neutral-500 dark:text-fg-dim">{notice.text}</p>
            </div>
          </div>
        )}
      </SettingsSection>
      {fileTitle ? (
        <SettingsSection
          id="server-proxy-file-section"
          title={fileTitle}
          helper="Edit the generated proxy compose configuration used on this server."
          actions={
            props.canUpdate && configuration ? (
              <ModalConfirmation
                title="Reset Proxy Configuration?"
                buttonTitle="Reset configuration"
                actions={["Reset the proxy configuration to Freeploy defaults.", "Remove custom ports, entrypoints, and other manual changes."]}
                confirmationText={props.serverName}
                confirmationLabel="Confirm by entering the server name"
                shortConfirmationLabel="Server Name"
                step2ButtonText="Reset Configuration"
                trigger={<Button disabled={busy}>Reset configuration</Button>}
                onSubmit={async () => {
                  setBusy(true);
                  apply(await act<LoadedConfiguration>("proxy/configuration/reset"), true);
                  setBusy(false);
                }}
              />
            ) : null
          }
        >
          {loading && loaded === null ? <Loading text="Loading proxy configuration" /> : null}
          {configuration !== null ? (
            <form
              className="mt-4 flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                setBusy(true);
                void act<LoadedConfiguration>("proxy/configuration/save", { configuration: value }).then((r) => {
                  setBusy(false);
                  apply(r, true);
                });
              }}
            >
              <FormTextarea id="proxySettings" label={`Configuration file · ${loaded?.path ?? ""}`} rows={30} value={value} onChange={setValue} disabled={!props.canUpdate || busy} />
              {props.canUpdate ? (
                <div className="flex justify-end">
                  <Button type="submit" disabled={busy || value === configuration}>
                    {busy ? "Updating proxy configuration…" : "Save"}
                  </Button>
                </div>
              ) : null}
            </form>
          ) : null}
        </SettingsSection>
      ) : null}
    </div>
  );
}

function ServerProxyContent({ page }: { page: ProxyPage }) {
  const title = useCallback(() => TITLES[page], [page]);
  const { me, base, data, act, reload } = useServerPage<ProxyData>("proxy", title);
  const loadLogs = useCallback(() => readServerLogs(base, "proxy/logs"), [base]);
  // DynamicConfigurations and TlsCertificates (DP-303) load themselves.
  const withCertificates = proxyHasCertificates(data?.proxy.type);

  if (!data) return null;
  const { server, proxy, canUpdate } = data;
  const sub: ServerSubMenu = page;

  let content;
  if (page === "configuration") {
    content = server.isFunctional ? (
      <ProxyConfiguration serverName={server.name} proxy={proxy} canUpdate={canUpdate} act={act} reload={reload} />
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
      server.isFunctional && withCertificates ? (
        <TlsCertificates base={base} caddy={proxy.type === "CADDY"} />
      ) : (
        <div className="application-settings-form w-full">
          <SettingsSection title="TLS certificates" helper="Review certificates stored by the proxy for this server.">
            <Empty
              size="sm"
              title={server.isFunctional ? "Traefik or Caddy required" : "Server validation required"}
              description={server.isFunctional ? "TLS certificates are listed for the Traefik and Caddy proxies." : "Validate this server before viewing its TLS certificates."}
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
            <LogsPanel load={loadLogs} emptyHint={proxy.type === "TRAEFIK" ? TRAEFIK_LOGS_HINT : undefined} />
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
