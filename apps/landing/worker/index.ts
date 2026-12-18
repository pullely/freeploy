// freeploy.io landing page. Static files come from Workers Static Assets;
// the Worker sends www.freeploy.io to the apex so there is one address, and
// tells search engines not to index any other host (the dev and stage
// copies on workers.dev), so only freeploy.io shows up in search.
export interface Env {
  ASSETS: Fetcher;
}

export const CANONICAL_HOST = "freeploy.io";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname.startsWith("www.")) {
      url.hostname = url.hostname.slice(4);
      return Response.redirect(url.toString(), 301);
    }
    const response = await env.ASSETS.fetch(request);
    if (url.hostname === CANONICAL_HOST) return response;
    const copy = new Response(response.body, response);
    copy.headers.set("X-Robots-Tag", "noindex");
    return copy;
  },
} satisfies ExportedHandler<Env>;
