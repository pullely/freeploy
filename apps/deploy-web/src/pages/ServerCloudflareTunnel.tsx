// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/cloudflare-tunnel.blade.php and
// app/Livewire/Server/CloudflareTunnel.php (Apache-2.0), modified.
//
// /server/{uuid}/cloudflare-tunnel. Marking a manual configuration as complete and disabling the tunnel change the
// server's rows, as Coolify's do; disabling also removes cloudflared from the server, which needs the SSH executor
// (the rows are changed and the page says so). Updating cloudflared needs the executor too. DP-318: the automated
// setup with a tunnel token ("Use an existing tunnel with its tunnel token": ConfigureCloudflared over SSH, then
// CloudflareTunnelChanged's health checks in the server's Workflow) runs, its "Cloudflare Tunnel Configuration Logs"
// dialog showing the activity until it ends, then the page is read again (CloudflareTunnelConfigured → refresh). The
// setup through a Cloudflare integration token (CloudflareTunnelService) is not ported: the page says so. The
// localhost server has no such page (Coolify redirects to the server's General page).
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Layout } from "../layout/Layout";
import { redirect } from "../lib/nav";
import { getJson } from "../lib/api";
import { activityDone, type SysboxActivity } from "../lib/sysbox-activity";
import { Callout, Collapsible, FormInput, ModalConfirmation, ModalInput, SettingsSection, StatusBadge, Button } from "../components/Coolify";
import { limit, ServerWorkspace, useServerPage, type ServerPageData } from "./ServerChrome";

interface TunnelData extends ServerPageData {
  tunnel: { enabled: boolean; managedTunnelName: string | null; ipPrevious: string | null };
}

/** Freeploy's: the setup through the Cloudflare API (CloudflareTunnelService) is not ported. */
export const API_TUNNEL_UNAVAILABLE = "Setting up a tunnel through the Cloudflare API is not available yet. Use an existing tunnel with its tunnel token below, or configure the tunnel yourself and mark the manual configuration as complete.";

function ServerCloudflareTunnelContent() {
  const title = useCallback((name: string) => `${limit(name, 10)} > Cloudflare Tunnel | Freeploy`, []);
  const { me, base, data, setData, reload, act } = useServerPage<TunnelData>("cloudflare-tunnel", title);
  // DP-318: automatedCloudflareConfig()'s fields and its activity monitor (polled every second until it ends).
  const [cloudflareToken, setCloudflareToken] = useState("");
  const [sshDomain, setSshDomain] = useState("");
  const [activity, setActivity] = useState<SysboxActivity | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    // mount(): the localhost server redirects to its General page.
    if (data?.server.isLocalhost) redirect(`/server/${data.server.uuid}`);
  }, [data]);
  if (!data || data.server.isLocalhost) return null;
  const { server, tunnel, canUpdate } = data;
  const enabled = tunnel.enabled;
  const setEnabled = (on: boolean) => setData((d) => (d ? { ...d, tunnel: { ...d.tunnel, enabled: on } } : d));

  async function manual() {
    const r = await act<{ enabled: boolean }>("cloudflare-tunnel/manual");
    if (r) setEnabled(r.enabled);
  }
  async function monitor(id: string) {
    while (alive.current) {
      const r = await getJson<{ activity: SysboxActivity }>(`${base}/cloudflare-tunnel/activity/${encodeURIComponent(id)}`);
      if (r.data) setActivity(r.data.activity);
      if (r.data && activityDone(r.data.activity)) {
        // CloudflareTunnelConfigured: refresh().
        void reload();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  async function automated(e: FormEvent) {
    e.preventDefault();
    const r = await act<{ activityId: string; sshDomain: string }>("cloudflare-tunnel/automated", { cloudflareToken, sshDomain });
    if (!r) return;
    setSshDomain(r.sshDomain);
    // window.dispatchEvent(new CustomEvent('automated')): the process dialog opens on the activity.
    setActivity({ status: "queued", output: "", done: false });
    setLogsOpen(true);
    void monitor(r.activityId);
  }
  async function disable() {
    const r = await act<{ enabled: boolean }>("cloudflare-tunnel/disable");
    if (r) setEnabled(r.enabled);
  }

  const disableActions = [
    "Cloudflare Tunnel will be disabled for this server.",
    ...(tunnel.managedTunnelName ? ["The Cloudflare tunnel and the DNS record that Freeploy created will be deleted."] : []),
    ...(tunnel.ipPrevious ? ["The server IP address will be restored to its previous value."] : ["You must manually restore the direct server IP address.", "The server may become inaccessible until the IP is corrected."]),
  ];

  return (
    <ServerWorkspace server={server} orgId={me.team?.id} active="cloudflare-tunnel" canUpdate={canUpdate}>
      <div className="application-settings-form flex w-full flex-col gap-6">
        <SettingsSection
          id="server-cloudflare-overview-section"
          title="Cloudflare Tunnel"
          helper="Proxy SSH traffic through Cloudflare so the server SSH port can remain closed."
          actions={
            <>
              {enabled && canUpdate ? <Button onClick={() => void act("cloudflare-tunnel/update")}>Update Cloudflare Tunnel</Button> : null}
              {!enabled ? (
                <a className="button" href="https://coolify.io/docs/knowledge-base/cloudflare/tunnels/server-ssh" target="_blank" rel="noreferrer">
                  Documentation
                </a>
              ) : null}
              {!enabled && server.isFunctional && canUpdate ? (
                <ModalConfirmation
                  title="Confirm manual Cloudflare Tunnel configuration"
                  buttonTitle="I configured the tunnel manually"
                  actions={["Cloudflare and cloudflared have already been configured.", "An incomplete setup can make the server unreachable."]}
                  confirmationText="I manually configured Cloudflare Tunnel"
                  confirmationLabel="Type the confirmation text to continue."
                  shortConfirmationLabel="Confirmation text"
                  onSubmit={manual}
                  confirmWithPassword
                />
              ) : null}
              {enabled ? <StatusBadge label="Enabled" type="success" /> : null}
            </>
          }
        >
          {enabled ? (
            <>
              {tunnel.managedTunnelName ? (
                <p className="mb-4 text-sm leading-6 text-neutral-600 dark:text-fg-dim">
                  Freeploy manages this tunnel through the Cloudflare API (tunnel <code>{tunnel.managedTunnelName}</code>).
                </p>
              ) : null}
              <Callout type="warning" title="Disabling the tunnel can interrupt server access">
                The server IP must be restored to its direct address after disabling the tunnel.
              </Callout>
              {canUpdate ? (
                <div className="mt-4">
                  <ModalConfirmation
                    title="Disable Cloudflare Tunnel?"
                    buttonTitle="Disable Cloudflare Tunnel"
                    actions={disableActions}
                    confirmationText="DISABLE CLOUDFLARE TUNNEL"
                    confirmationLabel="Type the confirmation text to disable Cloudflare Tunnel."
                    shortConfirmationLabel="Confirmation text"
                    onSubmit={disable}
                    confirmWithPassword
                  />
                </div>
              ) : null}
            </>
          ) : !server.isFunctional ? (
            <Callout type="info" title="Validate the server for automated setup">
              Automated configuration requires a validated server, a Cloudflare token, and an SSH domain. You can also{" "}
              <button type="button" onClick={() => void manual()} className="font-medium underline">
                mark a manual configuration as complete
              </button>
              .
            </Callout>
          ) : !canUpdate ? (
            <Callout type="warning" title="Insufficient permissions">
              You do not have permission to configure Cloudflare Tunnel for this server.
            </Callout>
          ) : (
            <>
              <ModalInput title="Cloudflare Tunnel Configuration Logs" open={logsOpen} onOpenChange={setLogsOpen}>
                {activity ? (
                  <div className="flex flex-col gap-2">
                    <p className="text-[12px]">
                      Status: {activity.status}
                      {activity.done ? null : " …"}
                    </p>
                    <pre className="font-logs min-w-0 max-w-full max-h-[60vh] overflow-auto whitespace-pre-wrap wrap-anywhere text-[12px]">{activity.output || (activity.done ? "" : "Waiting for the configuration to start…")}</pre>
                  </div>
                ) : null}
              </ModalInput>
              <Callout type="info" title="Setup through the Cloudflare API is not available yet">
                {API_TUNNEL_UNAVAILABLE}
              </Callout>
              <div className="mt-4 border-t border-neutral-200 pt-4 dark:border-white/[0.08]">
                <Collapsible title="Use an existing tunnel with its tunnel token">
                  <p className="text-sm leading-6 text-neutral-600 dark:text-fg-dim">For a tunnel you created in the Cloudflare dashboard. Freeploy does not need a Cloudflare API token for this.</p>
                  <form className="mt-4" onSubmit={(e) => void automated(e)}>
                    <div className="grid gap-4 lg:grid-cols-2">
                      <FormInput id="cloudflare_token" required label="Tunnel token" type="password" value={cloudflareToken} onChange={setCloudflareToken} helper="The token of the tunnel connector, from the Cloudflare dashboard." />
                      <FormInput id="ssh_domain" label="SSH domain" required value={sshDomain} onChange={setSshDomain} helper="The public hostname of the tunnel that routes to SSH on this server, without a protocol." />
                    </div>
                    <div className="mt-4 flex justify-end gap-2">
                      {activity ? <Button onClick={() => setLogsOpen(true)}>Show logs</Button> : null}
                      <Button type="submit">Configure tunnel</Button>
                    </div>
                  </form>
                </Collapsible>
              </div>
            </>
          )}
        </SettingsSection>
      </div>
    </ServerWorkspace>
  );
}

export function ServerCloudflareTunnelPage() {
  return (
    <Layout title="Servers" href="/servers" navHref="/servers" documentTitle="Cloudflare Tunnel">
      <ServerCloudflareTunnelContent />
    </Layout>
  );
}
