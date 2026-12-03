// Derived from coollabsio/coolify@91b7e3e:resources/views/components/notification/smtp-server-picker.blade.php
// (Apache-2.0), modified.
//
// DP-253: the named SMTP servers of the instance's Transactional Email page (ManagesSmtpServers): the new server's
// callout with Cancel, or the server listbox with rename, delete (only with a saved server) and Add server with a
// template. The team's email page (NotificationSettings.tsx, DP-239) has the same picker inline.
import { useState, type FormEvent } from "react";
import { Reicon } from "./Reicon";
import { Callout, FormInput, Listbox, ModalConfirmation, ModalInput } from "./Coolify";

type Option = { value: string; label: string };

export function SmtpServerPicker(props: {
  serverName: string;
  serverOptions: Option[];
  templateOptions: Option[];
  savedCount: number;
  canUpdate: boolean;
  /** The new server's name while its fields are not saved yet. */
  newServer: string | null;
  errors: Record<string, string>;
  run: (action: string, over: Record<string, unknown>) => Promise<unknown>;
}) {
  const { serverName, serverOptions, templateOptions, savedCount, canUpdate, newServer, errors, run } = props;
  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState("");
  const [addTemplate, setAddTemplate] = useState<string | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renamed, setRenamed] = useState("");
  if (newServer !== null) {
    return (
      <div className="flex flex-col gap-3 lg:col-span-3">
        <Callout type="info" title={`New SMTP server: ${newServer}`}>
          Enter the settings, then save. The server {serverName} stays in the server list.
          <div className="mt-2">
            <button type="button" className="button" onClick={() => void run("deleteSmtpServer", { isNewSmtpServer: true })}>
              Cancel
            </button>
          </div>
        </Callout>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3 lg:col-span-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="w-full sm:w-72">
          <Listbox id="selectedSmtpServer" label="SMTP server" disabled={!canUpdate} options={serverOptions} value="active" onChange={(id) => void run("switchSmtpServer", { id })} />
        </div>
        {canUpdate ? (
          <>
            <ModalInput
              title="Rename SMTP server"
              open={renameOpen}
              onOpenChange={setRenameOpen}
              trigger={
                <button
                  type="button"
                  className="icon-button mb-0.5"
                  title="Rename server"
                  aria-label={`Rename SMTP server ${serverName}`}
                  onClick={() => {
                    setRenamed(serverName);
                    setRenameOpen(true);
                  }}
                >
                  <Reicon name="edit" className="size-3.5" />
                </button>
              }
            >
              <form
                className="application-settings-form flex flex-col gap-4"
                onSubmit={(e: FormEvent<HTMLFormElement>) => {
                  e.preventDefault();
                  setRenameOpen(false);
                  void run("renameSmtpServer", { renamedSmtpServerName: renamed });
                }}
              >
                <FormInput id="renamedSmtpServerName" label="Name" required value={renamed} onChange={setRenamed} error={errors.renamedSmtpServerName} helper="Name to find this server in the SMTP server list." />
                <div className="flex justify-end border-t border-neutral-200 pt-4 dark:border-white/[0.08]">
                  <button type="submit" className="button button-highlighted">
                    Save
                  </button>
                </div>
              </form>
            </ModalInput>
            {savedCount > 0 ? (
              <ModalConfirmation
                key={`delete-smtp-server-${serverName}`}
                title="Delete SMTP server?"
                actions={[`The SMTP server ${serverName} is deleted. Freeploy then uses the next server in the list.`]}
                confirmationText={null}
                step2ButtonText="Delete server"
                trigger={
                  <button type="button" className="icon-button mb-0.5 text-red-500 hover:text-red-600 dark:text-red-400 dark:hover:text-red-300" title="Delete server" aria-label={`Delete SMTP server ${serverName}`}>
                    <Reicon name="trash" className="size-3.5" />
                  </button>
                }
                onSubmit={async () => {
                  await run("deleteSmtpServer", {});
                }}
              />
            ) : null}
            <ModalInput
              title="Add SMTP server"
              open={addOpen}
              onOpenChange={setAddOpen}
              trigger={
                <button type="button" className="button ml-2" onClick={() => setAddOpen(true)}>
                  <Reicon name="plus" className="size-3.5" />
                  Add server
                </button>
              }
            >
              <form
                className="application-settings-form flex flex-col gap-4"
                onSubmit={(e: FormEvent<HTMLFormElement>) => {
                  e.preventDefault();
                  setAddOpen(false);
                  void run("addSmtpServer", { newSmtpServerName: addName, newSmtpServerTemplate: addTemplate }).then((page) => {
                    if (page) {
                      setAddName("");
                      setAddTemplate(null);
                    }
                  });
                }}
              >
                <FormInput id="newSmtpServerName" label="Name" placeholder="PostShiba production" required value={addName} onChange={setAddName} error={errors.newSmtpServerName} helper="Name to find this server in the SMTP server list." />
                <Listbox
                  id="newSmtpServerTemplate"
                  label="Template"
                  placeholder="None (enter the settings yourself)"
                  helper="Fills in the host, port, and encryption of the provider. You then enter the username and password from the provider."
                  options={templateOptions}
                  value={addTemplate}
                  onChange={setAddTemplate}
                  error={errors.newSmtpServerTemplate}
                />
                <div className="flex justify-end border-t border-neutral-200 pt-4 dark:border-white/[0.08]">
                  <button type="submit" className="button button-highlighted">
                    Add server
                  </button>
                </div>
              </form>
            </ModalInput>
          </>
        ) : null}
      </div>
    </div>
  );
}
