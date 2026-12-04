// DP-276: the second tier of membership facts — the data centre's Cache API, shared by every isolate there.
//
// DP-260 kept membership-worker's facts per isolate (30 s, reads only), so a cold isolate asked membership-worker on
// its first read even when the next isolate over had just asked. Since DP-275 deploy-core-worker runs next to the
// database, in a few data centres, so a copy in the data centre's cache serves nearly every isolate.
//
// Bounds, unchanged from DP-Q: an entry carries the expiry stamped when membership-worker answered (30 s), and a copy
// taken from it keeps that stamp, so the two tiers together never serve facts longer than 30 s after membership last
// vouched for them. Reads only: a write asks membership-worker, and its answer replaces the entry (cache.put). A
// failure drops it. The key is a SHA-256 of the subject and the org; the value is the facts and the stamp, nothing
// else. Best-effort: a cache error is a miss; without the Cache API (jest) nothing is shared.
import type { MembershipFact } from "@saas/contracts/policy";

export interface StampedFacts {
  memberships: MembershipFact[];
  exp: number;
}

export interface FactsColoCache {
  get(key: string, now: number): Promise<StampedFacts | null>;
  put(key: string, entry: StampedFacts): Promise<void>;
  delete(key: string): Promise<void>;
}

type CacheLike = {
  match(key: string): Promise<Response | undefined>;
  put(key: string, res: Response): Promise<void>;
  delete(key: string): Promise<boolean>;
};

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const keyUrl = async (key: string): Promise<string> => `https://membership-facts.internal/v1/${await sha256Hex(key)}`;

/** The Cache-API tier over `cache` (the data centre's `caches.default`). */
export function cacheApiFacts(cache: CacheLike): FactsColoCache {
  return {
    async get(key, now) {
      try {
        const res = await cache.match(await keyUrl(key));
        if (!res) return null;
        const entry = (await res.json()) as Partial<StampedFacts>;
        if (!Array.isArray(entry.memberships) || typeof entry.exp !== "number" || entry.exp <= now) return null;
        return { memberships: entry.memberships, exp: entry.exp };
      } catch {
        return null;
      }
    },
    async put(key, entry) {
      try {
        const seconds = Math.max(1, Math.ceil((entry.exp - Date.now()) / 1000));
        await cache.put(
          await keyUrl(key),
          new Response(JSON.stringify(entry), { headers: { "content-type": "application/json", "cache-control": `max-age=${seconds}` } }),
        );
      } catch {
        /* best-effort */
      }
    },
    async delete(key) {
      try {
        await cache.delete(await keyUrl(key));
      } catch {
        /* best-effort */
      }
    },
  };
}

const none: FactsColoCache = { get: async () => null, put: async () => undefined, delete: async () => undefined };

function defaultTier(): FactsColoCache {
  const c = typeof caches !== "undefined" ? (caches as unknown as { default?: CacheLike }).default : undefined;
  return c ? cacheApiFacts(c) : none;
}

let tier: FactsColoCache | null = null;

/** The data centre's tier (none under jest). */
export function factsColoCache(): FactsColoCache {
  return (tier ??= defaultTier());
}

/** For tests: use `cache` as the data centre's tier (null: none). */
export function useFactsColoCache(cache: FactsColoCache | null): void {
  tier = cache ?? none;
}
