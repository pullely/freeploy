// DP-255: the console's one router (lib/router.ts) and the way pages move: navigate() and redirect() in place of
// window.location.assign() and .replace(). A URL the console does not render (another origin, the API, a download)
// is still a full page load.
import { createContext, useContext } from "react";
import { createRouter, keepEntryKey, STATE_KEY, type Loc, type Router } from "./router";

let instance: Router | null = null;

/** The router, made on first use (after the page has loaded). */
export function router(): Router {
  if (instance) return instance;
  const nativePush = window.history.pushState.bind(window.history);
  const nativeReplace = window.history.replaceState.bind(window.history);
  const made = createRouter({
    history: { get state() { return window.history.state as unknown; }, pushState: nativePush, replaceState: nativeReplace },
    location: window.location,
    load: (url, replace) => (replace ? window.location.replace(url) : window.location.assign(url)),
  });
  instance = made;
  // A page that writes the URL itself (a tab in the query, onboarding's steps) keeps the router in step, and a
  // replaceState keeps the router's key on the entry.
  window.history.pushState = (state: unknown, unused: string, url?: string | URL | null) => {
    nativePush(state, unused, url);
    if (!(state && typeof state === "object" && STATE_KEY in state)) made.pageChanged("push");
  };
  window.history.replaceState = (state: unknown, unused: string, url?: string | URL | null) => {
    nativeReplace(keepEntryKey(window.history.state, state), unused, url);
    made.pageChanged("replace");
  };
  window.addEventListener("popstate", () => made.pop());
  return made;
}

// Some pages redirect while they render (no session: to /login), as they did with window.location.replace; the
// router's update then waits for the render to end.
const soon = (fn: () => void) => queueMicrotask(fn);

/** Go to a page of the console (history entry added), or load any other URL. */
export function navigate(to: string): void {
  soon(() => router().navigate(to));
}

/** Go to a page in place of this one (no history entry), as a server redirect does. */
export function redirect(to: string): void {
  soon(() => router().navigate(to, { replace: true }));
}

/** The location of the page on screen (it changes when the next page is ready, not on the click). */
export const LocationContext = createContext<Loc | null>(null);

export function useLocation(): Loc {
  return useContext(LocationContext) ?? router().current();
}
