// Installer verification (H5, ported from orun-cloud's setup.ts / user-token.ts).
//
// `installation_id` in the setup redirect is a plain number in a URL, and a
// signed state is easy to come by (start a connect in your own org). Without
// proof that the person who arrived can reach the installation, anyone could
// finish their connect with SOMEONE ELSE's installation and mint tokens for
// that account's repositories — with one platform GitHub App installed on
// many accounts, that is a cross-tenant hole. The proof: the person's GitHub
// user token (from the App's OAuth consent, exchanged once, used for one
// lookup and never stored or logged) must list the installation in
// GET /user/installations.

import type { Env } from "./env.js";
import type { FetchLike } from "./github-app.js";

const API_BASE = "https://api.github.com";
const OAUTH_BASE = "https://github.com/login/oauth";
const USER_AGENT = "freeploy-integrations-worker";
const USER_INSTALLATION_PAGE_LIMIT = 10;

export interface GithubOauthConfig {
  clientId: string;
  clientSecret: string;
  /** Null → GitHub uses the App's first registered callback URL. */
  redirectUri: string | null;
}

/** The App's OAuth client, or null when the environment has none (fail closed). */
export function githubOauthConfig(env: Env): GithubOauthConfig | null {
  if (!env.GITHUB_APP_CLIENT_ID || !env.GITHUB_APP_CLIENT_SECRET) return null;
  const base = env.PUBLIC_API_BASE_URL?.replace(/\/+$/, "");
  return {
    clientId: env.GITHUB_APP_CLIENT_ID,
    clientSecret: env.GITHUB_APP_CLIENT_SECRET,
    redirectUri: base ? `${base}/ingress/github/setup` : null,
  };
}

/** The App's OAuth consent URL. */
export function buildUserAuthorizeUrl(config: GithubOauthConfig, state: string): string {
  const url = new URL(`${OAUTH_BASE}/authorize`);
  url.searchParams.set("client_id", config.clientId);
  if (config.redirectUri) url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

/** POST /login/oauth/access_token — a consent code for the person's user token (codes are single use). */
export async function exchangeUserCode(
  config: GithubOauthConfig,
  code: string,
  fetchImpl: FetchLike = fetch,
): Promise<string | null> {
  const body: Record<string, string> = {
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code,
  };
  if (config.redirectUri) body.redirect_uri = config.redirectUri;
  let res: Response;
  try {
    res = await fetchImpl(`${OAUTH_BASE}/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": USER_AGENT },
      body: JSON.stringify(body),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let data: Record<string, unknown>;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
  return typeof data.access_token === "string" && data.access_token !== "" ? data.access_token : null;
}

/** GET /user/installations — does the person's token reach this installation? */
export async function userCanAccessInstallation(
  userToken: string,
  installationId: number,
  fetchImpl: FetchLike = fetch,
): Promise<boolean> {
  for (let page = 1; page <= USER_INSTALLATION_PAGE_LIMIT; page++) {
    let res: Response;
    try {
      res = await fetchImpl(`${API_BASE}/user/installations?per_page=100&page=${page}`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${userToken}`,
          accept: "application/vnd.github+json",
          "user-agent": USER_AGENT,
        },
      });
    } catch {
      return false;
    }
    if (!res.ok) return false;
    let data: { installations?: unknown };
    try {
      data = (await res.json()) as { installations?: unknown };
    } catch {
      return false;
    }
    if (!Array.isArray(data.installations)) return false;
    const list = data.installations as Array<{ id?: unknown }>;
    if (list.some((i) => i.id === installationId)) return true;
    if (list.length < 100) return false;
  }
  return false;
}
