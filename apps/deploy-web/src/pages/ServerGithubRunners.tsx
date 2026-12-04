// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/{github-runners,github-runner-executions,
// sysbox-status}.blade.php and app/Livewire/Server/{GithubRunners,GithubRunnerExecutions,SysboxStatus}.php
// (Apache-2.0), modified.
//
// /server/{uuid}/github-runners (DP-222): ephemeral GitHub Actions runners for an organization GitHub App — the
// settings, the enable and disable switch, the recent runners (every 10 seconds) and the Sysbox status with its
// installation. The installation runs in the server's Workflow; DP-269: its "Sysbox Installation Logs" dialog (the
// x-process-dialog's <livewire:activity-monitor>) shows the activity's status and log until it ends, then the status
// is checked again ('sysboxInstalled').
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Layout, useSignedIn } from "../layout/Layout";
import { redirect } from "../lib/nav";
import { getJson, postJson, summarize } from "../lib/api";
import { notify, toast } from "../lib/toast";
import { Button, Callout, DangerCallout, Empty, FormInput, Listbox, ModalConfirmation, ModalInput, SettingsSection, StatusBadge, UnsavedBar } from "../components/Coolify";
import { activityDone, type SysboxActivity } from "../lib/sysbox-activity";
import { BetaBadge, limit, ServerWorkspace, serverUuidFromPath, type ServerInfo } from "./ServerChrome";

interface Form {
  githubAppId: string | null;
  labels: string;
  maxRunners: number | string;
  dockerMode: string;
  runnerImage: string | null;
  cpuLimit: string | null;
  memoryLimit: string | null;
  capacityWaitTimeout: number | string;
  idleTimeout: number | string;
  jobTimeout: number | string;
  isDedicated: boolean;
  allowPullRequests: boolean;
}

interface Execution {
  uuid: string;
  status: string;
  label: string;
  badge: "success" | "neutral" | "error" | "warning";
  repository: string;
  workflow: string | null;
  createdAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  conclusion: string | null;
  errorMessage: string | null;
  url: string | null;
  isActive: boolean;
}

interface Page {
  server: ServerInfo;
  canUpdate: boolean;
  canBuild: boolean;
  isBuildServer: boolean;
  apps: Array<{ id: string; uuid: string; label: string; missing: string[] }>;
  config: { isEnabled: boolean } | null;
  form: Form;
  executions: Execution[] | null;
  sysboxVersion: string;
  toasts: Array<{ type: "success" | "warning" | "error"; message: string }>;
  redirect?: string;
}

const FIELDS: Array<keyof Form> = ["githubAppId", "labels", "maxRunners", "dockerMode", "runnerImage", "cpuLimit", "memoryLimit", "capacityWaitTimeout", "idleTimeout", "jobTimeout", "isDedicated", "allowPullRequests"];
const NUMBER_FIELDS: Array<keyof Form> = ["maxRunners", "capacityWaitTimeout", "idleTimeout", "jobTimeout"];

const title = (name: string) => `${limit(name, 10)} > GitHub Runners | Freeploy`;
const DEFAULT_IMAGE = "ghcr.io/actions/actions-runner:latest";
const DOCKER_HELPER =
  "Docker: each job gets a private Docker daemon. The daemon runs privileged, so a job can get root access to this server. Use it only for trusted repositories.\n\nIsolated Docker: each job gets a private Docker daemon in an unprivileged Sysbox container. Everything that needs Docker works, and root in the job has no rights on this server. Needs Sysbox on the server.\n\nNo Docker: jobs run in an unprivileged container. JavaScript actions, composite actions, and shell steps work. Docker container actions, services, container jobs, and docker commands fail.\n\nThe host Docker socket is never shared.";

/** A UTC "Y-m-d H:i:s" as a Date. */
const at = (v: string | null): Date | null => (v ? new Date(`${v.replace(" ", "T")}Z`) : null);

/** Carbon's diffForHumans(): "3 minutes ago", or with `absolute` the span alone. */
function humanSpan(from: Date, to: Date, absolute = false): string {
  const seconds = Math.round(Math.abs(to.getTime() - from.getTime()) / 1000);
  const units: Array<[number, string]> = [
    [31536000, "year"],
    [2592000, "month"],
    [604800, "week"],
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
    [1, "second"],
  ];
  const [size, unit] = units.find(([s]) => seconds >= s) ?? [1, "second"];
  const n = Math.max(1, Math.floor(seconds / size));
  const span = `${n} ${unit}${n === 1 ? "" : "s"}`;
  return absolute ? span : to >= from ? `${span} ago` : `${span} from now`;
}

/** One line of the recent runners. */
function ExecutionRow({ e, canUpdate, onCancel }: { e: Execution; canUpdate: boolean; onCancel: (uuid: string) => Promise<void> }) {
  const now = new Date();
  const created = at(e.createdAt);
  const started = at(e.startedAt);
  const details = [created ? humanSpan(created, now) : null, started ? `ran ${humanSpan(started, at(e.completedAt) ?? now, true)}` : null, e.conclusion, e.errorMessage].filter(Boolean).join(" · ");
  return (
    <div className="flex items-center gap-4 border-b border-neutral-200 px-4 py-3 last:border-b-0 dark:border-white/[0.08]">
      <StatusBadge label={e.label} type={e.badge} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-neutral-950 dark:text-fg">
          {e.repository}
          {e.workflow ? <span className="font-normal text-neutral-500 dark:text-fg-dim"> · {e.workflow}</span> : null}
        </p>
        <p className="mt-0.5 truncate text-xs text-neutral-500 dark:text-fg-dim">{details}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {e.url ? (
          <a href={e.url} target="_blank" rel="noopener noreferrer" className="button">
            Open
          </a>
        ) : null}
        {e.isActive && canUpdate ? (
          <ModalConfirmation
            title="Cancel this runner?"
            buttonTitle="Cancel"
            actions={["The runner will be stopped and removed.", "A running workflow job fails."]}
            confirmationText={null}
            step2ButtonText="Cancel Runner"
            onSubmit={() => onCancel(e.uuid)}
          />
        ) : null}
      </div>
    </div>
  );
}

/** <livewire:server.sysbox-status>: a separate request, so the check never sends the unsaved fields. */
function SysboxStatus({ base, version, canUpdate }: { base: string; version: string; canUpdate: boolean }) {
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const check = useCallback(async () => {
    const r = await postJson<{ isInstalled: boolean }>(`${base}/sysbox`, {});
    if (r.ok) setInstalled(r.data.isInstalled);
    else setUnavailable(summarize(r.error.messages));
  }, [base]);
  // DP-269: the activity monitor — polled every second (wire:poll.1000ms) until the activity ends; leaving the page
  // (DP-255: no full load) stops it.
  const [activity, setActivity] = useState<SysboxActivity | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    void check();
    return () => {
      alive.current = false;
    };
  }, [check]);
  const monitor = async (id: string) => {
    while (alive.current) {
      const r = await getJson<{ activity: SysboxActivity }>(`${base}/sysbox/install/${encodeURIComponent(id)}`);
      if (r.data) setActivity(r.data.activity);
      if (r.data && activityDone(r.data.activity)) {
        // $this->dispatch('activityMonitor', $activity->id, 'sysboxInstalled'): checkSysbox() once it ended.
        void check();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  };
  const install = async () => {
    setInstalling(true);
    const r = await postJson<{ started: boolean; toasts: Page["toasts"]; activityId?: string | null }>(`${base}/sysbox/install`, {});
    setInstalling(false);
    if (!r.ok) return notify.error(summarize(r.error.messages));
    for (const t of r.data.toasts) toast(t.message, { type: t.type === "error" ? "danger" : t.type });
    if (r.data.started && r.data.activityId) {
      // sysbox-install-started: the process dialog opens on the activity.
      setActivity({ status: "queued", output: "", done: false });
      setLogsOpen(true);
      void monitor(r.data.activityId);
    }
  };
  const logs = (
    <ModalInput title="Sysbox Installation Logs" open={logsOpen} onOpenChange={setLogsOpen}>
      {activity ? (
        <div className="flex flex-col gap-2">
          <p className="text-[12px]">
            Status: {activity.status}
            {activity.done ? null : " …"}
          </p>
          <pre className="font-logs min-w-0 max-w-full max-h-[60vh] overflow-auto whitespace-pre-wrap wrap-anywhere text-[12px]">{activity.output || (activity.done ? "" : "Waiting for the installation to start…")}</pre>
        </div>
      ) : null}
    </ModalInput>
  );
  if (unavailable) return <Callout title="Sysbox status unavailable">{unavailable}</Callout>;
  if (installed === null) return null;
  if (installed)
    return (
      <>
        <Callout type="info" title="Sysbox is installed">
          Jobs get a private Docker daemon in an unprivileged container.
        </Callout>
        {logs}
      </>
    );
  return (
    <Callout type="warning" title="Sysbox is not installed">
      Isolated Docker needs the Sysbox runtime. Freeploy installs Sysbox {version} from the official package (Debian and Ubuntu, kernel 5.12 or newer). Docker reloads its configuration, and running containers are not restarted.
      {canUpdate ? (
        <div className="mt-3 flex gap-2">
          <Button onClick={() => void install()} disabled={installing}>
            Install Sysbox
          </Button>
          <Button onClick={() => void check()}>Check again</Button>
          {activity ? <Button onClick={() => setLogsOpen(true)}>Show logs</Button> : null}
        </div>
      ) : null}
      {logs}
    </Callout>
  );
}

function GithubRunnersContent() {
  const { me } = useSignedIn();
  const uuid = serverUuidFromPath();
  const base = `/v1/organizations/${me.team?.id ?? ""}/deploy/servers/${encodeURIComponent(uuid)}/github-runners`;
  const [page, setPage] = useState<Page | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  const show = useCallback((p: Page, keepForm = false) => {
    if (p.redirect) return redirect(p.redirect);
    setPage(p);
    if (!keepForm) setForm(p.form);
    for (const t of p.toasts ?? []) toast(t.message, { type: t.type === "error" ? "danger" : t.type });
  }, []);
  const load = useCallback(async () => {
    const r = await getJson<Page>(base);
    if (!r.data) {
      if (r.status === 404) redirect("/servers");
      return;
    }
    show({ ...r.data, toasts: [] });
  }, [base, show]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (page) document.title = title(page.server.name);
  }, [page]);
  // wire:poll.10s on the recent runners.
  useEffect(() => {
    if (!page?.executions) return;
    const timer = window.setInterval(() => {
      void getJson<Page>(base).then((r) => r.data && setPage((p) => (p ? { ...p, executions: r.data!.executions } : p)));
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [base, page?.executions]);

  if (!page || !form) return null;
  const { server, canUpdate } = page;
  const payload = () => Object.fromEntries(FIELDS.map((f) => [f, NUMBER_FIELDS.includes(f) && /^\d+$/.test(String(form[f])) ? Number(form[f]) : form[f]]));
  const send = async (path: string, method: "POST" | "PATCH") => {
    setSaving(true);
    const r = await postJson<Page>(base + path, payload(), method);
    setSaving(false);
    if (!r.ok) {
      const inline: Record<string, string> = {};
      for (const [f, m] of Object.entries(r.error.fields ?? {})) if (m[0]) inline[f] = m[0];
      setErrors(inline);
      if (!Object.keys(inline).length) notify.error(summarize(r.error.messages));
      return;
    }
    setErrors({});
    show(r.data);
  };
  const cancel = async (execution: string) => {
    const r = await postJson<Page>(`${base}/executions/${encodeURIComponent(execution)}/cancel`, {});
    if (!r.ok) return notify.error(summarize(r.error.messages));
    show(r.data, true);
  };
  const saved = page.form;
  const dirty = FIELDS.some((f) => String(form[f] ?? "") !== String(saved[f] ?? ""));
  const set = <K extends keyof Form>(f: K) => (v: Form[K]) => setForm({ ...form, [f]: v });
  const selected = page.apps.find((a) => a.id === form.githubAppId) ?? null;
  const enabled = page.config?.isEnabled ?? false;
  const helper = "Each workflow job runs in a new container that is deleted after the job.";
  const toggle = () => void send("/toggle", "POST");

  let body;
  if (!page.canBuild) {
    body = (
      <SettingsSection
        id="github-runners-section"
        title="GitHub Actions runners"
        helper={helper}
        actions={
          <>
            <BetaBadge />
            <a className="button" href={`/server/${server.uuid}`}>
              General settings
            </a>
          </>
        }
      >
        <Empty size="sm" title="This server is not enabled for builds" description="GitHub Actions runners need the Builds only or the Deployments and builds role. Change the server role in the General settings." iconName="play-circle" />
      </SettingsSection>
    );
  } else if (page.apps.length === 0) {
    body = (
      <Callout type="info" title="No organization GitHub App">
        Runners are registered at organization level. Add a GitHub App that belongs to an organization under Sources, and select &quot;Run workflow jobs on your servers&quot; when you register it.
      </Callout>
    );
  } else if (!enabled) {
    body = (
      <SettingsSection id="github-runners-section" title="GitHub Actions runners" helper={helper} actions={<BetaBadge />}>
        <Empty size="sm" title="Runners are disabled" description="Enable runners to take GitHub Actions workflow jobs on this server." iconName="play-circle">
          {canUpdate ? (
            page.isBuildServer ? (
              <Button highlighted onClick={toggle} disabled={saving}>
                Enable runners
              </Button>
            ) : (
              <ModalConfirmation
                title="Enable runners on this server?"
                trigger={<Button highlighted>Enable runners</Button>}
                actions={["Workflow jobs of the GitHub organization will run on this server next to your resources."]}
                confirmationText={null}
                warningMessage="This server also runs your resources. We do not recommend GitHub Actions runners here: workflow jobs use the same CPU, memory, and disk, and a heavy job can slow down or stop your resources. Use a server with the Builds only role for runners when you can."
                step2ButtonText="Enable runners"
                onSubmit={() => send("/toggle", "POST")}
              />
            )
          ) : null}
        </Empty>
      </SettingsSection>
    );
  } else {
    body = (
      <form
        className="contents"
        onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          void send("", "PATCH");
        }}
      >
        <UnsavedBar dirty={dirty} saving={saving} onSave={() => void send("", "PATCH")} />
        <SettingsSection
          id="github-runners-section"
          title="GitHub Actions runners"
          helper={`${helper} Use runs-on: [self-hosted, <your label>] in the workflow.`}
          actions={
            <>
              <BetaBadge />
              {canUpdate ? (
                <Button onClick={toggle} disabled={saving}>
                  Disable runners
                </Button>
              ) : null}
            </>
          }
        >
          {!page.isBuildServer ? (
            <Callout title="Runners share this server with your resources" className="mb-4">
              Workflow jobs use the same CPU, memory, and disk as the resources on this server. A heavy job can slow down or stop them. Use a server with the Builds only role for runners when you can.
            </Callout>
          ) : null}
          {form.dockerMode === "dind" ? (
            <Callout title="Use only for trusted repositories">
              In the privileged Docker mode, a malicious workflow can take control of this server. Use Isolated Docker (Sysbox) or No Docker to keep jobs away from the server. Every repository of the organization can use these runners, public ones too.
            </Callout>
          ) : null}
          {form.allowPullRequests ? (
            <Callout title="Pull request jobs run on this server" className="mt-4">
              In a public repository, anyone can open a pull request and change its workflow. Turn on approval for fork pull request workflows in the organization&apos;s Actions settings on GitHub, and do not use the privileged Docker mode.
            </Callout>
          ) : null}
          {selected && selected.missing.length > 0 ? (
            <DangerCallout title="The GitHub App is not ready" className="mt-4">
              Update the App on GitHub, then click Refetch on the App&apos;s Permissions page. Missing:
              <ul className="mt-1 list-disc pl-4">
                {selected.missing.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
              <div className="mt-2 flex flex-wrap gap-2">
                <a href={`/source/github/${selected.uuid}/permissions`} className="button">
                  Open App permissions
                </a>
              </div>
            </DangerCallout>
          ) : null}
          <div className="mt-4 grid gap-4 lg:grid-cols-2">
            <Listbox
              id="githubAppId"
              label="GitHub App"
              required
              helper="Organization GitHub App that receives the Workflow job webhook events."
              options={page.apps.map((a) => ({ value: a.id, label: a.label }))}
              value={form.githubAppId}
              onChange={set("githubAppId")}
              disabled={!canUpdate}
              error={errors.githubAppId}
            />
            <FormInput
              id="labels"
              label="Labels"
              required
              placeholder="coolify"
              helper="Comma-separated custom labels. Freeploy also registers self-hosted and linux. Jobs must ask for at least one custom label."
              value={form.labels}
              onChange={set("labels")}
              disabled={!canUpdate}
              error={errors.labels}
            />
            {page.isBuildServer ? (
              <Listbox
                id="isDedicated"
                label="Application builds"
                helper="Dedicated servers are not used for application builds while runners are enabled."
                options={[
                  { value: "false", label: "Also build applications" },
                  { value: "true", label: "Dedicated to runners" },
                ]}
                value={form.isDedicated ? "true" : "false"}
                onChange={(v) => set("isDedicated")(v === "true")}
                disabled={!canUpdate}
                error={errors.isDedicated}
              />
            ) : null}
            <Listbox
              id="allowPullRequests"
              label="Pull request jobs"
              helper="Runners fail jobs that a pull request started (pull_request, pull_request_target, and review events) before any step runs. Push, schedule, and manual jobs always run. Applies to runners that start after you save."
              options={[
                { value: "false", label: "Refuse pull request jobs" },
                { value: "true", label: "Run pull request jobs" },
              ]}
              value={form.allowPullRequests ? "true" : "false"}
              onChange={(v) => set("allowPullRequests")(v === "true")}
              disabled={!canUpdate}
              error={errors.allowPullRequests}
            />
          </div>
        </SettingsSection>

        <SettingsSection id="github-runners-resources-section" title="Resources" helper="Limits apply to the runner container and to its Docker sidecar.">
          <div className="grid gap-4 lg:grid-cols-3">
            <FormInput id="maxRunners" type="number" min={1} max={32} label="Parallel runners" required helper="Jobs wait in the queue when all runners are busy." value={String(form.maxRunners)} onChange={set("maxRunners")} disabled={!canUpdate} error={errors.maxRunners} />
            <FormInput id="cpuLimit" label="CPU limit" placeholder="2" helper="Number of CPUs for each runner. Empty means no limit." value={form.cpuLimit ?? ""} onChange={set("cpuLimit")} disabled={!canUpdate} error={errors.cpuLimit} />
            <FormInput id="memoryLimit" label="Memory limit" placeholder="4g" helper="Memory for each runner, for example 4g. Empty means no limit." value={form.memoryLimit ?? ""} onChange={set("memoryLimit")} disabled={!canUpdate} error={errors.memoryLimit} />
            <Listbox
              id="dockerMode"
              label="Docker in jobs"
              helper={DOCKER_HELPER}
              options={[
                { value: "dind", label: "Docker (privileged, full host access)" },
                { value: "sysbox", label: "Isolated Docker (Sysbox)" },
                { value: "none", label: "No Docker (isolated, no container actions)" },
              ]}
              value={form.dockerMode}
              onChange={set("dockerMode")}
              disabled={!canUpdate}
              error={errors.dockerMode}
            />
            <FormInput
              id="runnerImage"
              label="Runner image"
              placeholder={DEFAULT_IMAGE}
              helper="Empty uses the latest official runner image, which Freeploy pulls for every runner. Set a tag, for example ghcr.io/actions/actions-runner:2.337.0, to pin a version, or use a custom image based on the official one to add tools. GitHub stops sending jobs to runners that are more than 30 days old."
              value={form.runnerImage ?? ""}
              onChange={set("runnerImage")}
              disabled={!canUpdate}
              error={errors.runnerImage}
            />
          </div>
          {form.dockerMode === "sysbox" ? (
            <div className="mt-4">
              <SysboxStatus base={base} version={page.sysboxVersion} canUpdate={canUpdate} />
            </div>
          ) : null}
        </SettingsSection>

        <SettingsSection id="github-runners-timeouts-section" title="Timeouts" helper="All values are in minutes.">
          <div className="grid gap-4 lg:grid-cols-3">
            <FormInput id="capacityWaitTimeout" type="number" min={1} max={1440} label="Queue wait" required helper="A job that waits longer for a free runner is dropped." value={String(form.capacityWaitTimeout)} onChange={set("capacityWaitTimeout")} disabled={!canUpdate} error={errors.capacityWaitTimeout} />
            <FormInput id="idleTimeout" type="number" min={1} max={1440} label="Idle runner" required helper="A runner that gets no job in this time is removed." value={String(form.idleTimeout)} onChange={set("idleTimeout")} disabled={!canUpdate} error={errors.idleTimeout} />
            <FormInput id="jobTimeout" type="number" min={1} max={7200} label="Job" required helper="A job that runs longer is stopped." value={String(form.jobTimeout)} onChange={set("jobTimeout")} disabled={!canUpdate} error={errors.jobTimeout} />
          </div>
        </SettingsSection>
      </form>
    );
  }

  return (
    <ServerWorkspace server={server} orgId={me.team?.id} active="github-runners" canUpdate={canUpdate}>
      <div className="application-settings-form flex w-full flex-col gap-6">
        {body}
        {page.executions ? (
          <SettingsSection id="github-runners-executions-section" title="Recent runners" helper="Queued jobs, active runners, and their results. The list updates every 10 seconds." flush>
            {page.executions.length === 0 ? (
              <Empty size="sm" title="No runners yet" description="Workflow jobs that ask for this server's labels appear here." iconName="servers" />
            ) : (
              page.executions.map((e) => <ExecutionRow key={e.uuid} e={e} canUpdate={canUpdate} onCancel={cancel} />)
            )}
          </SettingsSection>
        ) : null}
      </div>
    </ServerWorkspace>
  );
}

export function ServerGithubRunnersPage() {
  return (
    <Layout title="Servers" href="/servers" navHref="/servers" documentTitle="GitHub Runners">
      <GithubRunnersContent />
    </Layout>
  );
}
