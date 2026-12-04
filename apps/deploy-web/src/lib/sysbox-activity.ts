// Derived from coollabsio/coolify@91b7e3e:app/Livewire/ActivityMonitor.php (polling until the activity's status is
// no longer in progress) (Apache-2.0), modified.
//
// DP-269: the Sysbox installation's activity, as deploy-core-worker answers it
// (GET …/servers/{uuid}/github-runners/sysbox/install/{activityId}).

export interface SysboxActivity {
  status: "queued" | "in_progress" | "finished" | "error" | "killed";
  output: string;
  done: boolean;
}

/** ActivityMonitor::polling(): the monitor stops once the activity is neither queued nor in progress. */
export function activityDone(activity: SysboxActivity): boolean {
  return activity.done || !(activity.status === "queued" || activity.status === "in_progress");
}
