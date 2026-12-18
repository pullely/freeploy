// Derived from coollabsio/coolify@91b7e3e:resources/views/layouts/app.blade.php,
// resources/views/components/navbar.blade.php and
// resources/views/livewire/layout-popups.blade.php (Apache-2.0), modified.
//
// The signed-in layout: Coolify's markup (generated from the reference's
// rendered page) with the signed-in user, their team, the current page and the
// stored appearance bound in. A visitor without a session goes to /login, as
// Laravel's auth middleware sends them.
//
// DP-255: the layout (Shell) is mounted once by ShellHost and stays while pages change, as Coolify's wire:navigate
// keeps it; a page's <Layout> registers its title there and renders its content into the shell's <main>.
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { LayoutMarkup } from "./generated/LayoutMarkup";
import { clearSession, fetchJson, getJson, postJson, sessionToken } from "../lib/api";
import { appearance, type PageWidth } from "../theme";
import { closeAll, useDisclosures } from "./disclosures";
import { activeSubmenu, childActive, mainMenuActive, sidebarMenu, type NavSwap } from "./sidebar";
import { Toasts } from "./Toasts";
import { platformSlots } from "./PlatformMenu";
import { showMonthlyReminder } from "../lib/reminder";
import { redirect, useLocation } from "../lib/nav";
import { sidebarLinkShown } from "../lib/unported";
import { meStore } from "../lib/session";
import { onEdgeWrite } from "../lib/page-data";
import { changesTeamAvatar, teamAvatarOf, teamAvatarPath, type TeamAvatarAnswer } from "../lib/team-avatar";
import type { Me } from "../lib/me-store";
import { ShellHostContext, type ShellProps } from "./ShellHost";
import { NewTeamDialog, TeamOptions, useTeams } from "./TeamSwitcher";

export type { Me } from "../lib/me-store";

/** layouts/app.blade.php with $fullBleed (the canvases): the shell is a full-height column and main fills it. */
const SHELL = "app-shell dark:text-inherit text-black";
const SHELL_CANVAS = `${SHELL} app-shell-canvas flex h-dvh flex-col`;
const MAIN_FULL = "app-main app-main-full relative min-h-0 flex-1 bg-neutral-50 dark:bg-app lg:pt-12 lg:ml-56 transition-[margin] duration-200";
const MAIN = "app-main min-h-screen bg-neutral-50 dark:bg-app px-5 py-6 sm:px-8 lg:px-10 lg:pt-[calc(3rem+1.75rem)] lg:pb-10 lg:ml-56 transition-[margin] duration-200";

/** The signed-in user and team for pages inside the layout, and a way to update them after a save. */
export const MeContext = createContext<{ me: Me; setMe: (me: Me) => void } | null>(null);
export function useSignedIn(): { me: Me; setMe: (me: Me) => void } {
  const ctx = useContext(MeContext);
  if (!ctx) throw new Error("useSignedIn outside <Layout>");
  return ctx;
}

const setMe = (me: Me) => meStore.set(me);

/**
 * The session's user and their current team (the org they last worked in, else their first), from the console's one
 * copy (lib/session.ts): fetched once, kept for the tab and revalidated in the background. A visitor without a
 * session goes to /login; an unverified account (Coolify Cloud's DecideWhatToDoWithUser) to /verify; a member of a
 * team that requires 2FA without it (DP-214, RequireTeamTwoFactor) to /two-factor-required.
 */
export function useMe(): [Me | null, (me: Me) => void] {
  const state = useSyncExternalStore(meStore.subscribe, meStore.get);
  const { pathname } = useLocation();
  useEffect(() => {
    if (!sessionToken()) return redirect("/login");
    meStore.ensure();
  }, []);
  const twoFactorBlocked = state.twoFactorBlocked && !twoFactorSetupPath(pathname);
  // A restored (or revalidating) copy only holds the page back; the redirects wait for the edge's answer.
  useEffect(() => {
    if (state.status === "signed-out") {
      clearSession();
      meStore.clear();
      redirect("/login");
    } else if (!state.validated) return;
    else if (state.verificationBlocked) redirect("/verify");
    else if (twoFactorBlocked) redirect("/two-factor-required");
  }, [state.status, state.validated, state.verificationBlocked, twoFactorBlocked]);
  return [state.verificationBlocked || twoFactorBlocked ? null : state.me, setMe];
}

/** allowedPathsForTwoFactorSetup(): the pages a member configures 2FA (or leaves) on, and the profile it is set up on. */
export function twoFactorSetupPath(pathname: string): boolean {
  const path = pathname.replace(/^\/+|\/+$/g, "");
  return ["two-factor-required", "two-factor-required/switch-team", "two-factor-challenge", "logout", "user/confirm-password", "passkeys/confirm", "profile"].includes(path);
}

function reminderDismissed(): boolean {
  try {
    return !showMonthlyReminder(localStorage.getItem("popupNotification"));
  } catch {
    return false; // storage blocked: show it, as Coolify does
  }
}

function initial(s: string): string {
  return (s.trim()[0] ?? "").toUpperCase();
}

export interface LayoutProps {
  /** The breadcrumb's page name and link (Coolify's page context). */
  title: string;
  href: string;
  /** The document title's page name, when it differs from the breadcrumb. */
  documentTitle?: string;
  /** The search button's tooltip: pages with searchable sections say so. */
  searchTitle?: string;
  /** Overlays a page teleports to <body> (dialogs, popups). */
  portal?: ReactNode;
  /** The main menu item to mark current, when it is not this page's path (a server's pages mark Servers). */
  navHref?: string;
  /** Full-bleed pages (canvases) fill the space between the top bar and the sidebar. */
  fullBleed?: boolean;
  children: ReactNode;
}

let nextLayoutId = 0;

/**
 * A signed-in page: its title and options go to the shell (which stays mounted across pages), its content into the
 * shell's <main>. The content waits for the user, and starts over when the team changes.
 */
export function Layout(props: LayoutProps) {
  const host = useContext(ShellHostContext);
  if (!host) throw new Error("<Layout> outside <ShellHost>");
  const [me] = useMe();
  const id = useRef(0);
  if (!id.current) id.current = ++nextLayoutId;
  const { title, href, documentTitle, searchTitle, navHref, fullBleed } = props;
  const { register, unregister } = host;
  useLayoutEffect(() => {
    register(id.current, { title, href, documentTitle, searchTitle, navHref, fullBleed }, Shell);
  }, [register, title, href, documentTitle, searchTitle, navHref, fullBleed]);
  useLayoutEffect(() => {
    const mine = id.current;
    return () => unregister(mine);
  }, [unregister]);
  useEffect(() => {
    document.title = `${documentTitle ?? title} | Freeploy`;
  }, [title, documentTitle]);
  if (!me || !host.mainEl) return null;
  return (
    <MeContext.Provider value={{ me, setMe }}>
      {createPortal(<Fragment key={me.team?.id ?? ""}>{props.children}</Fragment>, host.mainEl)}
      {props.portal && host.portalEl ? createPortal(props.portal, host.portalEl) : null}
    </MeContext.Provider>
  );
}

/** A few grey bars in the content while the next page has not rendered yet. */
function ContentSkeleton() {
  return (
    <div aria-hidden="true" className="flex animate-pulse flex-col gap-4 pt-2">
      <div className="h-7 w-48 rounded-md bg-neutral-200 dark:bg-white/[0.06]" />
      <div className="h-4 w-80 max-w-full rounded bg-neutral-200 dark:bg-white/[0.05]" />
      <div className="h-32 w-full rounded-lg bg-neutral-200/70 dark:bg-white/[0.04]" />
    </div>
  );
}

/**
 * Coolify's layout around every signed-in page: the sidebar, the top bar, the team switcher, the reminders and the
 * toasts. Mounted once and kept while pages change; the page's content is portalled into the element `mainRef` gets.
 */
function Shell({ slot, active, mainRef, portalRef }: ShellProps) {
  const me = useSyncExternalStore(meStore.subscribe, () => meStore.get().chromeMe);
  const operator = useSyncExternalStore(meStore.subscribe, () => meStore.get().operator);
  const { pathname: path } = useLocation();
  const [pageWidth, setPageWidth] = useState<PageWidth>(() => appearance.pageWidth());
  const [reminderHidden, setReminderHidden] = useState(() => reminderDismissed());
  useDisclosures();
  // The sidebar (desktop) and the mobile drawer each keep their own open submenu, as each navbar has its own Alpine
  // state; both start on the submenu that holds this page, and go back to it when another page opens. An operator's
  // sidebar also has Settings, Admin and Team → Admin View (isInstanceAdmin(), DP-79).
  const current = activeSubmenu(path, operator);
  const [desktopNav, setDesktopNav] = useState<{ submenu: string; navSwap: NavSwap }>({ submenu: current, navSwap: "" });
  const [mobileNav, setMobileNav] = useState<{ submenu: string; navSwap: NavSwap }>({ submenu: current, navSwap: "" });
  useEffect(() => {
    setDesktopNav({ submenu: current, navSwap: "" });
    setMobileNav({ submenu: current, navSwap: "" });
  }, [current]);
  // A page change closes the team switcher and the account menu, as the full page load used to.
  useEffect(() => closeAll(), [path]);
  useEffect(() => {
    const onWidth = (e: Event) => setPageWidth((e as CustomEvent<PageWidth>).detail);
    window.addEventListener("page-width-changed", onWidth);
    return () => window.removeEventListener("page-width-changed", onWidth);
  }, []);
  // @if (!currentTeam()->isAnyNotificationEnabled()): whether one of the org's channels is on (DP-67).
  // Unknown until the answer comes, and then the reminder stays hidden; a failed read shows it.
  const [notificationsOn, setNotificationsOn] = useState<boolean | null>(null);
  const teamId = me?.team?.id ?? null;
  useEffect(() => {
    if (!teamId) return;
    const read = () => void getJson<{ anyEnabled: boolean }>(`/v1/organizations/${teamId}/deploy/notifications`).then((r) => setNotificationsOn(r.data ? r.data.anyEnabled : false));
    read();
    return onEdgeWrite((p) => {
      if (p.includes("/notifications")) read();
    });
  }, [teamId]);
  // DP-268: <x-team.avatar :team="$currentTeam"> — the team's avatar (Team → General, DP-214) where it has one, else
  // its initial; read again after the avatar changed.
  const [teamAvatar, setTeamAvatar] = useState<string | null>(null);
  useEffect(() => {
    setTeamAvatar(null);
    if (!teamId) return;
    const read = (fresh: boolean) => void (fresh ? fetchJson : getJson)<TeamAvatarAnswer>(teamAvatarPath(teamId)).then((r) => setTeamAvatar(teamAvatarOf(r.data)));
    read(false);
    return onEdgeWrite((p) => {
      if (changesTeamAvatar(p, teamId)) read(true);
    });
  }, [teamId]);
  // The switcher's other teams and its "New team" dialog (TeamSwitcher.tsx).
  const teams = useTeams(teamId);
  const [newTeamOpen, setNewTeamOpen] = useState(false);
  if (!me) return null;

  const userName = me.user.displayName?.trim() || me.user.email;
  const teamName = me.team?.name ?? "";
  async function onLogout(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    await postJson("/v1/auth/logout", {});
    clearSession();
    meStore.clear();
    // A full load: nothing of the session stays in memory.
    window.location.assign("/login");
  }
  function dismissReminder() {
    try {
      localStorage.setItem("popupNotification", Date.now().toString());
    } catch {
      /* storage blocked */
    }
    setReminderHidden(true);
  }
  const here = slot.navHref ?? (path.replace(/\/$/, "") || "/");
  // DP-310: a link to a page Freeploy does not have is left out (its <li> is hidden by app.css).
  const nav = (href: string): { className: string; "aria-current"?: "page" } =>
    !sidebarLinkShown(href)
      ? { className: "menu-item menu-item-unported hidden" }
      : href === here || childActive(path, href, operator) || mainMenuActive(path, href) ? { className: "menu-item menu-item-active", "aria-current": "page" } : { className: "menu-item" };
  const width = slot.fullBleed ? "relative h-full" : pageWidth === "centered" ? "w-full mx-auto max-w-[1400px]" : "w-full max-w-none";
  return (
    <LayoutMarkup
      pageTitle={slot.title}
      pageHref={slot.href}
      searchTitle={slot.searchTitle ?? "Search (Press / or Ctrl+K)"}
      nav={nav}
      {...(operator ? { platform: platformSlots(nav) } : {})}
      desktopMenu={sidebarMenu(desktopNav, current, setDesktopNav)}
      mobileMenu={sidebarMenu(mobileNav, current, setMobileNav)}
      mainClass={slot.fullBleed ? MAIN_FULL : pageWidth === "centered" ? MAIN : `${MAIN} app-main-wide`}
      shellClass={slot.fullBleed ? SHELL_CANVAS : SHELL}
      teamName={teamName}
      teamInitial={initial(teamName)}
      teamAvatar={teamAvatar}
      userName={userName}
      userInitial={initial(userName)}
      userEmail={me.user.email}
      avatarUrl={me.avatarUrl}
      onLogout={onLogout}
      teamList={<TeamOptions teams={teams} currentTeamId={teamId} />}
      onNewTeam={() => {
        closeAll();
        setNewTeamOpen(true);
      }}
      // The reminder: no channel is on, and it was not dismissed this month.
      {...(reminderHidden || notificationsOn !== false ? { reminderStyle: { display: "none" as const } } : {})}
      onDismissReminder={dismissReminder}
      portal={
        <>
          <div ref={portalRef} style={{ display: "contents" }} />
          <NewTeamDialog open={newTeamOpen} onOpenChange={setNewTeamOpen} />
        </>
      }
      toasts={<Toasts />}
    >
      {/* The page's content is portalled in here; focus moves here after a navigation. */}
      <div ref={mainRef} data-route-focus="" tabIndex={-1} className={width} style={{ outline: "none" }} />
      {active ? null : <ContentSkeleton />}
    </LayoutMarkup>
  );
}
