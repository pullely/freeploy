// Alpine's dropdowns in Coolify's layout (team switcher, account menu): a
// button followed by a `.listbox-panel` opens and closes it; a click anywhere
// else, or Escape, closes every open panel.
//
// The sidebar's account menu and the collapsed team switcher are `position: fixed` panels whose Alpine anchor
// (x-anchor) the generated markup could not keep: it froze the reference's coordinates in the inline style (the
// desktop account menu at top: 856px, below the bottom of most windows, so it opened out of sight). A fixed panel
// is now placed against its button each time it opens: above it when the panel opens upward (origin-bottom-*),
// below it otherwise, flipped and clamped so it stays inside the window.
import { useEffect } from "react";

/** Gap between a button and its panel, and the margin a panel keeps from the window's edges (px). */
const GAP = 4;
const MARGIN = 8;

export interface Rect {
  top: number;
  bottom: number;
  left: number;
}

/**
 * Where a fixed panel of `size` goes for a button at `button`, inside a `viewport`: above the button when `above`
 * (falling back below when there is no room above), else below (falling back above); the left edge follows the
 * button's. Both are clamped so the panel stays MARGIN px inside the window.
 */
export function fixedPanelPosition(button: Rect, size: { width: number; height: number }, viewport: { width: number; height: number }, above: boolean): { top: number; left: number } {
  const upTop = button.top - GAP - size.height;
  const downTop = button.bottom + GAP;
  const fitsUp = upTop >= MARGIN;
  const fitsDown = downTop + size.height <= viewport.height - MARGIN;
  let top = above ? (fitsUp || !fitsDown ? upTop : downTop) : fitsDown || !fitsUp ? downTop : upTop;
  top = Math.max(MARGIN, Math.min(top, viewport.height - MARGIN - size.height));
  const left = Math.max(MARGIN, Math.min(button.left, viewport.width - MARGIN - size.width));
  return { top: Math.round(top), left: Math.round(left) };
}

/** Place an open fixed panel against its button (panels that are not fixed keep their CSS position). */
function anchor(button: Element, panel: HTMLElement): void {
  if (getComputedStyle(panel).position !== "fixed") return;
  const above = /\borigin-bottom/.test(panel.className);
  const { top, left } = fixedPanelPosition(button.getBoundingClientRect(), { width: panel.offsetWidth, height: panel.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, above);
  // !important: some of these panels carry Tailwind's `top-auto!`, which would win over a plain inline value.
  panel.style.setProperty("top", `${top}px`, "important");
  panel.style.setProperty("left", `${left}px`, "important");
  panel.style.setProperty("bottom", "auto", "important");
  panel.style.setProperty("right", "auto", "important");
}

/** Close every open panel (except one); DP-255: the layout stays across pages, so a page change closes them too. */
export function closeAll(except?: Element): void {
  document.querySelectorAll<HTMLElement>(".listbox-panel[data-open]").forEach((p) => {
    if (p === except) return;
    p.style.display = "none";
    p.removeAttribute("data-open");
  });
}

export function useDisclosures(): void {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const button = (e.target as Element | null)?.closest("button");
      const panel = button?.nextElementSibling;
      if (button && panel?.classList.contains("listbox-panel")) {
        const open = panel.hasAttribute("data-open");
        closeAll(panel);
        (panel as HTMLElement).style.display = open ? "none" : "";
        if (open) panel.removeAttribute("data-open");
        else {
          panel.setAttribute("data-open", "");
          anchor(button, panel as HTMLElement);
        }
        return;
      }
      if (!(e.target as Element | null)?.closest(".listbox-panel")) closeAll();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeAll();
    };
    // A fixed panel was placed for the window it opened in; a resize closes it rather than leave it adrift.
    const onResize = () => closeAll();
    document.addEventListener("click", onClick);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, []);
}
