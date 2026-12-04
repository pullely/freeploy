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
// proxy's next restart (the navbar's Restart Proxy), as the overview's callout says. DP-329: Server\Proxy's Routing
// behavior section, Switch proxy (and the choice of a proxy) and the Traefik version callouts. DP-303: TLS Certificates lists the certificates of Traefik's acme.json
// (and of Caddy's certificate store) read over SSH, without their keys; DP-331: with Traefik's "Not used" flag,
// deleting certificates and the acme.json backups. A server that is not validated shows Coolify's
// "Server validation required" (the logs page its empty log viewer, as GetLogs reads nothing from such a server).
//
// The navbar's proxy actions (DP-129) sit above every proxy page for a server whose proxy is set and a member who may
// update it: Start Proxy, or Restart Proxy and Stop Proxy (each confirmed, with Coolify's dialogs), and Refresh Proxy
// Status. The start, restart and stop run in the server's Workflow; the page asks for the status again while it
// changes and shows Coolify's toasts of the change.
import { useCallback, useEffect, useRef, useState } from "react";
import { Layout } from "../layout/Layout";
import { Reicon } from "../components/Reicon";
import { Button, Callout, Empty, FormInput, FormTextarea, Listbox, Loading, ModalConfirmation, ModalInput, SettingsSection, StatusBadge } from "../components/Coolify";
import { ServerWorkspace, useServerPage, ValidationRequired, type ServerPageData, type ServerSubMenu } from "./ServerChrome";
import { certificatesListState, deleteUnusedActions, unusedCertificates, type AcmeBackupRow, headline, logsReadState, PROXY_OPTIONS, proxySwitchConfirmable, traefikCallouts, type TraefikNotices, proxyCanBeStopped, proxyConfigurationNotice, proxyConfigurationTitle, proxyHasCertificates, proxyStatusNotification, proxyTransitioning, type ProxyCertificateRow } from "../lib/server-pages";
import { postJson, summarize } from "../lib/api";
import { notify, toast } from "../lib/toast";
import { formatBytes } from "../lib/metrics";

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
  /** DP-329: Routing behavior, whether the server is in a Swarm, and the version callouts. */
  routing: Routing;
  isSwarm: boolean;
  traefik: TraefikNotices;
  outdatedCaddyImage: string | null;
}

/** Server\Proxy's Switch proxy while the proxy runs: the button's error toast. */
const PROXY_STOP_FIRST = "The running proxy must be stopped before switching.";
/** Server::RECOMMENDED_CADDY_PROXY_IMAGE */
const RECOMMENDED_CADDY_PROXY_IMAGE = "lucaslorentz/caddy-docker-proxy:2.13-alpine";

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
 * domains, resolver and expiry, never their keys — Coolify's "No TLS certificates found", or the read's error. DP-331:
 * a Traefik certificate that nothing uses shows "Not used"; a member who may update the server deletes one (confirmed
 * with its domain) or all unused ones, and restores or deletes the acme.json backups Freeploy keeps (the last ten); the
 * page says when the proxy needs a restart for the change.
 */
function TlsCertificates({ base, caddy, canUpdate, act }: { base: string; caddy: boolean; canUpdate: boolean; act: <R extends object>(action: string, body?: unknown) => Promise<R | null> }) {
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [certificates, setCertificates] = useState<ProxyCertificateRow[]>([]);
  const [backups, setBackups] = useState<AcmeBackupRow[]>([]);
  const [restartRequired, setRestartRequired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    const r = await postJson<{ certificates: ProxyCertificateRow[]; backups?: AcmeBackupRow[]; restartRequired?: boolean }>(`${base}/proxy/certificates`, {});
    if (r.ok) {
      setCertificates(r.data.certificates);
      setBackups(r.data.backups ?? []);
      setRestartRequired(r.data.restartRequired === true);
      setError(null);
    } else {
      // handleError(): the error toast; the section keeps the message so the page is never blank.
      const message = summarize(r.error.messages);
      notify.error(message);
      setCertificates([]);
      setBackups([]);
      setError(message);
    }
    setLoading(false);
    setLoaded(true);
  }, [base]);
  useEffect(() => {
    void load();
  }, [load]);
  /** An action, then the list read again (Coolify's components reload theirs). */
  const run = async (action: string, body: unknown = {}) => {
    if (await act(action, body)) await load();
  };
  const state = certificatesListState({ loaded: loaded && !loading, error, count: certificates.length });
  const unused = unusedCertificates(certificates);
  const manage = canUpdate && !caddy;
  return (
    <div className="application-settings-form flex w-full flex-col gap-6">
      {restartRequired ? (
        <Callout type="warning" title="Restart required">
          Restart the proxy to apply TLS certificate changes.
        </Callout>
      ) : null}
      <SettingsSection
        id="server-proxy-certificates-section"
        title="TLS certificates"
        helper={
          caddy
            ? "Review certificates stored in Caddy's certificate store on this server. Caddy renews them while a route uses their domain."
            : "Review certificates stored in Traefik's acme.json file. Traefik renews every certificate in this file, also when no route uses its domain any more. Deleting an entry removes it from local ACME storage. It does not revoke the certificate at the certificate authority. If a route still uses the domain, Traefik requests a new certificate after the restart."
        }
        actions={
          <>
            {manage && unused.length > 0 ? (
              <ModalConfirmation
                title="Delete Unused TLS Certificates?"
                buttonTitle={`Delete unused (${unused.length})`}
                actions={deleteUnusedActions(unused)}
                warningMessage="The proxy keeps using the certificates until you restart it. If a route still uses a domain, Traefik requests a new certificate after the restart. You can restore the backup below to undo this."
                step2ButtonText="Delete Certificates"
                confirmationText={null}
                trigger={<Button error>{`Delete unused (${unused.length})`}</Button>}
                onSubmit={() => run("proxy/certificates/delete-unused")}
              />
            ) : null}
            <Button disabled={loading} onClick={() => void load()}>
              Refresh
            </Button>
          </>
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
                    {manage ? <th className="text-right">Actions</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {certificates.map((c) => (
                    <tr key={c.id}>
                      <td className="font-medium text-neutral-950 dark:text-fg">
                        <div className="flex flex-col items-start gap-1">
                          {c.main_domain}
                          {c.in_use === false ? (
                            <span title="No route and no resource on this server uses this domain. Traefik renews the certificate until you delete it.">
                              <StatusBadge label="Not used" type="warning" />
                            </span>
                          ) : null}
                        </div>
                      </td>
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
                      {manage ? (
                        <td>
                          <div className="flex justify-end">
                            <ModalConfirmation
                              title="Delete TLS Certificate?"
                              actions={["Save the current acme.json as a backup that you can restore below.", `Delete the certificate for ${c.main_domain} from acme.json.`]}
                              warningMessage="The proxy keeps using the certificate until you restart it. If a route still uses the domain, Traefik requests a new certificate after the restart. You can restore the backup below to undo this."
                              confirmationText={c.main_domain}
                              confirmationLabel="Confirm by entering the domain"
                              shortConfirmationLabel="Domain"
                              step2ButtonText="Delete Certificate"
                              trigger={
                                <button type="button" className="icon-button shrink-0 text-red-500 hover:text-red-600 dark:text-red-400 dark:hover:text-red-300" title="Delete certificate" aria-label={`Delete certificate for ${c.main_domain}`}>
                                  <Reicon name="trash" className="size-3.5" />
                                </button>
                              }
                              onSubmit={() => run("proxy/certificates/delete", { id: c.id })}
                            />
                          </div>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {state !== "loading" && manage && backups.length > 0 ? (
          <div className="mt-6 flex flex-col gap-2">
            <div>
              <h4 className="text-sm font-medium text-neutral-950 dark:text-fg">acme.json backups</h4>
              <p className="mt-1 text-xs text-neutral-500 dark:text-fg-dim">Freeploy saves a copy of acme.json before it changes the file and keeps the last 10 copies.</p>
            </div>
            <div className="overflow-hidden rounded-lg ring-1 ring-neutral-200 dark:ring-white/[0.08]">
              <div className="overflow-x-auto">
                <table className="w-full min-w-2xl">
                  <thead>
                    <tr>
                      <th>Backup</th>
                      <th>Created</th>
                      <th>Size</th>
                      <th className="text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {backups.map((b) => (
                      <tr key={b.name}>
                        <td className="font-mono text-xs text-neutral-950 dark:text-fg">{b.name}</td>
                        <td>{b.created_at}</td>
                        <td>{formatBytes(b.size)}</td>
                        <td>
                          <div className="flex justify-end gap-2">
                            <ModalConfirmation
                              title="Restore acme.json Backup?"
                              checkboxes={[{ id: "restartProxyAfterAcmeRestore", label: "Restart the proxy now. Sites on this server are unavailable for a few seconds.", checked: true }]}
                              actions={["Save the current acme.json as a new backup.", `Replace acme.json with the backup from ${b.created_at}.`]}
                              warningMessage="Until the proxy restarts, it keeps its loaded certificates and can write them back to acme.json. Certificates issued after this backup are removed from acme.json."
                              step2ButtonText="Restore Backup"
                              confirmationText={null}
                              trigger={<Button>Restore</Button>}
                              onSubmit={(selected) => run("proxy/certificates/backups/restore", { name: b.name, restartProxy: selected.includes("restartProxyAfterAcmeRestore") })}
                            />
                            <ModalConfirmation
                              title="Delete acme.json Backup?"
                              actions={[`Delete the backup ${b.name}.`]}
                              step2ButtonText="Delete Backup"
                              confirmationText={null}
                              trigger={<Button error>Delete</Button>}
                              onSubmit={() => run("proxy/certificates/backups/delete", { name: b.name })}
                            />
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        ) : null}
      </SettingsSection>
    </div>
  );
}

interface LoadedConfiguration {
  configuration: string | null;
  path: string | null;
  proxy: ProxyState;
}

/** DP-329: the Routing behavior fields (Server\Proxy's properties), as GET …/proxy and the saves answer them. */
interface Routing {
  generateExactLabels: boolean;
  redirectEnabled: boolean;
  redirectUrl: string | null;
  customErrorPage: string | null;
  certificateResolver: string | null;
}

/** DP-329: the proxy choices (selectProxy), or the permission callout for a member who may not choose one. */
function ProxyChoice({ canUpdate, act, reload, denied }: { canUpdate: boolean; act: <R extends object>(action: string, body?: unknown) => Promise<R | null>; reload: () => Promise<void>; denied: boolean }) {
  return (
    <div className="application-settings-form flex w-full flex-col gap-6">
      <SettingsSection title="Proxy configuration" helper="Choose the reverse proxy implementation for this server.">
        {canUpdate ? (
          <div className="grid gap-3 lg:grid-cols-3">
            {PROXY_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                onClick={() => void act("proxy/select", { proxyType: o.value }).then((r) => r && reload())}
                className="rounded-lg p-4 text-left ring-1 ring-neutral-200 transition-colors hover:bg-neutral-50 dark:ring-white/[0.08] dark:hover:bg-white/[0.04]"
              >
                <p className="text-sm font-medium text-neutral-950 dark:text-fg">{o.title}</p>
                <p className="mt-1 text-xs leading-5 text-neutral-500 dark:text-fg-dim">{o.description}</p>
              </button>
            ))}
          </div>
        ) : denied ? (
          <Callout type="warning" title="Insufficient permissions">
            You do not have permission to select a proxy for this server.
          </Callout>
        ) : null}
      </SettingsSection>
    </div>
  );
}

/**
 * DP-305/DP-329: Server\Proxy (proxy.blade.php). No proxy type yet: the choice of a proxy (selectProxy). Custom (NONE):
 * the "Custom proxy" section with Switch proxy (changeProxy). Otherwise the overview (the proxy's status and whether its
 * saved configuration is the running one, and Switch proxy: confirmed while the proxy is exited, else Coolify's error
 * toast), Routing behavior (the generated labels and unknown requests save at once; the redirect URL, the certificate
 * resolver and the custom error page with the form's Save), and, for Traefik and Caddy, the configuration file with
 * the Traefik version callouts or Caddy's outdated image callout: loadProxyConfiguration on mount (no contents for a
 * member who may not update the server), Save (submit) and Reset configuration (confirmed with the server's name).
 */
function ProxyConfiguration(props: { data: ProxyData; act: <R extends object>(action: string, body?: unknown) => Promise<R | null>; reload: () => Promise<void> }) {
  const { act, reload, data } = props;
  const { server, proxy, canUpdate } = data;
  const fileTitle = proxyConfigurationTitle(proxy.type);
  const [loaded, setLoaded] = useState<LoadedConfiguration | null>(null);
  const [value, setValue] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [routing, setRouting] = useState<Routing>(data.routing);
  const [redirectUrl, setRedirectUrl] = useState(data.routing.redirectUrl ?? "");
  const [certificateResolver, setCertificateResolver] = useState(data.routing.certificateResolver ?? "");
  const [customErrorPage, setCustomErrorPage] = useState(data.routing.customErrorPage ?? "");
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
  /** An instant save's answer: the fields as stored. */
  const routed = (r: { routing?: Routing } | null) => {
    if (r?.routing) setRouting(r.routing);
  };

  if (!proxy.type) return <ProxyChoice canUpdate={canUpdate} act={act} reload={reload} denied={false} />;
  if (proxy.type === "NONE") {
    return (
      <div className="application-settings-form flex w-full flex-col gap-6">
        <SettingsSection
          title="Custom proxy"
          helper="Freeploy will not manage a reverse proxy for this server."
          actions={canUpdate ? <Button onClick={() => void act("proxy/change").then((r) => r && reload())}>Switch proxy</Button> : null}
        >
          <Callout type="info" title="Custom proxy selected">
            Configure and operate the proxy outside Freeploy.
          </Callout>
        </SettingsSection>
      </div>
    );
  }

  const notice = proxyConfigurationNotice(proxy);
  const configuration = loaded?.configuration ?? null;
  const routingChanged = redirectUrl !== (routing.redirectUrl ?? "") || certificateResolver !== (routing.certificateResolver ?? "") || customErrorPage !== (routing.customErrorPage ?? "");
  const submit = () => {
    setBusy(true);
    void act<LoadedConfiguration & { routing?: Routing }>("proxy/configuration/save", {
      configuration: value,
      redirectUrl: redirectUrl === "" ? null : redirectUrl,
      certificateResolver: certificateResolver === "" ? null : certificateResolver,
      customErrorPage: customErrorPage === "" ? null : customErrorPage,
    }).then((r) => {
      setBusy(false);
      if (r) setRouting({ ...routing, redirectUrl: redirectUrl === "" ? null : redirectUrl, certificateResolver: certificateResolver === "" ? null : certificateResolver, customErrorPage: customErrorPage === "" ? null : customErrorPage });
      apply(r, true);
    });
  };
  return (
    <form
      className="application-settings-form flex w-full flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <SettingsSection
        id="server-proxy-overview-section"
        title="Proxy configuration"
        helper="Configure the reverse proxy and request handling for this server."
        actions={
          <div className="flex items-center gap-2">
            <ProxyStatus status={proxy.status} />
            {proxySwitchConfirmable(proxy.status) ? (
              canUpdate ? (
                <ModalConfirmation
                  title="Confirm Proxy Switching?"
                  buttonTitle="Switch proxy"
                  actions={["Custom proxy configurations may be reset to their default settings."]}
                  warningMessage="Review the proxy switching guide before continuing."
                  step2ButtonText="Switch Proxy"
                  confirmationText={null}
                  onSubmit={async () => {
                    if (await act("proxy/change")) await reload();
                  }}
                />
              ) : null
            ) : canUpdate ? (
              <Button onClick={() => notify.error(PROXY_STOP_FIRST)}>Switch proxy</Button>
            ) : null}
          </div>
        }
      >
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
              <p className="text-sm font-medium text-neutral-950 dark:text-fg">{headline(proxy.type.toLowerCase())}</p>
              <p className="mt-1 text-xs text-neutral-500 dark:text-fg-dim">{notice.text}</p>
            </div>
          </div>
        )}
      </SettingsSection>

      <SettingsSection id="server-proxy-routing-section" title="Routing behavior" helper="Control generated labels and requests that do not match a running resource.">
        <div className="grid gap-4 lg:grid-cols-2">
          <Listbox
            id="generateExactLabels"
            label="Generated labels"
            helper="All supported proxies: Traefik and Caddy labels are both generated, so switching the proxy keeps routing working. Active proxy only: generates fewer labels, but all resources must be redeployed to become accessible again after each proxy switch."
            options={[
              { value: "false", label: "Labels for all supported proxies" },
              { value: "true", label: "Labels for the active proxy only" },
            ]}
            value={routing.generateExactLabels ? "true" : "false"}
            disabled={!canUpdate}
            onChange={(v) => void act<{ routing?: Routing }>("proxy/settings", { generateExactLabels: v === "true" }).then(routed)}
          />
          <Listbox
            id="redirectEnabled"
            label="Unknown requests"
            helper="Control the 503 response for unknown hosts and stopped services. Custom request handling shows an error page or redirects to a URL."
            options={[
              { value: "false", label: "Return the default 503 response" },
              { value: "true", label: "Use custom request handling" },
            ]}
            value={routing.redirectEnabled ? "true" : "false"}
            disabled={!canUpdate}
            onChange={(v) => void act<{ routing?: Routing }>("proxy/redirect", { redirectEnabled: v === "true" }).then(routed)}
          />
          {routing.redirectEnabled ? (
            <FormInput id="redirectUrl" label="Redirect URL" placeholder="https://app.freeploy.io" value={redirectUrl} onChange={setRedirectUrl} disabled={!canUpdate} helper="Leave empty to return a 503 response instead of redirecting." />
          ) : null}
          {proxy.type === "TRAEFIK" ? (
            <FormInput
              id="certificateResolver"
              label="Certificate resolver"
              placeholder="letsencrypt"
              value={certificateResolver}
              onChange={setCertificateResolver}
              disabled={!canUpdate}
              helper="Traefik certificate resolver for generated HTTPS routes. Leave empty if Traefik uses your own certificates (for example Cloudflare Origin CA certificates in a dynamic configuration). Redeploy resources to apply the change."
            />
          ) : null}
        </div>
        {routing.redirectEnabled && !data.isSwarm ? (
          <div className="mt-4 flex flex-col gap-2">
            <FormTextarea
              id="customErrorPage"
              rows={10}
              monospace
              label="Custom error page (HTML)"
              placeholder="Leave empty to use the Freeploy default error page."
              helper="One self-contained HTML file (max 1024 KB) with inline CSS and images. Visitors see it with a 503 status for unknown domains and for stopped, deploying or unhealthy resources. A Redirect URL takes priority over this page."
              value={customErrorPage}
              onChange={setCustomErrorPage}
              disabled={!canUpdate}
            />
            {canUpdate ? (
              <div className="flex gap-2">
                <Button
                  onClick={() =>
                    void act<{ routing?: Routing }>("proxy/error-page/reset").then((r) => {
                      routed(r);
                      if (r) setCustomErrorPage("");
                    })
                  }
                >
                  Reset to default
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </SettingsSection>

      {fileTitle ? (
        <SettingsSection
          id="server-proxy-file-section"
          title={fileTitle}
          helper="Edit the generated proxy compose configuration used on this server."
          actions={
            canUpdate && configuration ? (
              <ModalConfirmation
                title="Reset Proxy Configuration?"
                buttonTitle="Reset configuration"
                actions={["Reset the proxy configuration to Freeploy defaults.", "Remove custom ports, entrypoints, and other manual changes."]}
                confirmationText={server.name}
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
          {proxy.type === "TRAEFIK"
            ? traefikCallouts(data.traefik).map((c) => (
                <Callout key={c.title} type={c.type} title={c.title} className="mb-3">
                  {c.text}
                  {c.link ? (
                    <>
                      {" "}
                      <a className="font-medium underline" href="https://coolify.io/docs/core/networking/proxy/traefik/update" target="_blank" rel="noreferrer">
                        Learn how to update Traefik.
                      </a>
                    </>
                  ) : null}
                </Callout>
              ))
            : data.outdatedCaddyImage ? (
                <Callout type="warning" title="Caddy proxy image is outdated">
                  The proxy configuration uses <span className="font-mono">{data.outdatedCaddyImage}</span>. Per-resource traffic analytics and current Caddy features need version 2.9 or newer. To fix this, change the image in the proxy configuration to{" "}
                  <span className="font-mono">{RECOMMENDED_CADDY_PROXY_IMAGE}</span>, then restart the proxy.
                </Callout>
              ) : null}
          {loading && loaded === null ? <Loading text="Loading proxy configuration" /> : null}
          {configuration !== null ? (
            <div className="mt-4 flex flex-col gap-4">
              <FormTextarea id="proxySettings" label={`Configuration file · ${loaded?.path ?? ""}`} rows={30} value={value} onChange={setValue} disabled={!canUpdate || busy} />
              {canUpdate ? (
                <div className="flex justify-end">
                  <Button type="submit" disabled={busy || (value === configuration && !routingChanged)}>
                    {busy ? "Updating proxy configuration…" : "Save"}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </SettingsSection>
      ) : null}
    </form>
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
      <ProxyConfiguration key={`${proxy.type ?? ""}`} data={data} act={act} reload={reload} />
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
        <TlsCertificates base={base} caddy={proxy.type === "CADDY"} canUpdate={canUpdate} act={act} />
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
