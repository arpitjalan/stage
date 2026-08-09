/**
 * stagetui.com — the marketing site, the docs, the flow recordings, and
 * (later) the release manifest the installer and the TUI both read.
 *
 * Static assets are matched BEFORE this handler runs, so a request only
 * reaches here when no built file answers it. The ASSETS fallback at the end
 * still matters: it is what serves Astro's 404 page instead of a bare Worker
 * error.
 */
export interface Env {
  ASSETS: Fetcher;
  MEDIA: R2Bucket;
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  // The manifest is read by installers and by every TUI launch that is due a
  // check, so it must be cacheable — but never so long that a fresh release
  // stays invisible. Short, with the edge absorbing the burst after a release.
  "cache-control": "public, max-age=60",
} as const;

/**
 * A recording, from R2. Re-recording REPLACES the object under the same key
 * (the docs hard-code these paths), so this cannot be immutable — a day is
 * long enough that the edge serves almost every hit, and short enough that a
 * re-record is live without a purge.
 */
async function serveMedia(pathname: string, env: Env): Promise<Response | null> {
  const key = pathname.slice(1);
  const object = await env.MEDIA.get(key);
  if (object === null) {
    return null;
  }
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "public, max-age=86400");
  return new Response(object.body, { headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({ ok: true }, { headers: JSON_HEADERS });
    }

    if (url.pathname.startsWith("/flows/")) {
      // A miss falls through to ASSETS, which answers with the 404 page — the
      // same thing a mistyped path gets, rather than an empty 200.
      const media = await serveMedia(url.pathname, env);
      if (media !== null) {
        return media;
      }
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
