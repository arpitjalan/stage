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
 *
 * RANGE requests are the point of the plumbing below. A <video> seek asks for
 * a byte range, and Safari asks for one before it will play at all; answering
 * 200 with the whole file makes every scrub re-download it and can stop
 * playback starting. R2 parses the header itself when handed the request's,
 * and reports back what it actually served.
 */
async function serveMedia(pathname: string, request: Request, env: Env): Promise<Response | null> {
  const key = pathname.slice(1);
  const object = await env.MEDIA.get(key, {
    range: request.headers,
    // If-None-Match from a warm browser cache: R2 answers with metadata and no
    // body, which is a 304 below rather than a second megabyte over the wire.
    onlyIf: request.headers,
  });
  if (object === null) {
    return null;
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "public, max-age=86400");
  // Advertised unconditionally: a client that cannot see this will not ask for
  // a range, and then cannot seek.
  headers.set("accept-ranges", "bytes");

  if (!("body" in object)) {
    return new Response(null, { status: 304, headers });
  }

  const range = object.range;
  if (range !== undefined) {
    // R2Range is a union — offset+length, offset alone, or a suffix — so the
    // ends are derived rather than read off two fields that may not be there.
    const offset = "offset" in range && range.offset !== undefined ? range.offset : 0;
    const length =
      "length" in range && range.length !== undefined
        ? range.length
        : "suffix" in range
          ? range.suffix
          : object.size - offset;
    const start = "suffix" in range ? object.size - range.suffix : offset;
    headers.set("content-range", `bytes ${start}-${start + length - 1}/${object.size}`);
    headers.set("content-length", String(length));
    return new Response(object.body, { status: 206, headers });
  }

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
      const media = await serveMedia(url.pathname, request, env);
      if (media !== null) {
        return media;
      }
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
