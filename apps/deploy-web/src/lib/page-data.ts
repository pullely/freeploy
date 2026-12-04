// DP-255: the console's page data cache, between the pages' getJson() and the edge.
//
// - A page's first load (its first few seconds after a navigation) may be answered from an entry at most FRESH_MS
//   old, once: the data a link's hover prefetched, or the page's own data when it is opened again a moment later.
//   Everything else (polling, a reload after a save) reaches the edge; requests for one URL in flight are shared.
// - The URLs a page loads first are remembered per page URL, so hovering a link to a page seen before prefetches them.
// - Any write to the edge (a POST, PATCH, PUT or DELETE, by getJson's sibling postJson or a page's own fetch) drops
//   the whole cache, and so does a change of team or session: no page is ever served another team's answer.
import { edgeBase, fetchJson, routeGets, sessionToken } from "./api";
import { createRequestCache } from "./request-cache";

type Answer = { status: number; data: unknown };

const FRESH_MS = 10_000;
const PREFETCH_FRESH_MS = 5_000;
/** How long after a navigation a page's requests count as its first load. */
const FIRST_LOAD_MS = 3_000;
const MAX_URLS_PER_PAGE = 12;
const MAX_PAGES = 100;

const cache = createRequestCache<Answer>({ maxEntries: 200, clone: (v) => (typeof structuredClone === "function" ? structuredClone(v) : v) });
const keep = (a: Answer) => a.status >= 200 && a.status < 300 && a.data !== null;
const keyFor = (path: string) => `${sessionToken() ?? ""}\n${path}`;

let page = 0;
let pageStart = Number.NEGATIVE_INFINITY;
let pageUrl = "";
const firstLoads = new Map<string, string[]>();

let loading = 0;
const loadingListeners = new Set<() => void>();
const setLoading = (delta: number) => {
  loading += delta;
  loadingListeners.forEach((fn) => fn());
};

/** A page was committed at `url` (its path and query): its requests from now are its first load. */
export function beginPage(url: string): void {
  page++;
  pageStart = Date.now();
  pageUrl = url;
}

function remember(url: string, path: string): void {
  const list = firstLoads.get(url) ?? [];
  if (list.includes(path) || list.length >= MAX_URLS_PER_PAGE) return;
  firstLoads.delete(url);
  firstLoads.set(url, [...list, path]);
  while (firstLoads.size > MAX_PAGES) firstLoads.delete(firstLoads.keys().next().value as string);
}

routeGets((path, load) => {
  const first = Date.now() - pageStart < FIRST_LOAD_MS;
  if (!first) return cache.get(keyFor(path), load, { maxAge: 0, keep });
  remember(pageUrl, path);
  setLoading(1);
  return cache.get(keyFor(path), load, { maxAge: FRESH_MS, page, keep }).finally(() => setLoading(-1));
});

/** Prefetch the data a page at `url` (path and query) loaded the last time it was opened. */
export function prefetchPageData(url: string): Promise<void> {
  const paths = firstLoads.get(url) ?? [];
  return Promise.all(paths.map((path) => cache.prefetch(keyFor(path), () => fetchJson<unknown>(path), { maxAge: PREFETCH_FRESH_MS, keep }))).then(() => undefined);
}

/** Whether a page's first load is still waiting for the edge (the progress bar). */
export function pageLoading(): boolean {
  return loading > 0;
}
export function subscribePageLoading(fn: () => void): () => void {
  loadingListeners.add(fn);
  return () => loadingListeners.delete(fn);
}

type WriteListener = (path: string, method: string, body: string | null) => void;
const writeListeners = new Set<WriteListener>();
/** Called after every write to the edge with its path, method and JSON body (the layout refetches what it shows). */
export function onEdgeWrite(fn: WriteListener): () => void {
  writeListeners.add(fn);
  return () => writeListeners.delete(fn);
}

/** Drop every cached answer (a write, a team switch, a new session). */
export function invalidatePageData(): void {
  cache.invalidate();
}

function edgePath(input: RequestInfo | URL): string | null {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const base = edgeBase();
  return url.startsWith(base) ? url.slice(base.length) : null;
}

/**
 * Watch every write to the edge, whichever code makes it (postJson, the canvas, an upload): the cache is dropped when
 * it starts (so nothing read meanwhile is kept) and again when it ends.
 */
export function watchEdgeWrites(): void {
  const w = window as Window & { __fpWatch?: boolean };
  if (w.__fpWatch) return;
  w.__fpWatch = true;
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const path = method === "GET" || method === "HEAD" ? null : edgePath(input);
    if (path === null) return original(input, init);
    invalidatePageData();
    try {
      return await original(input, init);
    } finally {
      invalidatePageData();
      const body = typeof init?.body === "string" ? init.body : null;
      writeListeners.forEach((fn) => fn(path, method, body));
    }
  };
}
