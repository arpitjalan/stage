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
 * Entry points with no page behind them: Starlight builds leaf pages only, so
 * /docs and every section root 404s while every page under them resolves.
 *
 * Each goes to the first entry of its sidebar group. That pairing is not
 * enforced anywhere — reorder the sidebar and a target here is merely the wrong
 * page, never a broken one, which is why this stays a hand-written map.
 *
 * FOUND, not moved-permanently. A real /docs landing page is a plausible thing
 * to build later, and a 301 browsers had already cached would hide it.
 */
const DOCS_ENTRY_POINTS: Record<string, string> = {
  "/docs": "/docs/start/what-is-stage/",
  "/docs/start": "/docs/start/what-is-stage/",
  "/docs/review": "/docs/review/reading-a-diff/",
  "/docs/git": "/docs/git/staging/",
  "/docs/configure": "/docs/configure/settings/",
};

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

  // Partial ONLY when the client asked. R2 reports a range covering the whole
  // object even for an unranged GET, and answering 206 to a request that sent
  // no Range header is both wrong and worse handled by clients than 200.
  const wantsRange = request.headers.has("range");
  const range = object.range;
  if (wantsRange && range !== undefined) {
    // Read through optional fields rather than `in`: R2Range carries the keys
    // it does not use with an undefined value, so `"suffix" in range` is true
    // on an offset/length range and `size - undefined` printed NaN-NaN.
    const parts = range as { offset?: number; length?: number; suffix?: number };
    const start =
      parts.suffix !== undefined ? object.size - parts.suffix : (parts.offset ?? 0);
    const length =
      parts.suffix ?? parts.length ?? object.size - start;
    // A header built from arithmetic gets checked before it ships — a bad one
    // breaks seeking in a way that looks like a broken file.
    if (Number.isFinite(start) && Number.isFinite(length) && length > 0) {
      headers.set("content-range", `bytes ${start}-${start + length - 1}/${object.size}`);
      headers.set("content-length", String(length));
      return new Response(object.body, { status: 206, headers });
    }
  }

  return new Response(object.body, { headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Only reachable because an asset match short-circuits this Worker: a
    // request that names a real page never arrives here at all.
    const entry = DOCS_ENTRY_POINTS[url.pathname.replace(/\/$/, "")];
    if (entry !== undefined) {
      url.pathname = entry;
      return Response.redirect(url.toString(), 302);
    }

    // The release manifest: which version exists and where its binaries are.
    // Written to R2 by release.yml, so it appears with the release rather than
    // with the next manual site deploy. install.sh and the TUI's update check
    // both read it, which is what stops them disagreeing about "latest".
    if (url.pathname === "/latest.json") {
      const object = await env.MEDIA.get("latest.json");
      if (object !== null) {
        return new Response(object.body, {
          headers: {
            "content-type": "application/json; charset=utf-8",
            // Short: a release must become visible without a purge, and the
            // edge still absorbs the burst that follows one.
            "cache-control": "public, max-age=300",
            etag: object.httpEtag,
          },
        });
      }
      // Before the first release publishes one. 404 rather than an empty
      // object, so a client can tell "no manifest" from "no releases".
      // Logged: every installer and update check reads this, so a miss is
      // either a release that half-published or a deleted object — both worth
      // seeing without being told by a user.
      console.error("manifest missing from R2", { path: url.pathname });
      return Response.json({ error: "no manifest published" }, { status: 404, headers: JSON_HEADERS });
    }

    // Release notes, every version, for the app to slice by range: someone
    // upgrading 0.1.0 -> 0.1.3 wants all three. Published from CHANGELOG.md by
    // release.yml, so these are the same words as the GitHub release body.
    if (url.pathname === "/releases.json") {
      const object = await env.MEDIA.get("releases.json");
      if (object !== null) {
        return new Response(object.body, {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "public, max-age=300",
            etag: object.httpEtag,
          },
        });
      }
      console.error("releases.json missing from R2", { path: url.pathname });
      return Response.json({ error: "no notes published" }, { status: 404, headers: JSON_HEADERS });
    }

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
      // A docs page references a recording that is not in the bucket — the
      // shape of "re-recorded but never uploaded". Silent otherwise: the page
      // renders with a dead <video> and nothing says why.
      console.warn("flow not in R2", { path: url.pathname });
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
