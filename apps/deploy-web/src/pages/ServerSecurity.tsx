// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/security/{index,host-key,terminal-access,
// patches}.blade.php and app/Livewire/Server/Security/{Index,HostKey,TerminalAccess,Patches}.php (Apache-2.0), modified.
//
// /server/{uuid}/security: the SSH host key and terminal access; /server/{uuid}/security/patches: server patching.
// Both are for who may update the server (writers). Terminal access is a row and is saved. Every host key change is
// saved by Coolify and then checked with a new connection (ServerConnectionCheckJob, over SSH): its API answers that
// the check is not available yet and nothing is stored. Patching runs the package manager on the server, so a server
// that is not validated shows Coolify's empty state. DP-237: Check for updates, Update all / selected packages, Reboot
// server and Remove unused packages run (a check or an update in progress is polled every 10 seconds, as
// wire:poll.10s); the activity monitor's live log is the last update's outcome and output once it ended.
// The confirmations ask for the server name, not the account password (deploy-core cannot check it yet).
import { useCallback, useEffect, useState } from "react";
import { Layout } from "../layout/Layout";
import { Reicon } from "../components/Reicon";
import { Button, Callout, DangerCallout, Empty, FormInput, Listbox, ModalConfirmation, SettingsSection, StatusBadge, type ConfirmationOutcome } from "../components/Coolify";
import { limit, ServerWorkspace, useServerPage, type ServerPageData } from "./ServerChrome";

interface SecurityData extends ServerPageData {
  hostKey: {
    mode: "warn" | "enforce" | "off";
    instanceMode: string;
    fingerprints: string[];
    pendingFingerprints: string[];
    pendingKeyHash: string | null;
    source: string | null;
    trustedAt: string | null;
    checkDisabled: boolean;
    checkEnforced: boolean;
  };
  terminal: { isTerminalEnabled: boolean };
}

interface PatchesData extends ServerPageData {
  patches: {
    checkedAt: string | null;
    error: string | null;
    totalUpdates: number;
    securityUpdates: number | null;
    rebootRequired: boolean;
    packageManager: string | null;
    frequency: string;
    /** DP-251: the automatic security updates, their time, and whether the package manager has them. */
    autoSecurityUpdates: boolean;
    autoSecurityUpdatesTime: string;
    autoSecurityUpdatesSupported: boolean;
    /** DP-237: a check runs (Cache::has(ServerPatchCheckJob::runningCacheKey())). */
    checking: boolean;
    updates: Array<{ package: string; newVersion: string; currentVersion: string | null; architecture: string | null; security: boolean; risk: string | null; riskLabel: string | null }>;
    heldUpdates: Array<{ package: string; newVersion: string; currentVersion: string; reason: string }>;
    fullUpgradeOnly: boolean;
    riskyUpdates: number;
    removeUnusedSupported: boolean;
    /** The activity monitor: an update runs, and the last one's outcome. */
    packagesUpdateRunning: boolean;
    lastPackagesUpdate: { action: string; packages: string[] | string; status: "finished" | "failed"; exit_code: number | null; output: string; finished_at: string } | null;
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The host key's source, as the view words it. */
function sourceLabel(source: string | null): string {
  switch (source) {
    case "tofu":
      return "Saved on the first connection";
    case "upgrade":
      return "Saved on the first connection after the Freeploy upgrade";
    case "transfer":
      return "Moved with the server transfer";
    case "manual":
      return "Saved by a user";
    default:
      return "Saved";
  }
}

/** DP-266: what a dialog with a password step answers after confirmedAct(). */
const outcome = (r: object | null): ConfirmationOutcome => (r && "passwordRequired" in r ? { passwordRequired: true } : undefined);

function HostKey({ data, act }: { data: SecurityData; act: ReturnType<typeof useServerPage<SecurityData>>["confirmedAct"] }) {
  const { server, hostKey: k, canUpdate } = data;
  const pending = k.pendingFingerprints.length > 0;
  const badge = pending ? (
    <StatusBadge label="Key changed" type="error" />
  ) : k.mode === "off" ? (
    <StatusBadge label="Check off" type="warning" />
  ) : k.fingerprints.length > 0 ? (
    <StatusBadge label={`Trusted, ${k.mode} mode`} type="success" />
  ) : (
    <StatusBadge label="No key yet" type="neutral" />
  );
  return (
    <div className="application-settings-form flex w-full flex-col gap-6">
      {pending ? (
        <DangerCallout title="The SSH host key of this server changed" className="">
          {k.pendingFingerprints.map((f) => (
            <code key={f} className="block break-all">
              {f}
            </code>
          ))}
          <p className="mt-2">
            {k.mode === "enforce" ? "Freeploy does not connect until you trust or reset the key." : "Freeploy still connects (warn mode)."} Expected after a reinstall. Otherwise, compare the key on the server before you trust it.
          </p>
        </DangerCallout>
      ) : null}

      <SettingsSection
        id="server-host-key-section"
        title="SSH host key"
        helper="Freeploy trusts the first host key of the server. Later, a different key is reported (warn mode, the default) or refused (enforce mode). The setting below sets enforce mode for this server only."
        badges={badge}
        actions={
          canUpdate ? (
            <div className="flex flex-wrap items-center gap-2">
              {pending ? (
                <ModalConfirmation
                  title="Trust the new host key?"
                  buttonTitle="Trust new key"
                  actions={["Freeploy trusts the new host key and stops trusting the old key.", "Only do this after you compared the new key with the key on the server."]}
                  confirmationText={server.name}
                  shortConfirmationLabel="Server Name"
                  step2ButtonText="Trust New Key"
                  onSubmit={async () => outcome(await act("security/host-key/trust", { pendingKeyHash: k.pendingKeyHash }))}
                  confirmWithPassword
                />
              ) : null}
              <ModalConfirmation
                title="Reset the host key?"
                buttonTitle="Reset"
                actions={["Freeploy removes the trusted key and the new key.", "Freeploy trusts the key that the server sends on the next connection."]}
                confirmationText={server.name}
                shortConfirmationLabel="Server Name"
                step2ButtonText="Reset Host Key"
                onSubmit={async () => outcome(await act("security/host-key/reset"))}
                confirmWithPassword
              />
              <ModalConfirmation
                title={k.checkDisabled ? "Enable the host key check?" : "Disable the host key check?"}
                buttonTitle={k.checkDisabled ? "Enable check" : "Disable check"}
                actions={
                  k.checkDisabled
                    ? ["Freeploy checks the host key of this server again."]
                    : ["Freeploy does not check the host key of this server.", "Use this only for a server that changes its host key often, for example a load balancer address or a server that you rebuild often."]
                }
                confirmationText={server.name}
                shortConfirmationLabel="Server Name"
                step2ButtonText="Confirm"
                onSubmit={async () => outcome(await act("security/host-key/check", { disabled: !k.checkDisabled }))}
                confirmWithPassword
              />
            </div>
          ) : null
        }
      >
        <div className="flex flex-col gap-3 text-sm">
          {k.mode === "off" ? (
            <Callout type="warning" title="The host key check is off">
              {k.checkDisabled ? "Disabled for this server." : "Disabled for this instance."}
            </Callout>
          ) : null}
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-neutral-500 dark:bg-white/[0.06] dark:text-fg-dim">
              <Reicon name="keys" className="size-4" />
            </div>
            <div className="min-w-0">
              {k.fingerprints.length ? (
                k.fingerprints.map((f) => (
                  <code key={f} className="block break-all text-xs">
                    {f}
                  </code>
                ))
              ) : (
                <p className="font-medium text-neutral-950 dark:text-fg">No key yet</p>
              )}
              <p className="mt-1 text-xs text-neutral-500 dark:text-fg-dim">
                {k.fingerprints.length ? (
                  <>
                    {sourceLabel(k.source)}
                    {k.trustedAt ? <> &middot; Trusted {k.trustedAt} UTC</> : null} &middot;{" "}
                  </>
                ) : (
                  <>Saved on the next connection &middot; </>
                )}
                Mode: {k.mode}
                {k.mode === "enforce" && k.instanceMode !== "enforce" ? " (set for this server)" : ""}
              </p>
            </div>
          </div>
          {k.instanceMode !== "enforce" && k.instanceMode !== "off" && !k.checkDisabled ? (
            <div className="max-w-sm">
              <Listbox
                id="checkMode"
                label="When the host key changes"
                helper="Warn: Freeploy connects and reports the new key. Enforce: Freeploy refuses to connect until you trust or reset the new key, so deployments, backups, and checks on this server stop. A reinstall of the server also changes the key."
                options={[
                  { value: "warn", label: "Warn and connect" },
                  { value: "enforce", label: "Refuse to connect (enforce)" },
                ]}
                value={k.checkEnforced ? "enforce" : "warn"}
                onChange={(mode) => void act("security/host-key/mode", { mode }, "PATCH")}
                disabled={!canUpdate}
              />
            </div>
          ) : null}
        </div>
      </SettingsSection>
    </div>
  );
}

function TerminalAccess({ data, act, onChange }: { data: SecurityData; act: ReturnType<typeof useServerPage<SecurityData>>["confirmedAct"]; onChange: (enabled: boolean) => void }) {
  const { server, canUpdate } = data;
  const enabled = data.terminal.isTerminalEnabled;
  return (
    <div className="application-settings-form w-full">
      <SettingsSection
        id="server-terminal-access-section"
        title="Terminal access"
        helper="Control dashboard terminal access for this server and its containers."
        badges={<StatusBadge label={enabled ? "Enabled" : "Disabled"} type={enabled ? "success" : "neutral"} />}
        actions={
          canUpdate ? (
            <ModalConfirmation
              key={String(enabled)}
              title="Confirm Terminal Access Change?"
              buttonTitle={enabled ? "Disable terminal" : "Enable terminal"}
              actions={[enabled ? "Disable terminal access for this server and all of its containers." : "Enable terminal access for this server and all of its containers.", "The change takes effect immediately for every user."]}
              confirmationText={server.name}
              shortConfirmationLabel="Server Name"
              step2ButtonText={enabled ? "Disable Terminal" : "Enable Terminal"}
              onSubmit={async () => {
                const r = await act<{ terminal: { isTerminalEnabled: boolean } }>("security/terminal");
                if (r && "terminal" in r) onChange(r.terminal.isTerminalEnabled);
                return outcome(r);
              }}
              confirmWithPassword
            />
          ) : null
        }
      >
        <div className="flex items-start gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-neutral-500 dark:bg-white/[0.06] dark:text-fg-dim">
            <Reicon name="browser-terminal" className="size-4" />
          </div>
          <div>
            <p className="text-sm font-medium text-neutral-950 dark:text-fg">{enabled ? "Dashboard terminal is available" : "Dashboard terminal is blocked"}</p>
            <p className="mt-1 max-w-xl text-xs leading-5 text-neutral-500 dark:text-fg-dim">
              This setting applies to every user, including administrators and the team owner. Only administrators and owners can change it.
            </p>
          </div>
        </div>
      </SettingsSection>
    </div>
  );
}

function ServerSecurityContent() {
  const title = useCallback((name: string) => `${limit(name, 10)} > Security | Freeploy`, []);
  const { me, data, setData, confirmedAct } = useServerPage<SecurityData>("security", title);
  if (!data) return null;
  return (
    <ServerWorkspace server={data.server} orgId={me.team?.id} active="security" activeSub="overview" canUpdate={data.canUpdate}>
      <div className="application-settings-form flex w-full min-w-0 flex-col gap-6">
        <HostKey data={data} act={confirmedAct} />
        <TerminalAccess data={data} act={confirmedAct} onChange={(enabled) => setData((d) => (d ? { ...d, terminal: { isTerminalEnabled: enabled } } : d))} />
      </div>
    </ServerWorkspace>
  );
}

function ServerPatchesContent() {
  const title = useCallback((name: string) => `${limit(name, 10)} > Patching | Freeploy`, []);
  const { me, data, act, reload } = useServerPage<PatchesData>("security/patches", title);
  const [selected, setSelected] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const running = data ? data.patches.checking || data.patches.packagesUpdateRunning : false;
  // wire:poll.10s="loadResult" while a check (or an update) runs.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void reload(), 10_000);
    return () => clearInterval(timer);
  }, [running, reload]);
  if (!data) return null;
  const { server, patches: p, canUpdate } = data;
  const run = async (action: string, body: unknown = {}) => {
    const r = await act(action, body);
    if (r) {
      if (action === "security/patches/update") setSelected([]);
      await reload();
    }
  };
  const matching = p.updates.filter((u) => search.trim() === "" || u.package.toLowerCase().includes(search.trim().toLowerCase()));
  const allMatchingSelected = matching.length > 0 && matching.every((u) => selected.includes(u.package));
  const toggleAll = () =>
    setSelected((s) => (allMatchingSelected ? s.filter((x) => !matching.some((u) => u.package === x)) : [...new Set([...s, ...matching.map((u) => u.package)])]));
  const canSelect = canUpdate && !p.fullUpgradeOnly;
  const selectedRisky = p.updates.filter((u) => selected.includes(u.package) && u.risk).length;
  const status = p.checking ? (
    <StatusBadge label="Checking…" type="neutral" />
  ) : p.error ? (
    <StatusBadge label="Check failed" type="error" />
  ) : p.checkedAt ? (
    p.totalUpdates === 0 ? (
      <StatusBadge label="Up to date" type="success" />
    ) : (p.securityUpdates ?? 0) > 0 ? (
      <StatusBadge label={plural(p.securityUpdates ?? 0, "security update")} type="error" />
    ) : (
      <StatusBadge label={plural(p.totalUpdates, "update")} type="warning" />
    )
  ) : (
    <StatusBadge label="Not checked yet" type="neutral" />
  );
  return (
    <ServerWorkspace server={server} orgId={me.team?.id} active="security" activeSub="patches" canUpdate={canUpdate}>
      <div className="application-settings-form flex w-full min-w-0 flex-col gap-6">
        {!server.isFunctional ? (
          <Empty size="sm" iconName="shield-alert" title={`Freeploy cannot reach ${server.name}.`} description="Patching runs commands on the server. Validate the server first." />
        ) : (
          <SettingsSection
            id="server-patching-overview-section"
            title="Server patching"
            helper="Discover and apply operating system package updates."
            badges={
              <>
                {status}
                {p.rebootRequired && !p.checking ? <StatusBadge label="Reboot required" type="warning" /> : null}
              </>
            }
            actions={
              canUpdate ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button disabled={p.checking} onClick={() => void run("security/patches/check")}>
                    Check for updates
                  </Button>
                  {p.removeUnusedSupported ? (
                    <ModalConfirmation
                      title="Remove unused packages?"
                      buttonTitle="Remove unused packages"
                      actions={["Removes packages that nothing needs anymore, and old kernels.", "The running kernel and the newest kernel stay installed."]}
                      warningMessage="Freeploy cannot restore removed packages. Check the logs when it is done."
                      confirmationText={null}
                      step2ButtonText="Remove"
                      onSubmit={async () => {
                        await run("security/patches/remove-unused");
                      }}
                    />
                  ) : null}
                  {p.rebootRequired ? (
                    <ModalConfirmation
                      title="Reboot server?"
                      buttonTitle="Reboot server"
                      warningMessage="The containers on this server stop until the server is back."
                      actions={["The server reboots in a few seconds.", "All containers on this server stop, and the containers with a restart policy start again after the reboot.", "The server is not reachable for a few minutes."]}
                      confirmationText={server.name}
                      confirmationLabel="Enter the server name to confirm"
                      shortConfirmationLabel="Server name"
                      step2ButtonText="Reboot server"
                      onSubmit={async () => {
                        await run("security/patches/reboot");
                      }}
                    />
                  ) : null}
                </div>
              ) : null
            }
          >
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center gap-2 text-sm text-neutral-600 dark:text-fg-dim">
                <span>Last checked: {p.checkedAt ?? "never"}</span>
              </div>
              {p.packagesUpdateRunning ? (
                <Callout type="info" title="Updating packages">
                  The package manager runs on the server. Freeploy checks for updates again when it is done.
                </Callout>
              ) : p.lastPackagesUpdate ? (
                p.lastPackagesUpdate.status === "finished" ? (
                  <Callout type="info" title="Last package update">
                    Finished at {p.lastPackagesUpdate.finished_at.replace("T", " ").slice(0, 19)}.
                    {p.lastPackagesUpdate.output ? <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px]">{p.lastPackagesUpdate.output}</pre> : null}
                  </Callout>
                ) : (
                  <DangerCallout title="The last package update failed" className="">
                    {p.lastPackagesUpdate.exit_code !== null ? `Exit code ${p.lastPackagesUpdate.exit_code}.` : null}
                    {p.lastPackagesUpdate.output ? <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px]">{p.lastPackagesUpdate.output}</pre> : null}
                  </DangerCallout>
                )
              ) : null}
              <Callout type="info" title="Supported package managers">
                Automated package discovery currently supports apk, apt, dnf, pacman, and zypper. Automatic security updates are available for apt and dnf (Debian, Ubuntu, and RHEL family). Status notifications can be managed from{" "}
                <a className="font-medium underline" href="/notifications/email">
                  notification settings
                </a>
                .
              </Callout>
            </div>
          </SettingsSection>
        )}
        {!server.isFunctional ? null : p.checking ? (
          <SettingsSection title="Checking for updates" helper="Package discovery runs in the background and can take several minutes.">
            <div className="py-4 text-sm text-neutral-600 dark:text-fg-dim">Inspecting installed packages…</div>
          </SettingsSection>
        ) : p.error ? (
          <SettingsSection id="server-package-updates-section" title="Package updates" helper="Available operating system updates for this server.">
            <DangerCallout title="Could not check for updates" className="">
              {p.error}
            </DangerCallout>
          </SettingsSection>
        ) : p.checkedAt && p.totalUpdates === 0 ? (
          <SettingsSection id="server-package-updates-section" title="Package updates" helper="Available operating system updates for this server." badges={<StatusBadge label="Up to date" type="success" />}>
            <Empty size="sm" title="Server is up to date" description="No package updates are currently available." iconName="check-circle" />
          </SettingsSection>
        ) : p.totalUpdates > 0 ? (
          <SettingsSection
            id="server-package-updates-section"
            title="Package updates"
            helper={`${plural(p.totalUpdates, "update")} available${p.securityUpdates !== null ? `, ${p.securityUpdates} of them security ${p.securityUpdates === 1 ? "update" : "updates"}` : ""}.`}
            flush
            badges={<StatusBadge label={plural(p.totalUpdates, "update")} type={(p.securityUpdates ?? 0) > 0 ? "error" : "warning"} />}
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <input className="input w-56" placeholder="Search packages" maxLength={100} value={search} onChange={(e) => setSearch(e.target.value)} />
                {canUpdate ? (
                  selected.length > 0 ? (
                    <>
                      <Button onClick={() => setSelected([])}>Clear selection</Button>
                      <ModalConfirmation
                        key={selected.join(",")}
                        title="Update selected packages?"
                        buttonTitle={`Update ${selected.length} selected`}
                        actions={[`Freeploy updates ${selected.join(", ")}.`, selectedRisky > 0 ? `${selectedRisky} of them can restart Docker, the running containers, or core system services, or need a reboot.` : "Some services on the server can restart."]}
                        warningMessage="Freeploy cannot roll back a package update. Check the update logs when it is done."
                        confirmationText={null}
                        step2ButtonText="Update"
                        onSubmit={async () => {
                          await run("security/patches/update", { packages: selected });
                        }}
                        confirmWithPassword
                      />
                    </>
                  ) : (
                    <ModalConfirmation
                      title="Confirm package update?"
                      buttonTitle="Update all packages"
                      actions={["All packages will be updated to their latest available versions.", p.riskyUpdates > 0 ? `${plural(p.riskyUpdates, "update")} can restart Docker, the running containers, or core system services, or need a reboot.` : "Some services on the server can restart."]}
                      confirmationText="Update All Packages"
                      confirmationLabel="Confirm by entering the text below"
                      shortConfirmationLabel="Confirmation"
                      step2ButtonText="Update All Packages"
                      onSubmit={async () => {
                        await run("security/patches/update", { all: true });
                      }}
                      confirmWithPassword
                    />
                  )
                ) : null}
              </div>
            }
          >
            {p.fullUpgradeOnly ? (
              <div className="px-4 pt-4">
                <Callout type="info" title="Full system upgrade only">
                  Arch Linux does not support partial upgrades, so packages cannot be updated one by one.
                </Callout>
              </div>
            ) : null}
            {matching.length === 0 ? (
              <div className="p-6">
                <Empty size="sm" title="No matching updates" description="Try another package name, or clear the search." iconName="search" />
              </div>
            ) : (
              <div className="data-table">
                <div className="data-table-header package-updates-table-grid">
                  <span className="flex items-center">{canSelect ? <input type="checkbox" checked={allMatchingSelected} onChange={toggleAll} aria-label="Select all packages" className="size-4 cursor-pointer" /> : null}</span>
                  <span>Package</span>
                  <span>New version</span>
                </div>
                {matching.map((u) => (
                  <div key={`${u.package}-${u.architecture ?? ""}`} className="data-table-row package-updates-table-grid border-b border-neutral-200 last:border-b-0 dark:border-white/[0.08]">
                    <div className="flex items-center">
                      {canSelect ? (
                        <input
                          type="checkbox"
                          id={`select-package-${u.package}`}
                          aria-label={`Select ${u.package}`}
                          checked={selected.includes(u.package)}
                          onChange={() => setSelected((s) => (s.includes(u.package) ? s.filter((x) => x !== u.package) : [...s, u.package]))}
                          className="size-4 cursor-pointer"
                        />
                      ) : null}
                    </div>
                    <label htmlFor={`select-package-${u.package}`} className="flex min-w-0 cursor-pointer items-center gap-2">
                      {u.risk ? (
                        <span className="shrink-0" title={u.riskLabel ?? ""}>
                          <Reicon name="alert-triangle" className="size-4 text-red-500" />
                          <span className="sr-only">{u.riskLabel}</span>
                        </span>
                      ) : null}
                      <span className="min-w-0 truncate font-mono text-[12px] text-neutral-950 dark:text-fg">{u.package}</span>
                      {u.security ? <StatusBadge label="Security" type="error" /> : null}
                    </label>
                    <div className="min-w-0">
                      <p className="truncate font-mono text-[12px] text-neutral-700 dark:text-fg-dim">{u.newVersion}</p>
                      {u.currentVersion && u.currentVersion !== "unknown" ? <p className="mt-0.5 truncate text-[10px] text-neutral-500 dark:text-fg-faint">Current: {u.currentVersion}</p> : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </SettingsSection>
        ) : null}
        {server.isFunctional && !p.checking && !p.error && p.heldUpdates.length > 0 ? (
          <SettingsSection
            id="server-held-updates-section"
            title="Held back updates"
            helper="The package manager does not install these updates. Phased rollout: Ubuntu releases the update to a part of all servers at a time, and this server gets it in a later phase. Held: a package hold (apt-mark hold) or a version pin (/etc/apk/world) on the server blocks the update."
            flush
            badges={<StatusBadge label={`${p.heldUpdates.length} held`} type="warning" />}
          >
            <div className="data-table">
              <div className="data-table-header held-updates-table-grid">
                <span>Package</span>
                <span>New version</span>
                <span className="text-right">Reason</span>
              </div>
              {p.heldUpdates.map((u) => (
                <div key={u.package} className="data-table-row held-updates-table-grid border-b border-neutral-200 last:border-b-0 dark:border-white/[0.08]">
                  <span className="min-w-0 truncate font-mono text-[12px] text-neutral-950 dark:text-fg">{u.package}</span>
                  <div className="min-w-0">
                    <p className="truncate font-mono text-[12px] text-neutral-700 dark:text-fg-dim">{u.newVersion}</p>
                    <p className="mt-0.5 truncate text-[10px] text-neutral-500 dark:text-fg-faint">Current: {u.currentVersion}</p>
                  </div>
                  <div className="flex justify-end">
                    <StatusBadge label={u.reason} type="warning" />
                  </div>
                </div>
              ))}
            </div>
          </SettingsSection>
        ) : null}
        {server.isFunctional ? <PatchSettings data={data} run={run} /> : null}
      </div>
    </ServerWorkspace>
  );
}

/**
 * DP-251: Patches' settings — the check frequency (empty: weekly, Sunday) and the time of the automatic security
 * updates (submit()), the switch (toggleAutomaticSecurityUpdates()) and Send test email (development only in Coolify).
 */
function PatchSettings({ data, run }: { data: PatchesData; run: (action: string, body?: unknown) => Promise<void> }) {
  const { patches: p, canUpdate } = data;
  const [frequency, setFrequency] = useState(p.frequency);
  const [time, setTime] = useState(p.autoSecurityUpdatesTime);
  useEffect(() => {
    setFrequency(p.frequency);
    setTime(p.autoSecurityUpdatesTime);
  }, [p.frequency, p.autoSecurityUpdatesTime]);
  return (
    <SettingsSection
      id="server-patch-settings-section"
      title="Settings"
      helper="How often Freeploy checks this server for updates, and whether the server installs security updates by itself."
      badges={p.autoSecurityUpdates ? <StatusBadge label="Automatic security updates on" type="success" /> : null}
      actions={
        canUpdate ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => void run("security/patches/settings", { frequency, time })}>Save</Button>
            <Button onClick={() => void run("security/patches/test-email")}>Send test email</Button>
          </div>
        ) : null
      }
    >
      <div className="flex flex-col gap-4">
        <FormInput
          id="patchCheckFrequency"
          label="Check frequency"
          value={frequency}
          onChange={setFrequency}
          placeholder="weekly"
          disabled={!canUpdate}
          helper="A cron expression or a preset (daily, weekly, monthly) that runs at most once per hour. Empty: weekly, on Sunday."
        />
        <FormInput
          id="autoSecurityUpdatesTime"
          label="Automatic security updates time"
          value={time}
          onChange={setTime}
          placeholder="03:00"
          disabled={!canUpdate}
          helper="The server's time, in the 24-hour format HH:MM."
        />
        {canUpdate ? (
          <ModalConfirmation
            title={p.autoSecurityUpdates ? "Turn off automatic security updates?" : "Turn on automatic security updates?"}
            buttonTitle={p.autoSecurityUpdates ? "Turn off automatic security updates" : "Turn on automatic security updates"}
            actions={
              p.autoSecurityUpdates
                ? ["The server no longer installs security updates by itself."]
                : ["The server installs security updates every day at the time above (unattended-upgrades or dnf-automatic).", "Other updates are not installed."]
            }
            confirmationText={null}
            step2ButtonText={p.autoSecurityUpdates ? "Turn off" : "Turn on"}
            onSubmit={async () => {
              await run("security/patches/auto-security-updates", { time });
            }}
          />
        ) : null}
        {!p.autoSecurityUpdatesSupported ? <p className="text-xs text-neutral-500 dark:text-fg-faint">Automatic security updates are supported on Debian, Ubuntu and RHEL-family servers. Run "Check for updates" first.</p> : null}
      </div>
    </SettingsSection>
  );
}

export function ServerSecurityPage({ page }: { page: "overview" | "patches" }) {
  return (
    <Layout title="Servers" href="/servers" navHref="/servers" documentTitle={page === "patches" ? "Patching" : "Security"}>
      {page === "patches" ? <ServerPatchesContent /> : <ServerSecurityContent />}
    </Layout>
  );
}
