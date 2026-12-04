// DP-310: the menu links whose pages Freeploy does not have and would need large new backend work for. Their links
// are left out of the menus; their routes stay, and a direct address shows "This page is not available in Freeploy yet".
//
//   (none left: DP-336 ported Files and DP-334 the Analytics pages)
//
// The global Metrics page (/metrics) is ported (pages/FleetMetrics.tsx) from each server's existing Metrics endpoint;
// DP-336 ported Files (pages/ContainerFiles.tsx, over DP-324's endpoints) and DP-334 the Analytics pages
// (pages/Analytics.tsx, over DP-323's traffic analytics endpoints), so their menu entries show again.

/** The sidebar's hrefs that are left out. */
export const HIDDEN_SIDEBAR_HREFS: ReadonlySet<string> = new Set<string>();

/** The pages of a server, application, service or database (the path below the resource) that are left out of its menu. */
export const HIDDEN_RESOURCE_PAGES: ReadonlySet<string> = new Set<string>();

/** Whether a sidebar link is shown. */
export const sidebarLinkShown = (href: string): boolean => !HIDDEN_SIDEBAR_HREFS.has(href);

/** Whether a resource menu entry (its path below the resource) is shown. */
export const resourcePageShown = (path: string): boolean => !HIDDEN_RESOURCE_PAGES.has(path);
