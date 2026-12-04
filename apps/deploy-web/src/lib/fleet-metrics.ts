// DP-310: what the global Metrics page (/metrics, pages/FleetMetrics.tsx) computes. No DOM here.

/** A server as GET …/servers lists it: what the page reads. */
export interface FleetServer {
  uuid: string;
  name: string;
}

/** The servers the page shows a card for, by name (fleet/metrics.blade.php's server listbox order). */
export function metricsServers(servers: readonly FleetServer[]): FleetServer[] {
  return [...servers].sort((a, b) => a.name.localeCompare(b.name));
}

/** The server listbox: "All servers", then each server. */
export function fleetServerOptions(servers: readonly FleetServer[]): Array<{ value: string; label: string }> {
  return [{ value: "", label: "All servers" }, ...servers.map((s) => ({ value: s.uuid, label: s.name }))];
}

/**
 * <x-live-toggle title="… (updates every 60 seconds)">: the fleet page refreshes every minute while live, whatever the
 * range, as each server's card asks its own Sentinel over SSH; null when live refresh is off.
 */
export function fleetPollSeconds(live: boolean): number | null {
  return live ? 60 : null;
}
