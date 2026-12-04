// DP-310: the menu links whose pages Freeploy does not have and would need large new backend work for. Their links
// are left out of the menus; their routes stay, and a direct address shows "This page is not available in Freeploy yet".
//
//   - Analytics (/analytics, and a server's, an application's and a service's …/analytics): Coolify's request traffic
//     analytics, which Sentinel collects from the proxy's access logs and Coolify stores. Freeploy's Sentinel push
//     carries health and container state only; nothing collects or stores traffic.
//   - Files (an application's, a service's and a database's …/files): Coolify's experimental file browser of a
//     container (list, read, write, upload and download over docker exec). Freeploy has no such endpoints.
//
// The global Metrics page (/metrics) is ported (pages/FleetMetrics.tsx) from each server's existing Metrics endpoint.

/** The sidebar's hrefs that are left out. */
export const HIDDEN_SIDEBAR_HREFS: ReadonlySet<string> = new Set(["/analytics"]);

/** The pages of a server, application, service or database (the path below the resource) that are left out of its menu. */
export const HIDDEN_RESOURCE_PAGES: ReadonlySet<string> = new Set(["/analytics", "/files"]);

/** Whether a sidebar link is shown. */
export const sidebarLinkShown = (href: string): boolean => !HIDDEN_SIDEBAR_HREFS.has(href);

/** Whether a resource menu entry (its path below the resource) is shown. */
export const resourcePageShown = (path: string): boolean => !HIDDEN_RESOURCE_PAGES.has(path);
