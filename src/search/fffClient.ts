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

export type SearchOutcome = { ok: true; hits: FileHit[] } | { ok: false; error: string };

export interface GrepHit {
  /** Repo-relative path. */
  path: string;
  /** 1-based line number. */
  line: number;
  /** The matched line's text (engine may truncate very long lines). */
  content: string;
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
   *  would have done. */
  reindex(): void;
  destroy(): void;
}

const SCAN_TIMEOUT_MS = 30_000;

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
        return { ok: true, hits: result.value.items.map((item) => ({ path: item.relativePath })) };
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
          hits: result.value.items.map((match) => ({
            path: match.relativePath,
            line: match.lineNumber,
            content: match.lineContent,
          })),
        };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    reindex() {
      try {
        finder.reindex(root);
      } catch {
        // Refresh must never surface a search-engine hiccup.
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
