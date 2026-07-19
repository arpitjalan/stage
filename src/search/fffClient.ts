/**
 * The search layer's one boundary to fff (@ff-labs/fff-bun — the Rust search
 * engine behind the file palette and, later, live grep). fff is a SEARCH
 * ENGINE here and nothing else: its watcher stays off (stage's watcher owns
 * .git-domain signal and calls reindex on its debounce) and its libgit2 git
 * status is never read — git truth stays with the porcelain parsers. This
 * module may import nothing of stage's except src/lib.
 *
 * Availability is a value, not an error: a missing dylib, an unsupported
 * platform, or STAGE_NO_FFF=1 makes clients null and callers degrade
 * (substring palette, no grep pane). Boot must never depend on fff loading.
 */
import { FileFinder } from "@ff-labs/fff-bun";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

/**
 * Hard cap BEFORE the FFI boundary, spike-mandated: a needle over 5459
 * UTF-8 BYTES panics in the matcher (neo_frizbee u16 score overflow) and a
 * Rust panic cannot unwind across FFI — it aborts the WHOLE process,
 * uncatchably (probed 2026-07-17; review-probed as bytes via CJK input).
 * Over-cap queries are refused, never truncated silently, never passed
 * through. The cap counts UTF-16 code units (.length) while the native
 * limit is bytes: one code unit encodes to at most 3 UTF-8 bytes, so the
 * load-time check below pins cap×3 ≤ limit — raising the cap past 1819
 * must fail the build, not reopen the abort.
 */
export const MAX_SEARCH_QUERY_LENGTH = 1024;
const NATIVE_NEEDLE_BYTE_LIMIT = 5459;
if (MAX_SEARCH_QUERY_LENGTH * 3 > NATIVE_NEEDLE_BYTE_LIMIT) {
  throw new Error("MAX_SEARCH_QUERY_LENGTH×3 exceeds the native needle byte limit");
}

export interface FileHit {
  /** Repo-relative path, "/"-separated (fff emits repo-relative already). */
  path: string;
}

/**
 * Weak-hit cutoff: fuzzy matching happily scatters a needle across a whole
 * path ("package" matches patch/chunks…), and fff returns those with LOW
 * scores. Probed on this repo: the true hit scored 112, the noise plateau
 * ≤51 — under half. Keep hits scoring at least half the top hit; a garbage
 * query (all weak) still shows its best-available matches, fzf-style.
 */
const RELATIVE_SCORE_FLOOR = 0.5;

export type SearchOutcome = { ok: true; hits: FileHit[] } | { ok: false; error: string };

export interface GrepHit {
  /** Repo-relative path. */
  path: string;
  /** 1-based line number. */
  line: number;
  /** The matched line's text, trimmed (engine may truncate very long lines). */
  content: string;
  /** [start, end) JS-character ranges of the match WITHIN `content` —
   *  converted from the engine's byte offsets and shifted for the trim, so
   *  renderers can highlight without re-searching. */
  ranges: [number, number][];
}

/** fff's matchRanges are BYTE offsets into the UTF-8 line; JS strings index
 *  UTF-16 units. Walk the code points once, mapping byte→char, then shift
 *  for the leading trim. Out-of-map offsets clamp to the content edge. */
// One encoder for every call — TextEncoder is stateless, so a module-level
// instance avoids allocating one per code point on hot grep-highlight paths.
const utf8Encoder = new TextEncoder();

function byteRangesToCharRanges(
  raw: string,
  byteRanges: readonly [number, number][],
): { content: string; ranges: [number, number][] } {
  const byteToChar = new Map<number, number>();
  let byteIndex = 0;
  let charIndex = 0;
  for (const codePoint of raw) {
    byteToChar.set(byteIndex, charIndex);
    byteIndex += utf8Encoder.encode(codePoint).length;
    charIndex += codePoint.length;
  }
  byteToChar.set(byteIndex, charIndex); // end sentinel
  const lead = raw.length - raw.trimStart().length;
  const content = raw.trim();
  const ranges: [number, number][] = [];
  for (const [startByte, endByte] of byteRanges) {
    const start = (byteToChar.get(startByte) ?? 0) - lead;
    const end = (byteToChar.get(endByte) ?? raw.length) - lead;
    const clampedStart = Math.max(0, Math.min(start, content.length));
    const clampedEnd = Math.max(clampedStart, Math.min(end, content.length));
    if (clampedEnd > clampedStart) {
      ranges.push([clampedStart, clampedEnd]);
    }
  }
  return { content, ranges };
}

export type GrepOutcome = { ok: true; hits: GrepHit[] } | { ok: false; error: string };

// Zero-match FUZZY grep at 100k files measured 1.09s — the budget keeps the
// per-keystroke call bounded regardless of repo size (plain mode is fast,
// but the budget is cheap insurance either way).
const GREP_TIME_BUDGET_MS = 150;

export interface SearchClient {
  readonly root: string;
  /** Resolves when the initial scan finished (or the timeout passed) —
   *  searches BEFORE that legitimately return partial results. */
  readonly scanned: Promise<boolean>;
  searchFiles(query: string, maxResults: number): SearchOutcome;
  /** Content grep, plain mode + smart case, time-budgeted. The SAME query
   *  cap applies — grep needles reach the same native matcher (the panic
   *  documented on MAX_SEARCH_QUERY_LENGTH). */
  searchGrep(query: string, maxResults: number): GrepOutcome;
  /** Re-walk the tree; cheap (~50–100ms even at 100k files). Called from the
   *  app's debounced refresh, mirroring what fff's own (disabled) watcher
   *  would have done. The returned promise resolves ONCE THE RESCAN HAS
   *  FINISHED (true) — or false on any hiccup — so a search that answered from
   *  the transiently-empty mid-rescan index can re-derive against fresh
   *  contents. Never rejects: refresh must never surface a search hiccup. */
  reindex(): Promise<boolean>;
  destroy(): void;
}

const SCAN_TIMEOUT_MS = 30_000;

// reindex() restarts the background scan but returns synchronously, and the
// native progress flags do not flip the instant the call returns. A bare
// waitForIndexReady can therefore observe the PRE-restart ready state and
// resolve before the rescan runs. We first wait (bounded) for the scan to
// actually start; if it never appears within this window the tree was small
// enough to finish before we could observe it — the index is already fresh, so
// treating that as "done" is correct. We then wait for the index to be READY
// (scan done AND the content/bigram WARMUP complete), not just scanned: content
// grep answers from the warmup index, so scan-only completion would still miss
// freshly added lines. Off the render path either way.
const REINDEX_START_TIMEOUT_MS = 300;
const REINDEX_START_POLL_MS = 10;

/** null = fff unusable in this process; remembered so a missing dylib is one
 *  failed dlopen, not one per keystroke. */
const clients = new Map<string, SearchClient | null>();

function frecencyDbPath(root: string): string {
  const cacheHome = process.env["XDG_CACHE_HOME"] || path.join(os.homedir(), ".cache");
  // Hashed root: frecency must not leak across repos, and roots are paths
  // (unsafe as filenames).
  const key = crypto.createHash("sha256").update(root).digest("hex").slice(0, 16);
  return path.join(cacheHome, "stage", "fff", key);
}

function createClient(root: string): SearchClient | null {
  let finder: FileFinder;
  try {
    const created = FileFinder.create({
      basePath: root,
      // The one-watcher rule: stage's watcher drives reindex.
      disableWatch: true,
      frecencyDbPath: frecencyDbPath(root),
    });
    if (!created.ok) {
      return null;
    }
    finder = created.value;
  } catch {
    // A missing/unloadable dylib THROWS through create (loadLibrary is not
    // Result-wrapped) — that is the degrade path, not a crash.
    return null;
  }
  const scanned = finder
    .waitForScan(SCAN_TIMEOUT_MS)
    .then((result) => result.ok && result.value)
    .catch(() => false);
  return {
    root,
    scanned,
    searchFiles(query, maxResults) {
      if (query.length > MAX_SEARCH_QUERY_LENGTH) {
        return { ok: false, error: "query too long" };
      }
      if (query.trim() === "") {
        return { ok: true, hits: [] };
      }
      try {
        const result = finder.fileSearch(query, { pageSize: maxResults });
        if (!result.ok) {
          return { ok: false, error: result.error };
        }
        const items = result.value.items;
        const scores = result.value.scores;
        const top = scores?.[0]?.total ?? 0;
        const hits: FileHit[] = [];
        for (let index = 0; index < items.length; index += 1) {
          const total = scores?.[index]?.total;
          // No score data = keep (never hide results on missing metadata).
          if (total !== undefined && top > 0 && total < top * RELATIVE_SCORE_FLOOR) {
            continue;
          }
          hits.push({ path: items[index]!.relativePath });
        }
        return { ok: true, hits };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    searchGrep(query, maxResults) {
      if (query.length > MAX_SEARCH_QUERY_LENGTH) {
        return { ok: false, error: "query too long" };
      }
      if (query.trim() === "") {
        return { ok: true, hits: [] };
      }
      try {
        const result = finder.grep(query, {
          mode: "plain",
          smartCase: true,
          pageSize: maxResults,
          // A single file must not monopolize the page: grep is a jump-off
          // point, not a full occurrence census.
          maxMatchesPerFile: 5,
          timeBudgetMs: GREP_TIME_BUDGET_MS,
        });
        if (!result.ok) {
          return { ok: false, error: result.error };
        }
        return {
          ok: true,
          hits: result.value.items.map((match) => {
            const { content, ranges } = byteRangesToCharRanges(
              match.lineContent,
              match.matchRanges,
            );
            return { path: match.relativePath, line: match.lineNumber, content, ranges };
          }),
        };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    async reindex() {
      try {
        const restarted = finder.reindex(root);
        if (!restarted.ok) {
          return false;
        }
        const startDeadline = Date.now() + REINDEX_START_TIMEOUT_MS;
        while (!finder.isScanning() && Date.now() < startDeadline) {
          await new Promise((resolve) => setTimeout(resolve, REINDEX_START_POLL_MS));
        }
        const ready = await finder.waitForIndexReady(SCAN_TIMEOUT_MS);
        return ready.ok && ready.value;
      } catch {
        // Refresh must never surface a search-engine hiccup.
        return false;
      }
    },
    destroy() {
      try {
        finder.destroy();
      } catch {
        // Already-destroyed is fine; teardown must not throw.
      }
    },
  };
}

/** The lazy accessor: creates (and scans) on FIRST use — users who never
 *  open a search feature pay zero memory. null = degrade. */
export function getSearchClient(root: string): SearchClient | null {
  // Read per call, not at module load: tests toggle it, and a user can
  // export it to rule fff out when debugging.
  if (process.env["STAGE_NO_FFF"] === "1") {
    return null;
  }
  let client = clients.get(root);
  if (client === undefined) {
    client = createClient(root);
    clients.set(root, client);
  }
  return client;
}

/** No-create peek, for the refresh path: reindex only what already exists.
 *  Honors STAGE_NO_FFF like the accessor does — flipping the escape hatch
 *  mid-session must silence an already-created client, not just new ones. */
export function activeSearchClient(root: string): SearchClient | null {
  if (process.env["STAGE_NO_FFF"] === "1") {
    return null;
  }
  return clients.get(root) ?? null;
}

/** Tear down one root's client (repo switch) or, with no argument, all of
 *  them (process teardown, tests). */
export function destroySearchClients(root?: string): void {
  for (const [clientRoot, client] of clients) {
    if (root === undefined || clientRoot === root) {
      client?.destroy();
      clients.delete(clientRoot);
    }
  }
}
