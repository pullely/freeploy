// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/project/shared/dns-provider-management.blade.php and
// app/Livewire/Concerns/InteractsWithDnsProviders.php (Apache-2.0), modified.
//
// DP-213: "Configure DNS" — the dialog an application's or a service's Domains page opens after a save when the added
// hostnames have zones at the org's DNS provider and their record is not made at once: each hostname with its
// credential, zone and target, and Create DNS record, Replace record (a conflict), "Managed by Freeploy" or "Add
// manually". The page sends the dialog's actions as its own (createDnsRecord, replaceDnsRecord) and passes back what
// they answer.
import { Callout, ModalConfirmation, StatusBadge, Button } from "./Coolify";
import { Dialog } from "../pages/ApplicationDomains";
import { toast, type ToastType } from "../lib/toast";

export interface DnsProposal {
  hostname: string;
  zoneId: string;
  zone: string;
  credential: string;
  target: string | null;
  managed: boolean;
}

export interface DnsConflict {
  recordId: string;
  current: string;
  proposed: string;
}

export interface DnsToast {
  type: "success" | "info" | "warning" | "error";
  message: string;
}

/** What a Domains save or a dialog action answers about DNS. */
export interface DnsOutcome {
  toasts: DnsToast[];
  dialog: DnsProposal[] | null;
  conflicts: Record<string, DnsConflict>;
}

export interface DnsDialogState {
  proposals: DnsProposal[];
  conflicts: Record<string, DnsConflict>;
}

export const NO_PUBLIC_ADDRESS_MESSAGE = "The server has no public IP address; add the DNS record manually.";

const TOAST_TYPE: Record<DnsToast["type"], ToastType> = { success: "success", info: "info", warning: "warning", error: "danger" };

/** The outcome's toasts, in order (Livewire's dispatch()). */
export function showDnsToasts(outcome: DnsOutcome | null | undefined): void {
  for (const t of outcome?.toasts ?? []) toast(t.message, { type: TOAST_TYPE[t.type] });
}

/** The dialog after an outcome: opened (or refreshed) with its proposals, the conflicts kept until they are replaced. */
export function nextDnsDialog(current: DnsDialogState | null, outcome: DnsOutcome | null | undefined): DnsDialogState | null {
  if (!outcome) return current;
  const conflicts = { ...(current?.conflicts ?? {}), ...outcome.conflicts };
  if (outcome.dialog) return { proposals: outcome.dialog, conflicts };
  if (current && Object.keys(outcome.conflicts).length) return { ...current, conflicts };
  return current;
}

export function DnsProviderDialog(props: {
  state: DnsDialogState;
  canUpdate: boolean;
  onClose: () => void;
  onCreate: (proposal: DnsProposal) => Promise<void>;
  onReplace: (proposal: DnsProposal, conflict: DnsConflict) => Promise<void>;
}) {
  const { state, canUpdate } = props;
  return (
    <Dialog title="Configure DNS" onClose={props.onClose}>
      <div className="flex flex-col gap-3">
        <p className="text-sm text-neutral-600 dark:text-fg-dim">Freeploy matched each hostname to a zone available through your connected DNS credentials.</p>
        {state.proposals.some((p) => !p.target) ? <Callout title="No public IP">{NO_PUBLIC_ADDRESS_MESSAGE}</Callout> : null}
        {state.proposals.map((proposal) => {
          const key = `${proposal.hostname}|${proposal.zoneId}`;
          const conflict = state.conflicts[key];
          return (
            <div key={key} className="flex flex-col gap-3 rounded-lg border border-neutral-200 p-3 dark:border-white/[0.08] sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 text-sm">
                <div className="truncate font-medium text-black dark:text-fg">{proposal.hostname}</div>
                <div className="text-xs text-neutral-500 dark:text-fg-dim">
                  {proposal.credential} · {proposal.zone}
                  {proposal.target ? ` · ${proposal.target}` : ""}
                </div>
              </div>
              {conflict ? (
                <div className="flex flex-col items-end gap-2 text-xs">
                  <span className="text-red-600 dark:text-red-400">Currently {conflict.current}</span>
                  <ModalConfirmation
                    title="Replace conflicting DNS record?"
                    buttonTitle="Replace record"
                    disabled={!canUpdate}
                    actions={[`Replace ${proposal.hostname} value ${conflict.current} with ${conflict.proposed}`, "Freeploy will manage the replaced record."]}
                    confirmationText={null}
                    step2ButtonText="Replace record"
                    onSubmit={() => props.onReplace(proposal, conflict)}
                  />
                </div>
              ) : proposal.managed ? (
                <StatusBadge label="Managed by Freeploy" type="success" />
              ) : !proposal.target ? (
                <span className="text-xs text-neutral-500 dark:text-fg-dim">Add manually</span>
              ) : (
                <Button highlighted disabled={!canUpdate} onClick={() => void props.onCreate(proposal)}>
                  Create DNS record
                </Button>
              )}
            </div>
          );
        })}
      </div>
    </Dialog>
  );
}
