// DP-255: the signed-in layout stays mounted across pages (Coolify's wire:navigate keeps the layout and swaps the
// page). Each page still renders <Layout title=…>; Layout registers its title and options here and portals the page
// into the shell's <main>, so moving between pages changes only the content. A page that renders outside a Layout
// (a guest page such as /login, a full-page error) takes the screen, and the shell goes.
import { createContext, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { flushSync } from "react-dom";

export interface ShellSlot {
  title: string;
  href: string;
  documentTitle?: string | undefined;
  searchTitle?: string | undefined;
  navHref?: string | undefined;
  fullBleed?: boolean | undefined;
}

export interface ShellProps {
  slot: ShellSlot;
  /** False while the next page has not rendered its Layout yet (the shell stays, the content waits). */
  active: boolean;
  mainRef: (el: HTMLElement | null) => void;
  portalRef: (el: HTMLElement | null) => void;
}

export interface ShellHostApi {
  register(id: number, slot: ShellSlot, shell: ComponentType<ShellProps>): void;
  unregister(id: number): void;
  mainEl: HTMLElement | null;
  portalEl: HTMLElement | null;
}

export const ShellHostContext = createContext<ShellHostApi | null>(null);

interface Registration {
  id: number | null;
  slot: ShellSlot;
  Shell: ComponentType<ShellProps>;
}

export function ShellHost({ children }: { children: ReactNode }) {
  const [reg, setReg] = useState<Registration | null>(null);
  const [mainEl, setMainEl] = useState<HTMLElement | null>(null);
  const [portalEl, setPortalEl] = useState<HTMLElement | null>(null);
  const outside = useRef<HTMLDivElement>(null);
  const actions = useMemo(
    () => ({
      register: (id: number, slot: ShellSlot, Shell: ComponentType<ShellProps>) => setReg({ id, slot, Shell }),
      unregister: (id: number) => setReg((r) => (r && r.id === id ? { ...r, id: null } : r)),
    }),
    [],
  );
  useLayoutEffect(() => {
    const el = outside.current;
    if (!el) return;
    const check = () => {
      if (!el.hasChildNodes()) return;
      // Before the browser paints: the guest page never shows under the old shell.
      flushSync(() => setReg((r) => (r && r.id === null ? null : r)));
    };
    const observer = new MutationObserver(check);
    observer.observe(el, { childList: true });
    return () => observer.disconnect();
  }, []);
  // A Layout that unregisters while a page outside it is already on screen.
  useLayoutEffect(() => {
    if (reg && reg.id === null && outside.current?.hasChildNodes()) setReg(null);
  }, [reg]);
  const api = useMemo(() => ({ ...actions, mainEl, portalEl }), [actions, mainEl, portalEl]);
  const Shell = reg?.Shell;
  return (
    <ShellHostContext.Provider value={api}>
      {reg && Shell ? <Shell slot={reg.slot} active={reg.id !== null} mainRef={setMainEl} portalRef={setPortalEl} /> : null}
      <div ref={outside} style={{ display: "contents" }}>
        {children}
      </div>
    </ShellHostContext.Provider>
  );
}
