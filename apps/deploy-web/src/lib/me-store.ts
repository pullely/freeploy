// DP-255: the signed-in user, their current team and whether they are a platform operator, fetched once for the whole
// console (not once per page) and kept for the tab, so the layout paints at once on a reload and is revalidated in
// the background. Pure: the requests and the storage come in, so it is tested in Node.
// DP-301: whether the user is a platform operator is asked once per session (sign-in token), not on every load: the
// answer (a member's is a 404, read as "no") is kept with the tab's copy and reused by every later load and revalidation.

export interface Me {
  user: { id: string; email: string; displayName: string | null; lastOrgSlug?: string | null };
  /** The current org; `id` is its public id (org_…), the path segment of /v1/organizations/{id}/…. */
  team: { id: string; name: string; slug: string } | null;
  /** The profile picture, when the user has one. */
  avatarUrl: string | null;
}

export interface MeState {
  /** The user for the page: null until known, and while the team may have changed (after a team switch). */
  me: Me | null;
  /** The user for the layout's chrome: the last one known, so the sidebar stays while `me` is refetched. */
  chromeMe: Me | null;
  /** isInstanceAdmin(): the platform operator's sidebar entries (DP-79). */
  operator: boolean;
  status: "idle" | "loading" | "ready" | "signed-out" | "failed";
  /** Coolify Cloud (DecideWhatToDoWithUser): an unverified account only reaches /verify. */
  verificationBlocked: boolean;
  /** DP-214: RequireTeamTwoFactor — the team requires 2FA and the user has not confirmed it. */
  twoFactorBlocked: boolean;
  /** Whether the edge confirmed this state since the console loaded (a restored one is not, until revalidated). */
  validated: boolean;
}

type Get = <T>(path: string) => Promise<{ status: number; data: T | null }>;

export interface MeDeps {
  getJson: Get;
  edgeBase: () => string;
  token: () => string | null;
  storage?: { get(key: string): string | null; set(key: string, value: string): void; remove(key: string): void } | undefined;
}

export interface MeStore {
  get(): MeState;
  subscribe(fn: () => void): () => void;
  /** Restore the tab's copy if there is one, and fetch (or revalidate) once. */
  ensure(): void;
  /** Fetch again; `hard` (the team may have changed) holds the page back until the answer comes. */
  revalidate(hard?: boolean): Promise<void>;
  set(me: Me): void;
  clear(): void;
}

export const STORAGE_KEY = "freeploy.me";

/** Writes to the edge after which the user's team may be another one: the page waits for the new one. */
export function switchesTeam(path: string, method: string, body: string | null): boolean {
  const p = path.split("?")[0] ?? "";
  if (/^\/v1\/auth\/profile\/?$/.test(p)) return body !== null && body.includes('"lastOrgSlug"');
  if (/^\/v1\/team-invitations\//.test(p)) return method !== "GET";
  return /^\/v1\/organizations(\/[^/]+)?\/?$/.test(p) && method !== "GET";
}

/** Writes that change what the layout shows of the user (name, avatar, 2FA, a membership); sign-in and out load anew. */
export function changesUser(path: string): boolean {
  const p = path.split("?")[0] ?? "";
  if (/^\/v1\/auth\/(login|logout|register)/.test(p)) return false;
  return /^\/v1\/auth\//.test(p) || /^\/v1\/organizations\/[^/]+\/(team|members)/.test(p);
}

const EMPTY: MeState = { me: null, chromeMe: null, operator: false, status: "idle", verificationBlocked: false, twoFactorBlocked: false, validated: false };

interface Session {
  user: Me["user"];
  emailVerified?: boolean;
  verificationRequired?: boolean;
  avatarPath?: string | null;
  twoFactorConfirmed?: boolean;
}
interface Org {
  id: string;
  name: string;
  slug: string;
  isTwoFactorRequired?: boolean;
}

/** The state an answer from the edge gives: the org the user last worked in, else their first. */
export function stateFrom(session: Session, orgs: Org[], operator: boolean, edgeBase: string): MeState {
  if (session.verificationRequired && session.emailVerified === false) return { ...EMPTY, status: "ready", verificationBlocked: true, validated: true };
  const found = orgs.find((o) => o.slug === session.user.lastOrgSlug) ?? orgs[0] ?? null;
  const team = found ? { id: found.id, name: found.name, slug: found.slug } : null;
  const me: Me = { user: session.user, team, avatarUrl: session.avatarPath ? edgeBase + session.avatarPath : null };
  return {
    me,
    chromeMe: me,
    operator,
    status: "ready",
    verificationBlocked: false,
    twoFactorBlocked: !!found?.isTwoFactorRequired && session.twoFactorConfirmed === false,
    validated: true,
  };
}

export function createMeStore(deps: MeDeps): MeStore {
  let state: MeState = EMPTY;
  let loading: Promise<void> | null = null;
  /** The session token `state.operator` was answered for; GET /v1/platform/operator is asked again only for another. */
  let operatorToken: string | null = null;
  const listeners = new Set<() => void>();
  const set = (next: MeState) => {
    state = next;
    listeners.forEach((fn) => fn());
  };
  const persist = () => {
    const token = deps.token();
    if (!deps.storage || !token) return;
    try {
      if (state.status === "ready") deps.storage.set(STORAGE_KEY, JSON.stringify({ token, state: { ...state, validated: false }, ...(operatorToken === token ? { operatorKnown: true } : {}) }));
      else deps.storage.remove(STORAGE_KEY);
    } catch {
      /* storage blocked */
    }
  };
  const restore = () => {
    const token = deps.token();
    if (!deps.storage || !token) return;
    try {
      const saved = JSON.parse(deps.storage.get(STORAGE_KEY) ?? "null") as { token?: string; state?: MeState; operatorKnown?: boolean } | null;
      if (saved?.token === token && saved.state?.status === "ready") {
        set({ ...saved.state, validated: false });
        if (saved.operatorKnown === true) operatorToken = token;
      }
    } catch {
      /* a broken copy is no copy */
    }
  };

  const load = (): Promise<void> => {
    if (loading) return loading;
    if (state.status === "idle") set({ ...state, status: "loading" });
    loading = (async () => {
      try {
        const session = await deps.getJson<Session>("/v1/auth/session");
        if (!session.data) {
          // A signed-out session goes to /login; any other failure leaves what is shown.
          set(session.status === 401 ? { ...EMPTY, status: "signed-out" } : { ...state, status: state.me || state.chromeMe ? state.status : "failed" });
          if (session.status === 401) {
            operatorToken = null;
            persist();
          }
          return;
        }
        const token = deps.token();
        const known = token !== null && operatorToken === token;
        const [orgs, operator] = await Promise.all([
          deps.getJson<{ organizations: Org[] }>("/v1/organizations"),
          known ? Promise.resolve(null) : deps.getJson<{ operator: boolean }>("/v1/platform/operator"),
        ]);
        // A 404 (not an operator) is an answer; a failure (no answer, a 5xx) is asked again on the next load.
        const answered = operator !== null && (operator.data !== null || operator.status === 403 || operator.status === 404);
        const isOperator = answered ? operator.data?.operator === true : state.operator;
        if (answered) operatorToken = token;
        set(stateFrom(session.data, orgs.data?.organizations ?? [], isOperator, deps.edgeBase()));
        persist();
      } finally {
        loading = null;
      }
    })();
    return loading;
  };

  return {
    get: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    ensure() {
      if (state.status === "idle") restore();
      if (!state.validated && !loading && state.status !== "signed-out") void load();
    },
    revalidate(hard = false) {
      if (state.status === "ready") set({ ...state, ...(hard ? { me: null } : {}), validated: false });
      // A request already in flight may predate the change: ask again after it.
      return loading ? loading.then(load) : load();
    },
    set(me) {
      set({ ...state, me, chromeMe: me });
      persist();
    },
    clear() {
      operatorToken = null;
      set(EMPTY);
      try {
        deps.storage?.remove(STORAGE_KEY);
      } catch {
        /* storage blocked */
      }
    },
  };
}
