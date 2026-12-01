// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/project/service/heading.blade.php
// (wire:poll.10000ms="checkStatus") and app/Livewire/Project/Service/Heading.php (Apache-2.0), modified.
//
// DP-141: after Deploy, Restart, Stop or Force Deploy the deployment Workflow runs the service's job; the heading
// reads the service's status again until the job has settled it, as Coolify's heading polls checkStatus.
export type ServiceHeadingAction = "start" | "force-deploy" | "restart" | "pull-restart" | "stop";

/** How often, and how many times, the heading reads the service's status after an action. */
export const SERVICE_POLL_MS = 3000;
export const SERVICE_POLL_TIMES = 60;
/** Reads made whatever the status, since the Workflow may not have changed it yet. */
export const SERVICE_POLL_AT_LEAST = 3;

/** Whether the status is where the action leaves the service: stopped after a stop, running (or degraded) after any other. */
export function serviceActionSettled(action: ServiceHeadingAction, status: string): boolean {
  const s = status.toLowerCase();
  if (s.includes("starting") || s.includes("restarting")) return false;
  if (action === "stop") return s.startsWith("exited") || s.startsWith("stopped");
  return s.includes("running") || s.includes("degraded");
}

/** The polls left after a read: none once settled (after the first few), else one less. */
export function nextServicePoll(left: number, action: ServiceHeadingAction, status: string): number {
  if (left <= 0) return 0;
  if (left > SERVICE_POLL_TIMES - SERVICE_POLL_AT_LEAST) return left - 1;
  return serviceActionSettled(action, status) ? 0 : left - 1;
}

/** The body of the action's POST: Stop's "Run Docker Cleanup" checkbox (Heading's $docker_cleanup). */
export function serviceActionBody(action: ServiceHeadingAction, selectedActions: readonly string[] | null): Record<string, unknown> {
  return action === "stop" && selectedActions !== null ? { docker_cleanup: selectedActions.includes("docker_cleanup") } : {};
}
