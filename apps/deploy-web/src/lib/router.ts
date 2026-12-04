// DP-255: the console's router over the History API (Coolify navigates with Livewire's wire:navigate: the layout stays,
// only the page changes). routes.ts's pageFor() stays the one table of pages; this only tracks where the browser is
// and tells the app when the page must change. No DOM here: history and location come in, so it is tested in Node.

/**
 * Same-origin paths that are not the console's pages: the edge's API and downloads, the sign-in-with-a-provider
 * redirects (they leave for GitHub or Google), sign-out, the built assets, and static files.
 */
const FULL_LOAD = [/^\/api(\/|$)/, /^\/download(\/|$)/, /^\/auth(\/|$)/, /^\/logout\/?$/, /^\/build\//, /^\/webhooks?(\/|$)/, /\.(svg|png|ico|jpe?g|webp|gif|json|txt|xml|js|css|map|pdf|zip|gz|tgz|webmanifest)$/i];

export interface Here {
  /** window.location.href */
  href: string;
}

/**
 * The path (with its query and fragment) the console navigates to for `url`, or null when the browser must load it:
 * another origin, another scheme, or a path in FULL_LOAD. A link that only changes the fragment of this page is left to
 * the browser too (it scrolls; nothing to render).
 */
export function spaTarget(url: string, here: Here): string | null {
  let target: URL;
  let current: URL;
  try {
    current = new URL(here.href);
    target = new URL(url, current);
  } catch {
    return null;
  }
  if (target.origin !== current.origin) return null;
  if (target.protocol !== "http:" && target.protocol !== "https:") return null;
  if (FULL_LOAD.some((re) => re.test(target.pathname))) return null;
  if (target.hash && target.pathname === current.pathname && target.search === current.search) return null;
  return target.pathname + target.search + target.hash;
}

export interface ClickLike {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
}

export interface AnchorLike {
  /** The href attribute as written (null when absent). */
  href: string | null;
  target: string;
  download: boolean;
  rel: string;
  /** data-full-load / data-native: the link must load the page (an install popup's opener, a sign-in link). */
  fullLoad: boolean;
}

/** The path to navigate to in the console for a click on `a`, or null to let the browser follow it. */
export function interceptClick(e: ClickLike, a: AnchorLike, here: Here): string | null {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return null;
  if (a.href === null || a.href === "" || a.download || a.fullLoad) return null;
  if (a.target && a.target.toLowerCase() !== "_self") return null;
  if (/(^|\s)external(\s|$)/i.test(a.rel)) return null;
  if (/^(javascript|mailto|tel):/i.test(a.href.trim())) return null;
  return spaTarget(a.href, here);
}

export interface Loc {
  pathname: string;
  search: string;
  hash: string;
}

export type NavKind = "push" | "replace" | "pop" | "page";

export interface Navigation {
  loc: Loc;
  kind: NavKind;
  /** Whether the page changes (another path or query); a fragment or a page's own history entry keeps it. */
  remount: boolean;
  /** The history entry's key (scroll positions are kept per entry). */
  entry: string;
}

export interface HistoryLike {
  readonly state: unknown;
  pushState(state: unknown, unused: string, url: string): void;
  replaceState(state: unknown, unused: string, url: string): void;
}

export interface RouterEnv {
  history: HistoryLike;
  location: { readonly href: string };
  /** A full page load (another origin, the API, sign-out…). */
  load(url: string, replace: boolean): void;
  newKey?: () => string;
}

/** The key the router keeps on its history entries. */
export const STATE_KEY = "__fp";

export function entryKey(state: unknown): string | null {
  if (state && typeof state === "object" && STATE_KEY in state) {
    const v = (state as Record<string, unknown>)[STATE_KEY];
    return typeof v === "string" ? v : null;
  }
  return null;
}

export function parseLoc(href: string): Loc {
  const u = new URL(href, "http://x");
  return { pathname: u.pathname, search: u.search, hash: u.hash };
}

export function locHref(loc: Loc): string {
  return loc.pathname + loc.search + loc.hash;
}

/**
 * A state for history.replaceState that keeps the router's entry key: a page that replaces the URL (a tab in the
 * query, a section's fragment) with a null state would otherwise drop it, and back/forward would lose the entry.
 */
export function keepEntryKey(current: unknown, next: unknown): unknown {
  const key = entryKey(current);
  if (key === null || entryKey(next) !== null) return next;
  if (next === null || next === undefined) return { [STATE_KEY]: key };
  if (typeof next === "object" && !Array.isArray(next)) return { ...(next as Record<string, unknown>), [STATE_KEY]: key };
  return next;
}

export interface Router {
  current(): Loc;
  entry(): string;
  /** Navigate to a path (or any URL: one the console does not render is a full load). Returns whether it stayed in the app. */
  navigate(to: string, opts?: { replace?: boolean }): boolean;
  /** The browser's back/forward (popstate). */
  pop(): void;
  /** A page changed the URL itself (history.pushState / replaceState outside the router). */
  pageChanged(kind: "push" | "replace"): void;
  subscribe(fn: (nav: Navigation) => void): () => void;
}

export function createRouter(env: RouterEnv): Router {
  const newKey = env.newKey ?? (() => Math.random().toString(36).slice(2, 10));
  let current = parseLoc(env.location.href);
  let entry = entryKey(env.history.state) ?? "";
  if (!entry) {
    entry = newKey();
    env.history.replaceState({ ...(typeof env.history.state === "object" && env.history.state ? env.history.state : {}), [STATE_KEY]: entry }, "", env.location.href);
  }
  // Whether the entry the browser is on was made by the router (a page's own pushState makes one that is not).
  let routerEntry = true;
  const listeners = new Set<(nav: Navigation) => void>();
  const emit = (nav: Navigation) => listeners.forEach((fn) => fn(nav));
  const changes = (a: Loc, b: Loc) => a.pathname !== b.pathname || a.search !== b.search;

  return {
    current: () => current,
    entry: () => entry,
    navigate(to, opts = {}) {
      const target = spaTarget(to, env.location);
      if (target === null) {
        env.load(to, !!opts.replace);
        return false;
      }
      const key = newKey();
      if (opts.replace) env.history.replaceState({ [STATE_KEY]: key }, "", target);
      else env.history.pushState({ [STATE_KEY]: key }, "", target);
      const prev = current;
      current = parseLoc(env.location.href);
      entry = key;
      routerEntry = true;
      // Another path or query is another page; the same URL again opens it afresh (a link to the page on screen
      // reloads it, as a click does in Coolify); only a new fragment keeps it.
      emit({ loc: current, kind: opts.replace ? "replace" : "push", remount: changes(prev, current) || prev.hash === current.hash, entry });
      return true;
    },
    pop() {
      const prev = current;
      const fromRouter = routerEntry;
      const key = entryKey(env.history.state);
      current = parseLoc(env.location.href);
      routerEntry = key !== null;
      entry = key ?? "";
      // The same path: a fragment, or a page's own entries (onboarding's steps), which the page follows itself.
      const remount = prev.pathname !== current.pathname || (prev.search !== current.search && fromRouter && routerEntry);
      emit({ loc: current, kind: "pop", remount, entry });
    },
    pageChanged(kind) {
      current = parseLoc(env.location.href);
      if (kind === "push") {
        routerEntry = false;
        entry = entryKey(env.history.state) ?? "";
      }
      emit({ loc: current, kind: "page", remount: false, entry });
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
