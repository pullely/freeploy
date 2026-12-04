// DP-255: the single-page console — which links it opens itself, the router over the History API, the page data
// cache and the one copy of the signed-in user.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRouter, entryKey, interceptClick, keepEntryKey, spaTarget, STATE_KEY, type Navigation } from "../src/lib/router.ts";
import { createRequestCache } from "../src/lib/request-cache.ts";
import { changesUser, createMeStore, STORAGE_KEY, stateFrom, switchesTeam } from "../src/lib/me-store.ts";

const here = { href: "https://app.freeploy.io/projects?x=1" };
const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };
const link = (href: string | null, more: Partial<{ target: string; download: boolean; rel: string; fullLoad: boolean }> = {}) => ({ href, target: "", download: false, rel: "", fullLoad: false, ...more });

test("a same-origin page is opened in the console; another origin, the API, a download, sign-in and files are loaded", () => {
  assert.equal(spaTarget("/servers", here), "/servers");
  assert.equal(spaTarget("servers/abc?tab=1#x", { href: "https://app.freeploy.io/" }), "/servers/abc?tab=1#x");
  assert.equal(spaTarget("https://app.freeploy.io/team/members", here), "/team/members");
  assert.equal(spaTarget("https://github.com/apps/x/installations/new", here), null);
  assert.equal(spaTarget("https://api.freeploy.io/v1/x", here), null);
  for (const p of ["/api/v1/x", "/download/backup", "/auth/github/redirect", "/logout", "/build/index.js", "/favicon.svg", "/webhooks/github"]) assert.equal(spaTarget(p, here), null, p);
  // A fragment of this page: the browser scrolls.
  assert.equal(spaTarget("#section", here), null);
  assert.equal(spaTarget("/projects?x=1#section", here), null);
  // The same path with another query is another page.
  assert.equal(spaTarget("/projects?x=2", here), "/projects?x=2");
  // A tag name with a dot is still a page.
  assert.equal(spaTarget("/tags/v1.2", here), "/tags/v1.2");
});

test("a click is left to the browser with a modifier key, another button, a target, a download or data-full-load", () => {
  assert.equal(interceptClick(click, link("/servers"), here), "/servers");
  for (const k of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) assert.equal(interceptClick({ ...click, [k]: true }, link("/servers"), here), null, k);
  assert.equal(interceptClick({ ...click, button: 1 }, link("/servers"), here), null);
  assert.equal(interceptClick({ ...click, defaultPrevented: true }, link("/servers"), here), null);
  assert.equal(interceptClick(click, link("/servers", { target: "_blank" }), here), null);
  assert.equal(interceptClick(click, link("/servers", { target: "_self" }), here), "/servers");
  assert.equal(interceptClick(click, link("/servers", { download: true }), here), null);
  assert.equal(interceptClick(click, link("/servers", { rel: "noopener external" }), here), null);
  assert.equal(interceptClick(click, link("/servers", { fullLoad: true }), here), null);
  assert.equal(interceptClick(click, link(null), here), null);
  assert.equal(interceptClick(click, link("mailto:a@b.c"), here), null);
  assert.equal(interceptClick(click, link("javascript:void(0)"), here), null);
});

/** A browser's history and location, enough for the router. */
function fakeBrowser(start: string) {
  const origin = "https://app.freeploy.io";
  const entries: Array<{ url: string; state: unknown }> = [{ url: origin + start, state: null }];
  let index = 0;
  const loads: Array<{ url: string; replace: boolean }> = [];
  let n = 0;
  const history = {
    get state() {
      return entries[index]!.state;
    },
    pushState(state: unknown, _: string, url: string) {
      entries.splice(index + 1);
      entries.push({ url: new URL(url, entries[index]!.url).href, state });
      index++;
    },
    replaceState(state: unknown, _: string, url: string) {
      entries[index] = { url: new URL(url, entries[index]!.url).href, state };
    },
  };
  const location = {
    get href() {
      return entries[index]!.url;
    },
  };
  return {
    env: { history, location, load: (url: string, replace: boolean) => loads.push({ url, replace }), newKey: () => `k${++n}` },
    history,
    loads,
    go(delta: number) {
      index += delta;
    },
  };
}

test("the router pushes and replaces entries with its key, and says when the page changes", () => {
  const b = fakeBrowser("/projects");
  const r = createRouter(b.env);
  const navs: Navigation[] = [];
  r.subscribe((nav) => navs.push(nav));
  // The first entry gets a key too, so back to it is the router's.
  assert.equal(entryKey(b.history.state), "k1");
  assert.equal(r.navigate("/servers"), true);
  assert.deepEqual(r.current(), { pathname: "/servers", search: "", hash: "" });
  assert.equal(entryKey(b.history.state), "k2");
  assert.equal(navs.at(-1)!.kind, "push");
  assert.equal(navs.at(-1)!.remount, true);
  // Same page again: opened afresh, as a click reloads it in Coolify.
  r.navigate("/servers");
  assert.equal(navs.at(-1)!.remount, true);
  // A fragment of the page on screen is the browser's (it scrolls; the page stays).
  assert.equal(r.navigate("/servers#proxy"), false);
  assert.deepEqual(b.loads, [{ url: "/servers#proxy", replace: false }]);
  // Another page with a fragment is a page change; the fragment is scrolled to once it renders.
  r.navigate("/server/abc/security#host-key", { replace: true });
  assert.equal(navs.at(-1)!.kind, "replace");
  assert.equal(navs.at(-1)!.remount, true);
  assert.equal(navs.at(-1)!.loc.hash, "#host-key");
  // Another origin is a full load, and nothing is pushed.
  assert.equal(r.navigate("https://github.com/login"), false);
  assert.deepEqual(b.loads.at(-1), { url: "https://github.com/login", replace: false });
  r.navigate("/api/x", { replace: true });
  assert.deepEqual(b.loads.at(-1), { url: "/api/x", replace: true });
});

test("back and forward change the page, except a page's own entries on the same path", () => {
  const b = fakeBrowser("/onboarding");
  const r = createRouter(b.env);
  const navs: Navigation[] = [];
  r.subscribe((nav) => navs.push(nav));
  r.navigate("/servers");
  b.go(-1);
  r.pop();
  assert.equal(navs.at(-1)!.kind, "pop");
  assert.equal(navs.at(-1)!.remount, true);
  assert.equal(navs.at(-1)!.entry, "k1");
  assert.equal(r.current().pathname, "/onboarding");
  // Onboarding pushes its steps itself (history.pushState with its own state); back between them keeps the page.
  b.history.pushState(null, "", "/onboarding?step=server");
  r.pageChanged("push");
  assert.equal(navs.at(-1)!.kind, "page");
  assert.equal(navs.at(-1)!.remount, false);
  assert.equal(r.current().search, "?step=server");
  b.go(-1);
  r.pop();
  assert.equal(navs.at(-1)!.remount, false);
  // Between two of the router's entries on one path, another query is another page.
  r.navigate("/onboarding?step=a");
  r.navigate("/onboarding?step=b");
  b.go(-1);
  r.pop();
  assert.equal(navs.at(-1)!.remount, true);
  assert.equal(r.current().search, "?step=a");
});

test("a page's replaceState keeps the router's key on the entry", () => {
  assert.deepEqual(keepEntryKey({ [STATE_KEY]: "k1" }, null), { [STATE_KEY]: "k1" });
  assert.deepEqual(keepEntryKey({ [STATE_KEY]: "k1" }, { a: 1 }), { a: 1, [STATE_KEY]: "k1" });
  assert.deepEqual(keepEntryKey({ [STATE_KEY]: "k1" }, { [STATE_KEY]: "k2" }), { [STATE_KEY]: "k2" });
  assert.equal(keepEntryKey(null, null), null);
  assert.equal(keepEntryKey({ [STATE_KEY]: "k1" }, "x"), "x");
});

test("the request cache serves a fresh entry once per page load, shares requests in flight, and forgets on a write", async () => {
  let t = 1000;
  const cache = createRequestCache<{ status: number; data: unknown }>({ now: () => t });
  let calls = 0;
  const load = () => Promise.resolve({ status: 200, data: { n: ++calls } });
  const keep = (a: { status: number }) => a.status === 200;
  // Two parts of a page asking at once: one request.
  const [a, b] = await Promise.all([cache.get("/x", load, { maxAge: 10_000, page: 1, keep }), cache.get("/x", load, { maxAge: 10_000, page: 1, keep })]);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  // The same page load asking again (polling) reaches the edge.
  await cache.get("/x", load, { maxAge: 10_000, page: 1, keep });
  assert.equal(calls, 2);
  // The next page load is answered from the cache, once.
  t += 2000;
  assert.deepEqual(await cache.get("/x", load, { maxAge: 10_000, page: 2, keep }), { status: 200, data: { n: 2 } });
  assert.equal(calls, 2);
  await cache.get("/x", load, { maxAge: 10_000, page: 2, keep });
  assert.equal(calls, 3);
  // Too old: the edge.
  t += 20_000;
  await cache.get("/x", load, { maxAge: 10_000, page: 3, keep });
  assert.equal(calls, 4);
  // maxAge 0 never serves an entry.
  await cache.get("/x", load, { maxAge: 0, keep });
  assert.equal(calls, 5);
  // A write drops everything, and a request in flight from before it is not kept.
  let release!: (v: { status: number; data: unknown }) => void;
  const slow = cache.get("/y", () => new Promise((ok) => (release = ok)), { maxAge: 10_000, page: 4, keep });
  cache.invalidate();
  assert.equal(cache.size, 0);
  release({ status: 200, data: "old" });
  await slow;
  assert.equal(cache.peek("/y"), undefined);
  // Errors are not kept.
  await cache.get("/z", () => Promise.resolve({ status: 404, data: null }), { maxAge: 10_000, page: 5, keep });
  assert.equal(cache.peek("/z"), undefined);
});

test("a prefetch fills the cache for the next page load and skips what is fresh", async () => {
  let t = 0;
  const cache = createRequestCache<number>({ now: () => t, clone: (v) => v });
  let calls = 0;
  const load = () => Promise.resolve(++calls);
  await cache.prefetch("/a", load, { maxAge: 5000 });
  await cache.prefetch("/a", load, { maxAge: 5000 });
  assert.equal(calls, 1);
  t = 1000;
  assert.equal(await cache.get("/a", load, { maxAge: 10_000, page: 7 }), 1);
  assert.equal(calls, 1);
  // A failing prefetch is only a miss.
  await cache.prefetch("/b", () => Promise.reject(new Error("offline")), { maxAge: 5000 });
  assert.equal(cache.peek("/b"), undefined);
});

test("the cache keeps at most maxEntries, oldest out first", async () => {
  const cache = createRequestCache<number>({ maxEntries: 2 });
  for (const k of ["a", "b", "c"]) await cache.get(k, () => Promise.resolve(1), { maxAge: 1000 });
  assert.equal(cache.peek("a"), undefined);
  assert.ok(cache.peek("b") && cache.peek("c"));
});

const session = { user: { id: "usr_1", email: "a@b.c", displayName: "A", lastOrgSlug: "two" } };
const orgs = [
  { id: "org_1", name: "One", slug: "one" },
  { id: "org_2", name: "Two", slug: "two" },
];

test("the user's team is the org they last worked in, else their first; the blocks of Coolify's middleware", () => {
  const s = stateFrom(session, orgs, false, "https://api");
  assert.equal(s.me?.team?.id, "org_2");
  assert.equal(stateFrom({ user: { ...session.user, lastOrgSlug: null } }, orgs, false, "").me?.team?.id, "org_1");
  assert.equal(stateFrom(session, [], false, "").me?.team, null);
  assert.equal(stateFrom({ ...session, verificationRequired: true, emailVerified: false }, orgs, false, "").verificationBlocked, true);
  assert.equal(stateFrom({ ...session, twoFactorConfirmed: false }, [{ ...orgs[1]!, isTwoFactorRequired: true }], false, "").twoFactorBlocked, true);
  assert.equal(stateFrom({ ...session, avatarPath: "/v1/a.jpg" }, orgs, true, "https://api").me?.avatarUrl, "https://api/v1/a.jpg");
});

function fakeEdge() {
  const calls: string[] = [];
  let team = "two";
  const answers: Record<string, () => { status: number; data: unknown }> = {
    "/v1/auth/session": () => ({ status: 200, data: { user: { ...session.user, lastOrgSlug: team } } }),
    "/v1/organizations": () => ({ status: 200, data: { organizations: orgs } }),
    "/v1/platform/operator": () => ({ status: 200, data: { operator: false } }),
  };
  const store = new Map<string, string>();
  return {
    calls,
    store,
    setTeam: (t: string) => (team = t),
    signOut: () => (answers["/v1/auth/session"] = () => ({ status: 401, data: null })),
    deps: {
      getJson: <T>(path: string) => {
        calls.push(path);
        return Promise.resolve(answers[path]!() as { status: number; data: T | null });
      },
      edgeBase: () => "https://api",
      token: () => "tok",
      storage: { get: (k: string) => store.get(k) ?? null, set: (k: string, v: string) => void store.set(k, v), remove: (k: string) => void store.delete(k) },
    },
  };
}

const settled = () => new Promise((ok) => setTimeout(ok, 0));

test("the user is fetched once for the console and kept for the tab; a reload paints from the copy and revalidates", async () => {
  const edge = fakeEdge();
  const store = createMeStore(edge.deps);
  store.ensure();
  store.ensure();
  await settled();
  assert.equal(edge.calls.filter((c) => c === "/v1/auth/session").length, 1);
  assert.equal(store.get().me?.team?.id, "org_2");
  assert.equal(store.get().validated, true);
  // Another page: nothing fetched.
  store.ensure();
  assert.equal(edge.calls.length, 3);
  // A reload (a new store in the same tab): the copy at once, then the edge.
  assert.ok(edge.store.get(STORAGE_KEY));
  const again = createMeStore(edge.deps);
  again.ensure();
  assert.equal(again.get().me?.team?.id, "org_2");
  assert.equal(again.get().validated, false);
  await settled();
  assert.equal(again.get().validated, true);
  // Another session's copy is not used.
  const other = createMeStore({ ...edge.deps, token: () => "other" });
  other.ensure();
  assert.equal(other.get().me, null);
});

test("DP-301: whether the user is an operator is asked once per session; a member's 404 is kept as 'no'", async () => {
  const edge = fakeEdge();
  const deps = { ...edge.deps, getJson: <T>(path: string) => (path === "/v1/platform/operator" ? (edge.calls.push(path), Promise.resolve({ status: 404, data: null as T | null })) : edge.deps.getJson<T>(path)) };
  const probes = () => edge.calls.filter((c) => c === "/v1/platform/operator").length;
  const store = createMeStore(deps);
  store.ensure();
  await settled();
  assert.equal(store.get().operator, false);
  assert.equal(probes(), 1);
  // A write that changes the user, and a team switch: the session and orgs again, not the operator probe.
  await store.revalidate();
  await store.revalidate(true);
  assert.equal(probes(), 1);
  assert.equal(edge.calls.filter((c) => c === "/v1/auth/session").length, 3);
  // A reload in the same tab: the kept answer.
  const again = createMeStore(deps);
  again.ensure();
  await settled();
  assert.equal(again.get().validated, true);
  assert.equal(again.get().operator, false);
  assert.equal(probes(), 1);
  // Another session (a new sign-in) asks again.
  const other = createMeStore({ ...deps, token: () => "other" });
  other.ensure();
  await settled();
  assert.equal(probes(), 2);
});

test("DP-301: an operator's answer is kept for the session too; a failed probe is asked again", async () => {
  const edge = fakeEdge();
  let answer: { status: number; data: unknown } = { status: 503, data: null };
  const deps = { ...edge.deps, getJson: <T>(path: string) => (path === "/v1/platform/operator" ? (edge.calls.push(path), Promise.resolve(answer as { status: number; data: T | null })) : edge.deps.getJson<T>(path)) };
  const probes = () => edge.calls.filter((c) => c === "/v1/platform/operator").length;
  const store = createMeStore(deps);
  store.ensure();
  await settled();
  assert.equal(store.get().operator, false);
  answer = { status: 200, data: { operator: true } };
  await store.revalidate();
  assert.equal(store.get().operator, true);
  answer = { status: 404, data: null };
  await store.revalidate();
  assert.equal(store.get().operator, true);
  assert.equal(probes(), 2);
});

test("a team switch holds the page back (the chrome stays) until the new team is known", async () => {
  const edge = fakeEdge();
  const store = createMeStore(edge.deps);
  store.ensure();
  await settled();
  edge.setTeam("one");
  const done = store.revalidate(true);
  assert.equal(store.get().me, null);
  assert.equal(store.get().chromeMe?.team?.id, "org_2");
  await done;
  assert.equal(store.get().me?.team?.id, "org_1");
  assert.equal(store.get().chromeMe?.team?.id, "org_1");
});

test("a signed-out session is said so, and the tab's copy dropped", async () => {
  const edge = fakeEdge();
  const store = createMeStore(edge.deps);
  store.ensure();
  await settled();
  edge.signOut();
  await store.revalidate();
  assert.equal(store.get().status, "signed-out");
  assert.equal(edge.store.has(STORAGE_KEY), false);
});

test("which writes switch the team and which change the user", () => {
  assert.equal(switchesTeam("/v1/auth/profile", "PATCH", '{"lastOrgSlug":"x"}'), true);
  assert.equal(switchesTeam("/v1/auth/profile", "PATCH", '{"name":"x"}'), false);
  assert.equal(switchesTeam("/v1/organizations", "POST", "{}"), true);
  assert.equal(switchesTeam("/v1/organizations/org_1", "DELETE", null), true);
  assert.equal(switchesTeam("/v1/organizations/org_1/deploy/servers", "POST", "{}"), false);
  assert.equal(switchesTeam("/v1/team-invitations/abc", "POST", "{}"), true);
  assert.equal(changesUser("/v1/auth/avatar"), true);
  assert.equal(changesUser("/v1/auth/login"), false);
  assert.equal(changesUser("/v1/organizations/org_1/team/members/x"), true);
  assert.equal(changesUser("/v1/organizations/org_1/deploy/projects"), false);
});
