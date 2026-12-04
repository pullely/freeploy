// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/delete.blade.php and
// app/Livewire/Server/Delete.php (Apache-2.0), modified.
//
// /server/{uuid}/danger: delete the server. The confirmation asks for the
// server's name, then (DP-244) for the account password unless the session
// confirmed it in the last 3 hours, as Coolify's dialog does. DP-227: the
// dialog's checkboxes are render()'s (GET …/delete): Delete all resources,
// remove their containers from the server, remove the SSH key, and delete
// the cloud server at Hetzner, Vultr, DigitalOcean or Hostinger; the
// selected ones go with the delete (the edge forwards no body on a DELETE,
// so they travel in the query).
import { useEffect, useState } from "react";
import { Layout, useSignedIn } from "../layout/Layout";
import { navigate, redirect } from "../lib/nav";
import { getJson, postJson, summarize } from "../lib/api";
import { notify } from "../lib/toast";
import { DangerZone, ModalConfirmation, SettingsSection, type ConfirmationCheckbox, type ConfirmationOutcome } from "../components/Coolify";
import { isPasswordConfirmationRequired } from "../lib/password-confirmation";
import { limit, serverUuidFromPath, ServerWorkspace, type ServerInfo } from "./ServerChrome";

/** Delete::render()'s data (DP-227). */
interface DeletePageData {
  checkboxes: Array<{ id: string; label: string; defaultWarning: string; checked: boolean }>;
  resourcesToDelete: string[];
  detachedApplications: Array<{ name: string; serverName: string | null }>;
  isCoolifyHost: boolean;
}

const HOSTINGER_WARNING =
  "Hostinger deletes a VPS only at the end of its paid period. If you select to delete the VPS from Hostinger, Freeploy turns off its auto-renewal. The VPS keeps running until the paid period ends. Then Hostinger deletes it with all its data. To delete it now or to request a refund, cancel the VPS in hPanel.";
const ARCHIVE_WARNING =
  'This removes the option to undo the transfer. This archive is the copy that "Transfer back" and "Take back" use. Delete it only when the transfer works and you do not need to undo it.';

function ServerDeleteContent() {
  const { me } = useSignedIn();
  const uuid = serverUuidFromPath();
  const base = `/v1/organizations/${me.team?.id ?? ""}/deploy/servers/${encodeURIComponent(uuid)}`;
  const [server, setServer] = useState<ServerInfo | null>(null);
  const [canUpdate, setCanUpdate] = useState(false);
  const [page, setPage] = useState<DeletePageData | null>(null);

  useEffect(() => {
    void (async () => {
      const r = await getJson<{ server: ServerInfo; canUpdate: boolean }>(base);
      if (!r.data) {
        if (r.status === 404) redirect("/servers");
        return;
      }
      setServer(r.data.server);
      setCanUpdate(r.data.canUpdate);
      const options = await getJson<DeletePageData>(`${base}/delete`);
      if (options.data) setPage(options.data);
    })();
  }, [base]);
  useEffect(() => {
    if (server) document.title = `${limit(server.name, 10)} > Delete Server | Freeploy`;
  }, [server]);

  /** Delete::delete($password, $selectedActions): then redirectRoute('server.index'). DP-244: 423 asks for the password. */
  async function remove(selectedActions: string[]): Promise<ConfirmationOutcome> {
    const query = selectedActions.length ? `?actions=${encodeURIComponent(selectedActions.join(","))}` : "";
    const r = await postJson<{ deleted: boolean }>(base + query, {}, "DELETE");
    if (!r.ok) {
      if (isPasswordConfirmationRequired(r.error)) return { passwordRequired: true };
      notify.error(summarize(r.error.messages));
      return;
    }
    navigate("/servers");
  }

  if (!server) return null;
  // @if (! $server->is_coolify_host)
  if (page?.isCoolifyHost) return <ServerWorkspace server={server} orgId={me.team?.id} active="danger" canUpdate={canUpdate}><div className="application-settings-form w-full" /></ServerWorkspace>;
  const transferred = server.isTransferredAway;
  const hostinger = server.hostingerVirtualMachineId !== null && !transferred;
  const resources = page?.resourcesToDelete ?? [];
  const detached = page?.detachedApplications ?? [];
  const checkboxes: ConfirmationCheckbox[] = (page?.checkboxes ?? []).map((c) => ({ id: c.id, label: c.label, defaultWarning: c.defaultWarning, checked: c.checked }));
  const actions = [
    transferred
      ? "This server and the records of its resources will be permanently deleted from this Freeploy instance. Nothing on the server changes."
      : "This server will be permanently deleted from Freeploy.",
    ...detached.map((a) => `Application ${a.name} will be removed from this server and will keep running on ${a.serverName ?? ""}.`),
  ];
  const warningMessage = hostinger ? HOSTINGER_WARNING : transferred ? ARCHIVE_WARNING : undefined;
  return (
    <ServerWorkspace server={server} orgId={me.team?.id} active="danger" canUpdate={canUpdate}>
      <div className="application-settings-form w-full">
        <SettingsSection id="server-danger-section" title="Delete server" helper="Permanently remove this server and its configuration from Freeploy." className="server-danger-section">
          <DangerZone
            title="This action cannot be undone"
            action={
              <ModalConfirmation
                // The dialog's first step is chosen when it mounts: remounted once the checkboxes are read.
                key={page ? "options" : "loading"}
                title="Confirm Server Deletion?"
                buttonTitle="Delete server"
                disabled={!canUpdate}
                actions={actions}
                {...(warningMessage ? { warningMessage } : {})}
                checkboxes={checkboxes}
                confirmationText={server.name}
                confirmationLabel="Please confirm by entering the Server Name below"
                shortConfirmationLabel="Server Name"
                onSubmit={remove}
                {...(me.team?.id ? { confirmWithPassword: { orgId: me.team.id } } : {})}
              />
            }
          >
            <p>
              The server will be removed from Freeploy.
              {transferred
                ? " This server was transferred to another Freeploy instance. Only the records on this instance are deleted, also the records of its resources. The server, its containers, and its data stay as they are."
                : resources.length
                  ? " It currently contains managed resources. Enable force deletion in the confirmation only if those resources should also be removed."
                  : null}
            </p>
            {!transferred && resources.length ? (
              <div>
                <p>Deleted with &quot;Delete all resources&quot;:</p>
                <ul className="list-disc pl-5">
                  {resources.map((name, i) => (
                    <li key={`${name}-${i}`}>{name}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {detached.length ? (
              <div>
                <p>Removed only from this server (not deleted):</p>
                <ul className="list-disc pl-5">
                  {detached.map((a, i) => (
                    <li key={`${a.name}-${i}`}>
                      {a.name} will keep running on {a.serverName ?? ""}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {hostinger ? (
              <p>
                Hostinger deletes the VPS only at the end of its paid period, and only if you select this in the confirmation dialog.{" "}
                <a className="underline" href="https://hpanel.hostinger.com/" target="_blank" rel="noopener noreferrer">
                  Manage the VPS and billing in hPanel.
                </a>
              </p>
            ) : null}
            <p>Type the server name in the confirmation dialog to continue.</p>
          </DangerZone>
        </SettingsSection>
      </div>
    </ServerWorkspace>
  );
}

export function ServerDeletePage() {
  return (
    <Layout title="Servers" href="/servers" navHref="/servers" documentTitle="Delete Server">
      <ServerDeleteContent />
    </Layout>
  );
}
