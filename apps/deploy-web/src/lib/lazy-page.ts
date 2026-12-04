// DP-255: a page module loaded on first use (React.lazy), whose chunk can also be fetched ahead, when a link to it is
// hovered or focused, so the click finds it ready.
import { lazy, type ComponentType, type LazyExoticComponent } from "react";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- React.lazy's own constraint
type AnyComponent = ComponentType<any>;

export type LazyPage<T extends AnyComponent> = LazyExoticComponent<T> & { preload: () => Promise<unknown> };

export function lazyPage<T extends AnyComponent>(load: () => Promise<{ default: T }>): LazyPage<T> {
  let pending: Promise<{ default: T }> | null = null;
  const once = () =>
    (pending ??= load().catch((e: unknown) => {
      pending = null; // a chunk that failed to load is asked for again next time
      throw e;
    }));
  return Object.assign(lazy<T>(once), { preload: once });
}

/** Fetch the chunk of the page an element renders, when it is a lazy page. */
export function preloadElement(el: unknown): Promise<unknown> | null {
  const type = (el as { type?: { preload?: () => Promise<unknown> } } | null)?.type;
  return typeof type?.preload === "function" ? type.preload() : null;
}
