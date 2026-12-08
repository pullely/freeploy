// DP-255: the console's one copy of the signed-in user (lib/me-store.ts), kept for the tab in sessionStorage and
// refetched after a write that can change it: a team switch holds the page back until the new team is known.
import { edgeBase, fetchJson, hintSignedIn, sessionToken } from "./api";
import { changesUser, createMeStore, switchesTeam } from "./me-store";
import { invalidatePageData, onEdgeWrite } from "./page-data";

export const meStore = createMeStore({
  getJson: fetchJson,
  edgeBase,
  token: sessionToken,
  storage: {
    get: (k) => sessionStorage.getItem(k),
    set: (k, v) => sessionStorage.setItem(k, v),
    remove: (k) => sessionStorage.removeItem(k),
  },
});

onEdgeWrite((path, method, body) => {
  if (switchesTeam(path, method, body)) {
    invalidatePageData();
    void meStore.revalidate(true);
  } else if (changesUser(path)) void meStore.revalidate();
});

// A new team (whatever the cause) starts from an empty cache.
let lastTeam = meStore.get().me?.team?.id;
// MO3: a session from before freeploy.io's hint (or one signed in on another tab) leaves it once confirmed.
let hinted = false;
meStore.subscribe(() => {
  const team = meStore.get().me?.team?.id;
  if (!hinted && meStore.get().validated && meStore.get().me) {
    hinted = true;
    hintSignedIn(true);
  }
  if (team && team !== lastTeam) invalidatePageData();
  if (team) lastTeam = team;
});
