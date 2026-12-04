// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/cloudflare-tunnel.blade.php and
// app/Livewire/Server/CloudflareTunnel.php (Apache-2.0), modified.
//
// /server/{uuid}/cloudflare-tunnel. Marking a manual configuration as complete and disabling the tunnel change the
// server's rows, as Coolify's do. DP-318: the setup with a tunnel token ("Use an existing tunnel with its tunnel
// token": ConfigureCloudflared over SSH, then CloudflareTunnelChanged's health checks in the server's Workflow) runs,
// its "Cloudflare Tunnel Configuration Logs" dialog showing the activity until it ends, then the page is read again
// (CloudflareTunnelConfigured → refresh). DP-327: the setup through a Cloudflare integration token with the tunnel
// capability (CloudflareTunnelService: the tunnel, its ingress and its DNS record through the Cloudflare API, then the
// same activity), its DNS conflict and "Replace DNS record", "Update Cloudflare Tunnel" with its "Cloudflare Tunnel
// Update Logs", and disabling, which removes cloudflared (and tears a managed tunnel down, its warnings as toasts).
// Freeploy's departure: with no tunnel token, the page links to Integration tokens instead of opening the token form in
// a modal. The localhost server has no such page (Coolify redirects to the server's General page).
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Layout } from "../layout/Layout";
import { redirect } from "../lib/nav";
import { getJson, postJson, summarize } from "../lib/api";
import { notify, toast } from "../lib/toast";
import { activityDone, type SysboxActivity } from "../lib/sysbox-activity";
import { tunnelDisableActions, tunnelDnsConflictOf, type TunnelDnsConflict } from "../lib/server-pages";
import { Callout, Collapsible, FormInput, Listbox, ModalConfirmation, ModalInput, SettingsSection, StatusBadge, Button } from "../components/Coolify";
import { limit, ServerWorkspace, useServerPage, type ServerPageData } from "./ServerChrome";

interface TunnelData extends ServerPageData {
  tunnel: { enabled: boolean; managedTunnelName: string | null; ipPrevious: string | null };
  /** tunnelTokens(): the org's Cloudflare tokens with the tunnel capability. */
  tokens: Array<{ uuid: string; name: string }>;
  hasCloudflareTokens: boolean;
}

function ActivityLog({ activity, waiting }: { activity: SysboxActivity | null; waiting: string }) {
  if (!activity) return null;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-[12px]">
        Status: {activity.status}
        {activity.done ? null : " …"}
      </p>
      <pre className="font-logs min-w-0 max-w-full max-h-[60vh] overflow-auto whitespace-pre-wrap wrap-anywhere text-[12px]">{activity.output || (activity.done ? "" : waiting)}</pre>
    </div>
  );
}

function ServerCloudflareTunnelContent() {
  const title = useCallback((name: string) => `${limit(name, 10)} > Cloudflare Tunnel | Freeploy`, []);
  const { me, base, data, setData, reload, act } = useServerPage<TunnelData>("cloudflare-tunnel", title);
  // DP-318: automatedCloudflareConfig()'s fields; DP-327: apiCloudflareConfig()'s and the DNS conflict.
  const [cloudflareToken, setCloudflareToken] = useState("");
  const [sshDomain, setSshDomain] = useState("");
  const [tokenUuid, setTokenUuid] = useState<string | null>(null);
  const [apiSshDomain, setApiSshDomain] = useState("");
  const [dnsConflict, setDnsConflict] = useState<TunnelDnsConflict | null>(null);
  // The activity monitors (polled every second until the activity ends): the configuration's and the update's.
  const [activity, setActivity] = useState<SysboxActivity | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [updateActivity, setUpdateActivity] = useState<SysboxActivity | null>(null);
  const [updateOpen, setUpdateOpen] = useState(false);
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
  useEffect(() => {
    // selectAddedToken(): the only token that can manage tunnels is chosen.
    if (data && tokenUuid === null && data.tokens.length === 1) setTokenUuid(data.tokens[0]!.uuid);
  }, [data, tokenUuid]);
  if (!data || data.server.isLocalhost) return null;
  const { server, tunnel, canUpdate } = data;
  const enabled = tunnel.enabled;
  const setEnabled = (on: boolean) => setData((d) => (d ? { ...d, tunnel: { ...d.tunnel, enabled: on } } : d));

  async function manual() {
    const r = await act<{ enabled: boolean }>("cloudflare-tunnel/manual");
    if (r) setEnabled(r.enabled);
  }
  async function monitor(id: string, set: (a: SysboxActivity) => void, refresh: boolean) {
    while (alive.current) {
      const r = await getJson<{ activity: SysboxActivity }>(`${base}/cloudflare-tunnel/activity/${encodeURIComponent(id)}`);
      if (r.data) set(r.data.activity);
      if (r.data && activityDone(r.data.activity)) {
        // CloudflareTunnelConfigured: refresh().
        if (refresh) void reload();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  /** $this->dispatch('activityMonitor', $activity->id) with the configuration logs' dialog open. */
  function configurationStarted(activityId: string) {
    setActivity({ status: "queued", output: "", done: false });
    setLogsOpen(true);
    void monitor(activityId, setActivity, true);
  }
  async function automated(e: FormEvent) {
    e.preventDefault();
    const r = await act<{ activityId: string; sshDomain: string }>("cloudflare-tunnel/automated", { cloudflareToken, sshDomain });
    if (!r) return;
    setSshDomain(r.sshDomain);
    configurationStarted(r.activityId);
  }
  /** apiCloudflareConfig(), or replaceDnsAndConfigure() with the conflict the user agreed to replace. */
  async function apiSetup(conflict: TunnelDnsConflict | null): Promise<void> {
    const body = conflict ? { integrationTokenUuid: conflict.integrationTokenUuid, sshDomain: conflict.hostname, conflict: { recordId: conflict.recordId, current: conflict.current } } : { integrationTokenUuid: tokenUuid ?? "", sshDomain: apiSshDomain };
    setDnsConflict(null);
    const r = await postJson<{ activityId: string; sshDomain: string }>(`${base}/cloudflare-tunnel/api`, body);
    if (!r.ok) {
      const found = tunnelDnsConflictOf(r.error);
      if (found) setDnsConflict(found);
      else notify.error(summarize(r.error.messages));
      return;
    }
    setApiSshDomain(r.data.sshDomain);
    configurationStarted(r.data.activityId);
  }
  async function update() {
    const r = await act<{ activityId: string }>("cloudflare-tunnel/update");
    if (!r) return;
    // cloudflare-tunnel-update-started: the update logs' dialog opens on the activity.
    setUpdateActivity({ status: "queued", output: "", done: false });
    setUpdateOpen(true);
    void monitor(r.activityId, setUpdateActivity, false);
  }
  async function disable() {
    const r = await act<{ enabled: boolean; warnings?: string[] }>("cloudflare-tunnel/disable");
    if (!r) return;
    // tearDown()'s warnings: $this->dispatch('warning', $warning) each.
    for (const warning of r.warnings ?? []) toast(warning, { type: "warning" });
    void reload();
  }

  return (
    <ServerWorkspace server={server} orgId={me.team?.id} active="cloudflare-tunnel" canUpdate={canUpdate}>
      <div className="application-settings-form flex w-full flex-col gap-6">
        <SettingsSection
          id="server-cloudflare-overview-section"
          title="Cloudflare Tunnel"
          helper="Proxy SSH traffic through Cloudflare so the server SSH port can remain closed."
          actions={
            <>
              {enabled && canUpdate ? (
                <>
                  <Button onClick={() => void update()}>Update Cloudflare Tunnel</Button>
                  <ModalInput title="Cloudflare Tunnel Update Logs" open={updateOpen} onOpenChange={setUpdateOpen}>
                    <ActivityLog activity={updateActivity} waiting="Waiting for the update to start…" />
                  </ModalInput>
                </>
              ) : null}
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
                    actions={tunnelDisableActions(tunnel.managedTunnelName !== null, tunnel.ipPrevious)}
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
                <ActivityLog activity={activity} waiting="Waiting for the configuration to start…" />
              </ModalInput>
              {data.tokens.length === 0 ? (
                <Callout type="info" title="No Cloudflare token can manage tunnels">
                  {data.hasCloudflareTokens ? "Enable the Cloudflare Tunnel capability on a Cloudflare token" : "Add a Cloudflare token with the DNS and Cloudflare Tunnel capabilities"} in{" "}
                  <a href="/security/integration-tokens" className="font-medium underline">
                    Integration tokens
                  </a>
                  . The token needs Account - Cloudflare Tunnel - Edit, Zone - DNS - Edit, and Zone - Zone - Read.
                </Callout>
              ) : (
                <>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void apiSetup(null);
                    }}
                  >
                    <div className="grid gap-4 lg:grid-cols-2">
                      <Listbox id="cloudflare_integration_token_id" label="Cloudflare token" required placeholder="Select a token" options={data.tokens.map((t) => ({ value: t.uuid, label: t.name }))} value={tokenUuid} onChange={setTokenUuid} />
                      <FormInput
                        id="api_ssh_domain"
                        label="SSH hostname"
                        required
                        placeholder="ssh.example.com"
                        value={apiSshDomain}
                        onChange={setApiSshDomain}
                        helper={`A hostname in a zone of the selected token. Cloudflare routes it to SSH port ${server.port} of this server.`}
                      />
                    </div>
                    <div className="mt-4 flex justify-end gap-2">
                      {activity ? <Button onClick={() => setLogsOpen(true)}>Show logs</Button> : null}
                      <Button type="submit" highlighted>
                        Set up tunnel
                      </Button>
                    </div>
                  </form>
                  {dnsConflict ? (
                    <div className="mt-4">
                      <Callout type="warning" title="A DNS record already exists">
                        {dnsConflict.hostname} already points to {dnsConflict.current}. Replace it with the tunnel record to continue.
                      </Callout>
                      <div className="mt-4">
                        <ModalConfirmation
                          title="Replace DNS record?"
                          buttonTitle="Replace DNS record"
                          actions={[`The DNS record of ${dnsConflict.hostname} will point to the Cloudflare tunnel.`, "Traffic that uses the current record value will stop."]}
                          confirmationText={null}
                          onSubmit={() => apiSetup(dnsConflict)}
                        />
                      </div>
                    </div>
                  ) : null}
                </>
              )}
              <div className="mt-4 border-t border-neutral-200 pt-4 dark:border-white/[0.08]">
                <Collapsible title="Use an existing tunnel with its tunnel token">
                  <p className="text-sm leading-6 text-neutral-600 dark:text-fg-dim">For a tunnel you created in the Cloudflare dashboard. Freeploy does not need a Cloudflare API token for this.</p>
                  <form className="mt-4" onSubmit={(e) => void automated(e)}>
                    <div className="grid gap-4 lg:grid-cols-2">
                      <FormInput id="cloudflare_token" required label="Tunnel token" type="password" value={cloudflareToken} onChange={setCloudflareToken} helper="The token of the tunnel connector, from the Cloudflare dashboard." />
                      <FormInput id="ssh_domain" label="SSH domain" required value={sshDomain} onChange={setSshDomain} helper="The public hostname of the tunnel that routes to SSH on this server, without a protocol." />
                    </div>
                    <div className="mt-4 flex justify-end gap-2">
                      {activity && data.tokens.length === 0 ? <Button onClick={() => setLogsOpen(true)}>Show logs</Button> : null}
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
