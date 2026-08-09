/**
 * stagetui.com — the marketing site, the docs, and (later) the release
 * manifest the installer and the TUI both read.
 *
 * Static assets are matched BEFORE this handler runs, so a request only
 * reaches here when no built file answers it. The ASSETS fallback below still
 * matters: it is what serves Astro's 404 page instead of a bare Worker error.
 */
export interface Env {
  ASSETS: Fetcher;
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  // The manifest is read by installers and by every TUI launch that is due a
  // check, so it must be cacheable — but never so long that a fresh release
  // stays invisible. Short, with the edge absorbing the burst after a release.
  "cache-control": "public, max-age=60",
} as const;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({ ok: true }, { headers: JSON_HEADERS });
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
