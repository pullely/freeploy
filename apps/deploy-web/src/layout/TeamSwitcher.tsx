// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/switch-team.blade.php and
// app/Livewire/Team/Create.php (Apache-2.0), modified.
//
// The team switcher's behaviour: the user's other teams (switch-team's dropdown lists every team), "Invite people"
// (Team → Members) and the "New team" dialog (Team\Create: name and description, then the new team becomes the
// current one). The markup around it is the generated LayoutMarkup; this fills its teamList slot and onNewTeam.
import { useEffect, useState, type FormEvent } from "react";
import { fetchJson, postJson, summarize } from "../lib/api";
import { navigate } from "../lib/nav";
import { notify } from "../lib/toast";
import { FormInput, ModalInput } from "../components/Coolify";
import { closeAll } from "./disclosures";
import { teamSlug } from "../lib/team-slug";

export interface TeamSummary {
  id: string;
  name: string;
  slug: string;
}

/** The user's teams, read again whenever the current team changes (a switch, a new team, an accepted invitation). */
export function useTeams(currentTeamId: string | null): TeamSummary[] {
  const [teams, setTeams] = useState<TeamSummary[]>([]);
  useEffect(() => {
    let live = true;
    void fetchJson<{ organizations: TeamSummary[] }>("/v1/organizations").then((r) => {
      if (live) setTeams(r.data?.organizations ?? []);
    });
    return () => {
      live = false;
    };
  }, [currentTeamId]);
  return teams;
}

/** refreshSession($team): the picked team becomes the current one, as accepting an invitation does. */
export async function switchTeam(slug: string): Promise<boolean> {
  closeAll();
  const r = await postJson("/v1/auth/profile", { lastOrgSlug: slug }, "PATCH");
  if (!r.ok) {
    notify.error(summarize(r.error.messages));
    return false;
  }
  navigate("/");
  return true;
}

/** The rows under the current team in the switcher: the other teams, then "Invite people". */
export function TeamOptions({ teams, currentTeamId }: { teams: TeamSummary[]; currentTeamId: string | null }) {
  const others = teams.filter((t) => t.id !== currentTeamId);
  return (
    <>
      {others.map((t) => (
        <button key={t.id} type="button" className="listbox-option w-full" onClick={() => void switchTeam(t.slug)}>
          <span className="flex shrink-0 items-center justify-center rounded-md bg-neutral-200 font-semibold text-neutral-700 dark:bg-white/[0.1] dark:text-fg size-5 text-[11px]">
            {(t.name.trim()[0] ?? "?").toUpperCase()}
          </span>
          <span className="min-w-0 flex-1 truncate text-left">{t.name}</span>
        </button>
      ))}
      <a
        href="/team/members"
        className="listbox-option w-full"
        onClick={(e) => {
          e.preventDefault();
          closeAll();
          navigate("/team/members");
        }}
      >
        <svg className="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
          <path d="M15 19c0-2.2-2.7-4-6-4s-6 1.8-6 4M9 12a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM19 8v6M22 11h-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="min-w-0 flex-1 text-left">Invite people</span>
      </a>
    </>
  );
}

/** Team\Create: a name (required) and a description; the new team becomes the current one. */
export function NewTeamDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setName("");
    setDescription("");
    setError(undefined);
  }, [open]);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return setError("The name field is required.");
    setBusy(true);
    const r = await postJson<{ organization: TeamSummary }>("/v1/organizations", { name: trimmed, slug: teamSlug(trimmed) });
    if (!r.ok) {
      setBusy(false);
      // 412 is the plan's limit on teams; 404 is an instance that does not allow more than one.
      if (r.error.status === 404) return notify.error("Creating another team is not available yet.");
      if (r.error.fields?.name?.[0]) return setError(r.error.fields.name[0]);
      return notify.error(summarize(r.error.messages));
    }
    const team = r.data.organization;
    if (description.trim()) await postJson(`/v1/organizations/${team.id}/team`, { name: team.name, description: description.trim() }, "PATCH");
    setBusy(false);
    onOpenChange(false);
    notify.success(`Team ${team.name} created.`);
    await switchTeam(team.slug);
  }
  return (
    <ModalInput title="New team" open={open} onOpenChange={onOpenChange}>
      <form className="application-settings-form flex w-full flex-col gap-4" onSubmit={(e) => void submit(e)}>
        <FormInput id="new-team-name" label="Name" required value={name} onChange={setName} error={error} />
        <FormInput id="new-team-description" label="Description" value={description} onChange={setDescription} />
        <footer className="flex justify-end border-t border-neutral-200 pt-4 dark:border-white/[0.08]">
          <button className="button button-highlighted" type="submit" disabled={busy}>
            Create team
          </button>
        </footer>
      </form>
    </ModalInput>
  );
}
