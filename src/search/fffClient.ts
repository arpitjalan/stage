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
import { createGrepWorker, type GrepWorkerHandle } from "./grepWorkerClient";

// Hard cap BEFORE the FFI boundary, spike-mandated (a needle over 5459 UTF-8
// bytes panics the matcher and aborts the whole process — see queryCap.ts,
// which both FFI doorways import). Re-exported: this module is the search
// layer's public face and existing callers import the cap from here.
import { MAX_SEARCH_QUERY_LENGTH } from "./queryCap";
export { MAX_SEARCH_QUERY_LENGTH };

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
   *  documented on MAX_SEARCH_QUERY_LENGTH). SYNCHRONOUS bun:ffi: kept for
   *  tests and as the in-process fallback, but NOT reachable from render/effects
   *  — the UI must go through searchGrepAsync so the render thread never blocks. */
  searchGrep(query: string, maxResults: number): GrepOutcome;
  /** The off-thread grep the UI uses: same result shape as searchGrep, but the
   *  blocking FFI runs in a Worker (grepWorker.ts). The panic cap is enforced
   *  HERE, on the main thread, BEFORE anything is posted to the worker (a Rust
   *  panic aborts the whole process, worker thread included). A missing/dead
   *  worker degrades to { ok: false }, never rejects, never hangs. The worker is
   *  created LAZILY on first call — users who never grep pay no second index. */
  searchGrepAsync(query: string, maxResults: number): Promise<GrepOutcome>;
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

// The bounded wait for a restarted scan to actually START (see reindexFinder
// for why the poll exists) before waiting for the index to be READY.
const REINDEX_START_TIMEOUT_MS = 300;
const REINDEX_START_POLL_MS = 10;

/** null = fff unusable in this process; remembered so a missing dylib is one
 *  failed dlopen, not one per keystroke. */
const clients = new Map<string, SearchClient | null>();

/** Why fff is (un)available — reported by the settings about tab. Availability
 *  stays a VALUE, never a boot dependency (CLAUDE.md). */
export type FffAvailability = "active" | "disabled (STAGE_NO_FFF)" | "unavailable";

/** The about tab's fff row. A read-only diagnostic must NOT leave a resident
 *  client: getSearchClient caches, and a cached client makes the refresh path's
 *  reindex fire a native rescan on every worktree change for the rest of the
 *  session (and holds the index in memory) — all for a user who never searched.
 *  So: reuse an already-built client's status if a search feature made one,
 *  else probe with a throwaway finder and tear it down at once. */
export function fffAvailability(root: string): FffAvailability {
  if (process.env["STAGE_NO_FFF"] === "1") {
    return "disabled (STAGE_NO_FFF)";
  }
  const existing = clients.get(root);
  if (existing !== undefined) {
    return existing ? "active" : "unavailable";
  }
  const probe = createClient(root);
  probe?.destroy();
  return probe ? "active" : "unavailable";
}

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
  // The grep worker is lazy and separate from the palette's finder: undefined =
  // never attempted, null = attempted and unavailable (Worker ctor threw). We
  // never recreate a null/dead worker — grep just degrades, honestly.
  let grepWorker: GrepWorkerHandle | null | undefined;
  const ensureGrepWorker = (): GrepWorkerHandle | null => {
    if (grepWorker === undefined) {
      grepWorker = createGrepWorker(root);
    }
    return grepWorker;
  };
  // reindex() restarts the background scan but returns synchronously, and the
  // native progress flags do not flip the instant the call returns. A bare
  // waitForIndexReady can therefore observe the PRE-restart ready state and
  // resolve before the rescan runs. We first wait (bounded) for the scan to
  // actually start; if it never appears within this window the tree was small
  // enough to finish before we could observe it — the index is already fresh, so
  // treating that as "done" is correct. We then wait for the index to be READY
  // (scan done AND the content/bigram WARMUP complete), not just scanned: content
  // grep answers from the warmup index, so scan-only completion would still miss
  // freshly added lines. Never rejects: refresh must never surface a hiccup.
  const reindexFinder = async (): Promise<boolean> => {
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
      return false;
    }
  };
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
    async searchGrepAsync(query, maxResults) {
      // THE PANIC CAP, main-thread and BEFORE the worker hop: an over-cap needle
      // aborts the whole process (worker thread included) — refuse it here, never
      // post it. Blank short-circuits here too (no worker wake for nothing).
      if (query.length > MAX_SEARCH_QUERY_LENGTH) {
        return { ok: false, error: "query too long" };
      }
      if (query.trim() === "") {
        return { ok: true, hits: [] };
      }
      const worker = ensureGrepWorker();
      if (!worker) {
        // Degrade to the sync in-process grep rather than no grep at all: a
        // worker that cannot spawn (embed/path breakage, exotic platforms) is
        // rare, and grep-with-stalls beats a dead panel. The cap above already
        // guarded this path too.
        return this.searchGrep(query, maxResults);
      }
      const outcome = await worker.grep(query, maxResults);
      // A worker that died AFTER creation (embed/path breakage surfaces as an
      // async ModuleNotFound death, not a create failure) reports the dead
      // outcome — same degrade as never-spawned: sync grep beats a dead panel.
      // Probed for real: the smoke suite's mixed-path build shipped exactly
      // this death.
      if (!outcome.ok && outcome.error === "grep worker unavailable") {
        return this.searchGrep(query, maxResults);
      }
      if (!outcome.ok) {
        return { ok: false, error: outcome.error };
      }
      // Byte→char range mapping stays on the main thread (byteRangesToCharRanges
      // lives here, off the worker's src/lib-only boundary); the worker ships raw
      // byte offsets and untrimmed lines.
      return {
        ok: true,
        hits: outcome.matches.map((match) => {
          const { content, ranges } = byteRangesToCharRanges(match.lineContent, match.matchRanges);
          return { path: match.relativePath, line: match.lineNumber, content, ranges };
        }),
      };
    },
    async reindex() {
      // Fan-out: the palette's finder AND (if it exists) the grep worker's finder
      // both re-walk. The promise resolves only once BOTH have landed, so a search
      // right after sees fresh contents from either engine. A never-grepped session
      // has no worker to reindex — that leg resolves true immediately.
      const [main, worker] = await Promise.all([reindexFinder(), grepWorker?.reindex() ?? true]);
      return main && worker;
    },
    destroy() {
      try {
        finder.destroy();
      } catch {
        // Already-destroyed is fine; teardown must not throw.
      }
      grepWorker?.terminate();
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
