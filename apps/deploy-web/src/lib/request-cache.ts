// DP-255: a small cache of GET answers keyed by URL, so a page opened from a link it was prefetched for (hover, focus)
// or opened again a moment later renders at once, and two parts of a page asking for the same URL share one request.
// Pure: the clock comes in, so it is tested in Node. The policy of when to serve from it is the caller's
// (lib/page-data.ts): a page's first load may use a fresh entry once; polling and reloads after a save go to the edge.

export interface CacheEntry<T> {
  value: T;
  at: number;
  /** The page load (navigation number) that last took this entry, so one page load is served from it once. */
  servedTo: number;
}

export interface GetOptions<T> {
  /** Serve an entry at most this old (ms); 0 never serves one (but still shares a request in flight). */
  maxAge: number;
  /** The page load asking: an entry is served once per page load, so a page polling the URL reaches the edge. */
  page?: number;
  /** Whether an answer may be kept (a success, not an error). */
  keep?: (value: T) => boolean;
}

export interface RequestCache<T> {
  get(key: string, load: () => Promise<T>, opts: GetOptions<T>): Promise<T>;
  /** Fetch into the cache unless a fresh entry (or a request) is there already. */
  prefetch(key: string, load: () => Promise<T>, opts: { maxAge: number; keep?: (value: T) => boolean }): Promise<void>;
  peek(key: string): CacheEntry<T> | undefined;
  /** Drop everything, and let no request already in flight store its answer (it may predate a change). */
  invalidate(): void;
  readonly size: number;
}

export function createRequestCache<T>(opts: { now?: () => number; maxEntries?: number; clone?: (v: T) => T } = {}): RequestCache<T> {
  const now = opts.now ?? (() => Date.now());
  const maxEntries = opts.maxEntries ?? 200;
  const clone = opts.clone ?? ((v: T) => v);
  const entries = new Map<string, CacheEntry<T>>();
  const inflight = new Map<string, Promise<T>>();
  let generation = 0;

  const store = (key: string, value: T, servedTo: number) => {
    entries.delete(key);
    entries.set(key, { value: clone(value), at: now(), servedTo });
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value as string);
  };

  const run = (key: string, load: () => Promise<T>, keep: (v: T) => boolean, servedTo: number): Promise<T> => {
    const pending = inflight.get(key);
    if (pending) return pending;
    const gen = generation;
    const p = load().then(
      (value) => {
        if (gen === generation) {
          inflight.delete(key);
          if (keep(value)) store(key, value, servedTo);
        }
        return value;
      },
      (err: unknown) => {
        if (gen === generation) inflight.delete(key);
        throw err;
      },
    );
    inflight.set(key, p);
    return p;
  };

  const fresh = (e: CacheEntry<T> | undefined, maxAge: number): e is CacheEntry<T> => !!e && maxAge > 0 && now() - e.at <= maxAge;

  return {
    get(key, load, o) {
      const keep = o.keep ?? (() => true);
      const e = entries.get(key);
      if (fresh(e, o.maxAge) && (o.page === undefined || e.servedTo !== o.page)) {
        if (o.page !== undefined) e.servedTo = o.page;
        return Promise.resolve(clone(e.value));
      }
      // A request this page load joins is one it now has its answer from, so it is not served again from the cache.
      return run(key, load, keep, o.page ?? -1);
    },
    async prefetch(key, load, o) {
      if (fresh(entries.get(key), o.maxAge) || inflight.has(key)) return;
      try {
        await run(key, load, o.keep ?? (() => true), -1);
      } catch {
        /* a prefetch that fails is only a miss */
      }
    },
    peek: (key) => entries.get(key),
    invalidate() {
      generation++;
      entries.clear();
      inflight.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
