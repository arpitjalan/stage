// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; substantially rewritten
// by stage: stale-while-revalidate across theme switches and the whole-file highlight budget are
// stage's. Inline change markers are not maintained in this file — diff against upstream @059dd13
// for exact provenance.
import { disposeHighlighter } from "@pierre/diffs";
import { useLayoutEffect, useState } from "react";
import type { DiffFile } from "../../core/types";
import type { AppTheme } from "../themes";
import { loadHighlightedDiff, type HighlightedDiffCode } from "./pierre";

/**
 * Maximum cached highlight results.
 *
 * Highlighted HAST nodes and their flattened render spans are expensive enough that a whole-review
 * cache can dominate memory while navigating large changesets. Keep a viewport-local working set
 * instead of retaining every file the user has visited in the current review.
 */
// Entry-count backstop only. A whole 5000-row file and a one-line file each
// count as one entry, so a count cap alone let a handful of huge entries
// silently pass 100MB; the row budget below is the real bound and this just
// caps churn from tiny entries.
const MAX_CACHE_ENTRIES = 80;

// Approximate stored-row budget across the whole cache (deletion + addition
// lines summed). ~40k rows keeps small-file entries plentiful while a few
// 5000-row entries (≤10k rows each, both sides) cannot dominate memory.
const MAX_CACHE_ROWS = 40000;

// Per-file theme variants retained. Same-file entries differing only in theme
// (or highlight sides) are structurally identical copies that differ only in
// colors; a theme picker crawling ~65 themes would otherwise leave ~65 full
// copies of one file resident after it closed. Keeping the 3 most recent
// preserves the stale-while-revalidate previous-theme render and a light/dark
// toggle; a 65-theme crawl re-highlighting on its second pass is the accepted
// cost.
const MAX_THEME_VARIANTS_PER_FILE = 3;

const SHARED_HIGHLIGHTED_DIFF_CACHE = new Map<string, HighlightedDiffCode>();
const SHARED_HIGHLIGHT_PROMISES = new Map<string, Promise<HighlightedDiffCode>>();
// Parallel metadata (fileKey + row count) per cache entry, kept in lockstep so
// row-budget eviction and same-file theme dedup avoid re-deriving either from
// the opaque cache key. Only setCacheEntry/deleteCacheEntry mutate the cache.
const SHARED_CACHE_ENTRY_META = new Map<string, { fileKey: string; rows: number }>();

function entryRowCount(entry: HighlightedDiffCode) {
  return entry.deletionLines.length + entry.additionLines.length;
}

function setCacheEntry(cacheKey: string, entry: HighlightedDiffCode, fileKey: string) {
  SHARED_HIGHLIGHTED_DIFF_CACHE.set(cacheKey, entry);
  SHARED_CACHE_ENTRY_META.set(cacheKey, { fileKey, rows: entryRowCount(entry) });
}

function deleteCacheEntry(cacheKey: string) {
  SHARED_HIGHLIGHTED_DIFF_CACHE.delete(cacheKey);
  SHARED_CACHE_ENTRY_META.delete(cacheKey);
}

/** Keep at most MAX_THEME_VARIANTS_PER_FILE entries for one file, evicting the
 *  oldest theme/sides variants. Map iteration is insertion order, so the
 *  just-inserted entry (newest) is always among those kept. */
function evictStaleThemeVariants(fileKey: string) {
  const sameFileKeys: string[] = [];
  for (const [cacheKey, meta] of SHARED_CACHE_ENTRY_META) {
    if (meta.fileKey === fileKey) {
      sameFileKeys.push(cacheKey);
    }
  }
  while (sameFileKeys.length > MAX_THEME_VARIANTS_PER_FILE) {
    const oldest = sameFileKeys.shift();
    if (oldest !== undefined) {
      deleteCacheEntry(oldest);
    }
  }
}

/** Evict oldest-first until the cache is within both the row budget and the
 *  entry-count backstop. Map iteration order is insertion order, so the first
 *  keys are the oldest; the just-inserted entry is evicted last. */
function enforceCacheLimit() {
  let totalRows = 0;
  for (const meta of SHARED_CACHE_ENTRY_META.values()) {
    totalRows += meta.rows;
  }

  while (
    SHARED_HIGHLIGHTED_DIFF_CACHE.size > 1 &&
    (SHARED_HIGHLIGHTED_DIFF_CACHE.size > MAX_CACHE_ENTRIES || totalRows > MAX_CACHE_ROWS)
  ) {
    const oldest = SHARED_HIGHLIGHTED_DIFF_CACHE.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    totalRows -= SHARED_CACHE_ENTRY_META.get(oldest)?.rows ?? 0;
    deleteCacheEntry(oldest);
  }
}

// STAGE: memory reclaim after a settings theme-picker crawl. Every previewed
// theme and scrolled-past language registers PERMANENTLY in @pierre's shared
// Shiki highlighter (grammars + themes + wasm engine) and in this result
// cache; a ~65-theme crawl leaves all of it resident. flushHighlightCache
// drops every cached result plus its meta and the in-flight promise map;
// reclaimHighlighterMemory additionally disposes the shared highlighter. The
// shell calls the latter when a crawl previewed more than a couple of themes
// (see App.tsx).
//
// Clearing SHARED_HIGHLIGHT_PROMISES is load-bearing, not housekeeping: a
// highlight already in flight when the flush runs will later call
// commitHighlightResult, whose first guard is
// `SHARED_HIGHLIGHT_PROMISES.get(cacheKey) !== promise`. With the map cleared
// that lookup is undefined, so the guard rejects the late result and it can
// never repopulate the just-emptied cache with a stale-highlighter entry. (The
// HAST result itself stays valid for any component already holding it — the
// dispose frees the engine, not already-rendered nodes.)
export function flushHighlightCache() {
  SHARED_HIGHLIGHTED_DIFF_CACHE.clear();
  SHARED_CACHE_ENTRY_META.clear();
  SHARED_HIGHLIGHT_PROMISES.clear();
}

/** Flush the highlight cache, then dispose @pierre's shared Shiki highlighter.
 *  Safe to call repeatedly: disposeHighlighter no-ops when nothing is loaded,
 *  and the maps are already empty after the flush.
 *
 *  A MOUNTED diff never flashes to plain text across this call.
 *  useHighlightedDiff keeps its last committed spans in React state
 *  (`highlighted`), which neither the flush nor the dispose touches — they only
 *  clear module-level maps and the engine. resolveHighlightedSnapshot keeps
 *  serving those in-state spans for the unchanged file (the stale-while-
 *  revalidate arm) until a fresh render lands, and the shell prewarms one via
 *  prefetchHighlightedDiff immediately after this resolves. */
export async function reclaimHighlighterMemory() {
  flushHighlightCache();
  await disposeHighlighter();
}

// STAGE: test-only window onto the module-private cache, so eviction (row
// budget, entry backstop, same-file theme dedup) can be unit-tested without
// driving real Shiki highlighting. `insert` runs the exact eviction sequence
// commitHighlightResult runs after its promise guard.
export const __highlightCacheTestHooks = {
  reset: flushHighlightCache,
  insert(cacheKey: string, fileKey: string, rows: number) {
    const entry: HighlightedDiffCode = {
      deletionLines: Array.from({ length: rows }),
      additionLines: [],
    };
    setCacheEntry(cacheKey, entry, fileKey);
    evictStaleThemeVariants(fileKey);
    enforceCacheLimit();
    return entry;
  },
  has(cacheKey: string) {
    return SHARED_HIGHLIGHTED_DIFF_CACHE.has(cacheKey);
  },
  keys() {
    return [...SHARED_HIGHLIGHTED_DIFF_CACHE.keys()];
  },
  size() {
    return SHARED_HIGHLIGHTED_DIFF_CACHE.size;
  },
  budgets: { MAX_CACHE_ROWS, MAX_CACHE_ENTRIES, MAX_THEME_VARIANTS_PER_FILE },
};

/** Summarize rendered diff lines without serializing whole arrays into the cache key. */
function lineSetFingerprint(lines: string[] | undefined) {
  let totalChars = 0;
  let hash = 2166136261;

  for (const line of lines ?? []) {
    totalChars += line.length;

    for (let index = 0; index < line.length; index += 1) {
      hash ^= line.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }

    hash ^= 10;
    hash = Math.imul(hash, 16777619);
  }

  return `${lines?.length ?? 0}:${totalChars}:${(hash >>> 0).toString(36)}`;
}

/** Build a fallback fingerprint from parsed metadata when raw patch text is unavailable. */
function metadataFingerprint(file: DiffFile) {
  const hunkSummary = file.metadata.hunks
    .map(
      (hunk) =>
        `${hunk.hunkSpecs ?? ""}:${hunk.deletionStart}:${hunk.deletionCount}:${hunk.additionStart}:${hunk.additionCount}:${hunk.hunkContent.length}`,
    )
    .join("|");

  return [
    file.metadata.name,
    file.metadata.prevName ?? "",
    file.metadata.type,
    lineSetFingerprint(file.metadata.deletionLines),
    lineSetFingerprint(file.metadata.additionLines),
    hunkSummary,
  ].join(":");
}

/** Content fingerprint from the diff patch. Changes whenever the underlying diff
 *  changes, allowing per-file cache invalidation without a global flush. */
function patchFingerprint(file: DiffFile) {
  const { patch } = file;
  if (patch.length === 0) {
    return metadataFingerprint(file);
  }

  const mid = Math.floor(patch.length / 2);
  return `${patch.length}:${patch.slice(0, 64)}:${patch.slice(mid, mid + 64)}:${patch.slice(-64)}`;
}

// the theme-independent half of the cache key, split out so the hook
// can tell "same file, new theme" (stale colors are usable) from "new file"
// (stale spans would belong to different rows).
function buildFileKey(file: DiffFile) {
  return `${file.id}:${patchFingerprint(file)}`;
}

// STAGE: which sides get highlighted — see loadHighlightedDiff. The mode is
// part of every cache key: a new-only result must NEVER serve a both-sides
// view of the same file (its deletion spans would be missing).
export type HighlightSides = "both" | "new";

/** Cache key that includes a content fingerprint so stale entries are never served
 *  after reload. Unchanged files keep their cache hit across reloads. */
function buildCacheKey(theme: AppTheme, file: DiffFile, sides: HighlightSides = "both") {
  return `${theme.id}:${theme.syntaxTheme ?? theme.appearance}:${sides}:${buildFileKey(file)}`;
}

/** Only commit a highlight result if the promise is still the active one for that key.
 *  Prevents a superseded or late-resolving promise from overwriting a newer entry. */
function commitHighlightResult(
  cacheKey: string,
  fileKey: string,
  promise: Promise<HighlightedDiffCode>,
  result: HighlightedDiffCode,
) {
  if (SHARED_HIGHLIGHT_PROMISES.get(cacheKey) !== promise) {
    return false;
  }

  SHARED_HIGHLIGHT_PROMISES.delete(cacheKey);
  setCacheEntry(cacheKey, result, fileKey);
  evictStaleThemeVariants(fileKey);
  enforceCacheLimit();
  return true;
}

/** Start one shared highlight request unless the cache or an in-flight promise already has it. */
function ensureHighlightedDiffLoaded(
  file: DiffFile,
  theme: AppTheme,
  sides: HighlightSides = "both",
  cacheKey = buildCacheKey(theme, file, sides),
) {
  const cached = SHARED_HIGHLIGHTED_DIFF_CACHE.get(cacheKey);
  if (cached) {
    return Promise.resolve(cached);
  }

  const existing = SHARED_HIGHLIGHT_PROMISES.get(cacheKey);
  if (existing) {
    return existing;
  }

  const fileKey = buildFileKey(file);
  let pending: Promise<HighlightedDiffCode>;
  pending = loadHighlightedDiff(file, theme, sides)
    .then((nextHighlighted) => {
      commitHighlightResult(cacheKey, fileKey, pending, nextHighlighted);
      return nextHighlighted;
    })
    .catch(() => {
      const fallback = {
        deletionLines: [],
        additionLines: [],
      } satisfies HighlightedDiffCode;
      commitHighlightResult(cacheKey, fileKey, pending, fallback);
      return fallback;
    });

  SHARED_HIGHLIGHT_PROMISES.set(cacheKey, pending);
  return pending;
}

// whole-file highlight budget. Highlighting builds HAST trees for
// every line regardless of what mounts (a 20k-line file measured ~800MB RSS
// and hogged the event loop); files past this render plain, like the
// retired tokenizer's caps. Context lines count on both sides — the cap
// only fires a little early, which is the safe direction.
export const HIGHLIGHT_MAX_ROWS = 5000;

export function fileWithinHighlightBudget(
  file: DiffFile | undefined,
  // STAGE: single-sided mode counts only what gets highlighted — a full-
  // context file view mirrors every line onto both sides, so both-sided
  // counting halved the effective file-view cap for no rendered benefit.
  sides: HighlightSides = "both",
): boolean {
  if (!file) {
    return true;
  }
  const lineCount =
    (sides === "new" ? 0 : (file.metadata.deletionLines?.length ?? 0)) +
    (file.metadata.additionLines?.length ?? 0);
  return lineCount <= HIGHLIGHT_MAX_ROWS;
}

/** Queue syntax highlighting for one file without mounting its diff rows first. */
export function prefetchHighlightedDiff({
  file,
  theme,
  sides = "both",
}: {
  file: DiffFile;
  theme: AppTheme;
  sides?: HighlightSides;
}) {
  return ensureHighlightedDiffLoaded(file, theme, sides);
}

/** Read the best already-available highlight result without starting async work during render. */
// exported for tests; gained the stale-while-revalidate arm below.
export function resolveHighlightedSnapshot({
  appearanceCacheKey,
  fileKey,
  highlighted,
  highlightedCacheKey,
  highlightedFileKey,
}: {
  appearanceCacheKey: string | null;
  fileKey: string | null;
  highlighted: HighlightedDiffCode | null;
  highlightedCacheKey: string | null;
  highlightedFileKey: string | null;
}) {
  if (!appearanceCacheKey) {
    return null;
  }

  if (highlightedCacheKey === appearanceCacheKey) {
    return highlighted;
  }

  const cached = SHARED_HIGHLIGHTED_DIFF_CACHE.get(appearanceCacheKey);
  if (cached) {
    return cached;
  }

  // stale-while-revalidate — a theme-only change keeps the PREVIOUS
  // theme's spans until the new render lands. Same file + patch means the
  // row shape is identical; only the colors are stale. Without this, every
  // theme-preview keystroke flashed the whole diff to plain text.
  return highlightedFileKey !== null && highlightedFileKey === fileKey ? highlighted : null;
}

/** Resolve highlighted diff content with shared caching and background prefetch support. */
export function useHighlightedDiff({
  file,
  theme,
  shouldLoadHighlight,
  sides = "both",
}: {
  file: DiffFile | undefined;
  theme: AppTheme;
  shouldLoadHighlight?: boolean;
  sides?: HighlightSides;
}) {
  const [highlighted, setHighlighted] = useState<HighlightedDiffCode | null>(null);
  const [highlightedCacheKey, setHighlightedCacheKey] = useState<string | null>(null);
  // which FILE the current `highlighted` spans belong to, so a
  // theme-only change can keep them on screen while the new render loads.
  const [highlightedFileKey, setHighlightedFileKey] = useState<string | null>(null);
  const appearanceCacheKey = file ? buildCacheKey(theme, file, sides) : null;
  const fileKey = file ? buildFileKey(file) : null;

  // Use a layout effect so a newly available cached result can replace the plain-text fallback
  // before the next diff paint whenever possible. That reduces flash/stutter as files enter view.
  useLayoutEffect(() => {
    if (!file || !appearanceCacheKey) {
      setHighlighted(null);
      setHighlightedCacheKey(null);
      setHighlightedFileKey(null);
      return;
    }

    if (highlightedCacheKey === appearanceCacheKey) {
      return;
    }

    const cached = SHARED_HIGHLIGHTED_DIFF_CACHE.get(appearanceCacheKey);
    if (cached) {
      setHighlighted(cached);
      setHighlightedCacheKey(appearanceCacheKey);
      setHighlightedFileKey(fileKey);
      return;
    }

    if (!shouldLoadHighlight) {
      return;
    }

    let cancelled = false;
    // upstream nulled unconditionally here, flashing the diff to
    // plain text on every theme change. Only a FILE change may drop the
    // spans — stale-theme colors for the SAME file stay visible until the
    // new render commits (the snapshot resolver serves them meanwhile).
    if (highlightedFileKey !== fileKey) {
      setHighlighted(null);
      setHighlightedFileKey(null);
    }

    void ensureHighlightedDiffLoaded(file, theme, sides, appearanceCacheKey).then(
      (nextHighlighted) => {
        if (cancelled) {
          return;
        }

        setHighlighted(nextHighlighted);
        setHighlightedCacheKey(appearanceCacheKey);
        setHighlightedFileKey(fileKey);
      },
    );

    return () => {
      cancelled = true;
    };
  }, [
    appearanceCacheKey,
    fileKey,
    file,
    highlightedCacheKey,
    highlightedFileKey,
    shouldLoadHighlight,
  ]);

  // Prefer cached highlights during render so revisiting a file can paint immediately.
  return resolveHighlightedSnapshot({
    appearanceCacheKey,
    fileKey,
    highlighted,
    highlightedCacheKey,
    highlightedFileKey,
  });
}
