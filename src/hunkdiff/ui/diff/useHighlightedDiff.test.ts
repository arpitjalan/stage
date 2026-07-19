// STAGE: stage-authored test for the stale-while-revalidate snapshot logic
// (theme-preview browsing must not flash diffs to plain text).
import { describe, expect, test } from "bun:test";
import {
  __highlightCacheTestHooks as cache,
  fileWithinHighlightBudget,
  flushHighlightCache,
  HIGHLIGHT_MAX_ROWS,
  prefetchHighlightedDiff,
  reclaimHighlighterMemory,
  resolveHighlightedSnapshot,
} from "./useHighlightedDiff";
import { parseDiffFromFile } from "@pierre/diffs";
import type { DiffFile } from "../../core/types";
import type { HighlightedDiffCode } from "./pierre";
import { resolveTheme } from "../themes";
import { resolveHighlightSides } from "../../opentui/highlightSides";
import { buildStackRows } from "./pierre";

const SPANS: HighlightedDiffCode = { deletionLines: [], additionLines: [] };

describe("resolveHighlightedSnapshot", () => {
  test("serves the committed result when the key matches", () => {
    expect(
      resolveHighlightedSnapshot({
        appearanceCacheKey: "themeA:file1",
        fileKey: "file1",
        highlighted: SPANS,
        highlightedCacheKey: "themeA:file1",
        highlightedFileKey: "file1",
      }),
    ).toBe(SPANS);
  });

  test("theme-only change keeps the stale spans while the new render loads", () => {
    expect(
      resolveHighlightedSnapshot({
        appearanceCacheKey: "themeB:file1", // new theme requested…
        fileKey: "file1", // …for the SAME file
        highlighted: SPANS,
        highlightedCacheKey: "themeA:file1",
        highlightedFileKey: "file1",
      }),
    ).toBe(SPANS);
  });

  test("a file change never serves another file's spans", () => {
    expect(
      resolveHighlightedSnapshot({
        appearanceCacheKey: "themeA:file2",
        fileKey: "file2",
        highlighted: SPANS,
        highlightedCacheKey: "themeA:file1",
        highlightedFileKey: "file1",
      }),
    ).toBeNull();
  });

  test("no file yields nothing", () => {
    expect(
      resolveHighlightedSnapshot({
        appearanceCacheKey: null,
        fileKey: null,
        highlighted: SPANS,
        highlightedCacheKey: "themeA:file1",
        highlightedFileKey: "file1",
      }),
    ).toBeNull();
  });
});

// STAGE: memory-bound cache eviction — row budget, same-file theme dedup, and
// the stale-while-revalidate arm surviving eviction.
describe("highlight cache eviction", () => {
  test("row budget evicts oldest-first when total stored rows exceed it", () => {
    cache.reset();
    // Three distinct files (distinct fileKeys, so theme dedup is inert), each
    // ~0.4× the budget: the third insert pushes total over, evicting the first.
    const per = Math.ceil(cache.budgets.MAX_CACHE_ROWS * 0.4);
    cache.insert("themeA::both:f1:p", "f1:p", per);
    cache.insert("themeA::both:f2:p", "f2:p", per);
    expect(cache.size()).toBe(2); // 2× 0.4 = 0.8 budget, still within
    cache.insert("themeA::both:f3:p", "f3:p", per); // 1.2× → over

    expect(cache.has("themeA::both:f1:p")).toBe(false); // oldest evicted
    expect(cache.has("themeA::both:f2:p")).toBe(true);
    expect(cache.has("themeA::both:f3:p")).toBe(true);
    expect(cache.size()).toBe(2);
  });

  test("same-file theme variants are capped at the 3 most recent", () => {
    cache.reset();
    // One file, four themes inserted oldest→newest under the SAME fileKey.
    cache.insert("t1::both:fileA:p", "fileA:p", 10);
    cache.insert("t2::both:fileA:p", "fileA:p", 10);
    cache.insert("t3::both:fileA:p", "fileA:p", 10);
    cache.insert("t4::both:fileA:p", "fileA:p", 10);

    expect(cache.has("t1::both:fileA:p")).toBe(false); // oldest theme evicted
    expect(cache.has("t2::both:fileA:p")).toBe(true);
    expect(cache.has("t3::both:fileA:p")).toBe(true);
    expect(cache.has("t4::both:fileA:p")).toBe(true);
    expect(cache.size()).toBe(cache.budgets.MAX_THEME_VARIANTS_PER_FILE);
  });

  test("stale-while-revalidate serves previous-theme spans after the entry was evicted", () => {
    cache.reset();
    // Previous theme's render committed for fileA, then pushed out by budget
    // pressure from an unrelated large file.
    cache.insert("themeA::both:fileA:p", "fileA:p", 10);
    cache.insert("themeB::both:fileB:p", "fileB:p", cache.budgets.MAX_CACHE_ROWS + 10);
    expect(cache.has("themeA::both:fileA:p")).toBe(false); // evicted

    // The hook still holds the previous theme's spans in React state; a
    // theme-only switch (appearanceCacheKey now themeC, same fileKey) must
    // return them rather than flashing to plain text — even though neither the
    // requested nor the previous entry remains in the cache.
    expect(
      resolveHighlightedSnapshot({
        appearanceCacheKey: "themeC::both:fileA:p",
        fileKey: "fileA:p",
        highlighted: SPANS,
        highlightedCacheKey: "themeA::both:fileA:p",
        highlightedFileKey: "fileA:p",
      }),
    ).toBe(SPANS);
    cache.reset();
  });
});

// STAGE: single-sided highlighting (the file-view budget fix).
function modifiedFile(): DiffFile {
  const metadata = parseDiffFromFile(
    { name: "s.ts", contents: "const a = 1;\nconst gone = 2;\nconst b = 3;\n", cacheKey: "b" },
    { name: "s.ts", contents: "const a = 1;\nconst b = 3;\nconst kept = 4;\n", cacheKey: "a" },
    { context: 3 },
    true,
  );
  return {
    id: "sided",
    path: "s.ts",
    patch: "",
    language: "typescript",
    stats: { additions: 1, deletions: 1 },
    metadata,
  };
}

describe("single-sided highlighting", () => {
  test("budget counts only the highlighted side in new mode", () => {
    const file = modifiedFile();
    // Synthesize a file whose BOTH-sides count exceeds the budget while one
    // side fits — the full-context file-view shape that motivated the mode.
    const big = {
      ...file,
      metadata: {
        ...file.metadata,
        deletionLines: Array.from({ length: HIGHLIGHT_MAX_ROWS - 100 }, () => "x"),
        additionLines: Array.from({ length: HIGHLIGHT_MAX_ROWS - 100 }, () => "x"),
      },
    } as DiffFile;
    expect(fileWithinHighlightBudget(big, "both")).toBe(false);
    expect(fileWithinHighlightBudget(big, "new")).toBe(true);
  });

  test("new mode skips the old side; the cache never crosses modes", async () => {
    const theme = resolveTheme("github-dark-default", null);
    const file = modifiedFile();
    const single = await prefetchHighlightedDiff({ file, theme, sides: "new" });
    // The old side was never rendered: only context ALIASES may appear
    // (shared refs written by aliasHighlightedContextLines); the genuinely
    // deleted line's slot stays empty.
    const deletionIndex = 1; // "const gone = 2;" is old-side line 2 (0-based 1)
    expect(single.deletionLines[deletionIndex]).toBeUndefined();
    expect(single.additionLines.filter(Boolean).length).toBeGreaterThan(0);

    // A both-sides request for the SAME file+theme must not be served the
    // single-sided result (the mode is part of the cache key).
    const both = await prefetchHighlightedDiff({ file, theme, sides: "both" });
    expect(both.deletionLines[deletionIndex]).toBeDefined();
  });
});

describe("resolveHighlightSides (the decision rule)", () => {
  test("hints is always new-sided; clean file views too; modified inplace keeps both", () => {
    expect(resolveHighlightSides("hints", 5)).toBe("new");
    expect(resolveHighlightSides("hints", 0)).toBe("new");
    expect(resolveHighlightSides("inplace", 0)).toBe("new");
    expect(resolveHighlightSides("inplace", 5)).toBe("both");
    // diff-mode views (no fileViewStyle) always pay for both sides.
    expect(resolveHighlightSides(undefined, 0)).toBe("both");
    expect(resolveHighlightSides(undefined, 5)).toBe("both");
    // absent stats treat as clean — production file views always set stats
    // (buildDiffFile counts them), so this is the defensive arm only.
    expect(resolveHighlightSides("inplace", undefined)).toBe("new");
  });
});

describe("budget boundary", () => {
  test("exactly HIGHLIGHT_MAX_ROWS is within budget; one over is not", () => {
    const file = modifiedFile();
    const at = {
      ...file,
      metadata: {
        ...file.metadata,
        deletionLines: [],
        additionLines: Array.from({ length: HIGHLIGHT_MAX_ROWS }, () => "x"),
      },
    } as DiffFile;
    expect(fileWithinHighlightBudget(at, "new")).toBe(true);
    const over = {
      ...at,
      metadata: { ...at.metadata, additionLines: [...at.metadata.additionLines, "x"] },
    } as DiffFile;
    expect(fileWithinHighlightBudget(over, "new")).toBe(false);
  });
});

describe("hints word-diff emphasis loss (DECIDED, not drift)", () => {
  // Review-caught: in "new" mode word-diff decorations are skipped (the
  // deletion side is null per line), so hints' modified lines lose their
  // intra-line emphasis. ACCEPTED: hints' gutter carries the signal and
  // VS Code's dirty buffer doesn't word-diff either. This test pins the
  // decision so a future change is deliberate.
  test("new mode produces no word-diff span emphasis; both mode does", async () => {
    const theme = resolveTheme("github-dark-default", null);
    // An IN-PLACE edit (same line, one token changes) so the differ pairs
    // deletion+addition and word-diff decorations exist to lose.
    const metadata = parseDiffFromFile(
      { name: "w.ts", contents: "const value = 1;\nconst same = true;\n", cacheKey: "b" },
      { name: "w.ts", contents: "const value = 2;\nconst same = true;\n", cacheKey: "a" },
      { context: 3 },
      true,
    );
    const file: DiffFile = {
      id: "worddiff",
      path: "w.ts",
      patch: "",
      language: "typescript",
      stats: { additions: 1, deletions: 1 },
      metadata,
    };
    const emphasized = (highlighted: HighlightedDiffCode) =>
      buildStackRows(file, highlighted, theme).some(
        (row) =>
          row.type === "stack-line" &&
          row.cell.kind === "addition" &&
          row.cell.spans.some((span) => span.bg !== undefined),
      );
    const both = await prefetchHighlightedDiff({ file, theme, sides: "both" });
    const single = await prefetchHighlightedDiff({ file, theme, sides: "new" });
    expect(emphasized(both)).toBe(true);
    expect(emphasized(single)).toBe(false);
  });
});

// STAGE: the theme-crawl memory reclaim — real Shiki, real dispose, no mocks.
describe("highlighter memory reclaim", () => {
  test("flushHighlightCache clears cache + meta, and reclaim disposes safely twice", async () => {
    const theme = resolveTheme("github-dark-default", null);
    const file = modifiedFile();

    // A real highlight lands in the shared cache.
    await prefetchHighlightedDiff({ file, theme });
    expect(cache.size()).toBeGreaterThan(0);

    flushHighlightCache();
    expect(cache.size()).toBe(0);
    expect(cache.keys()).toEqual([]);

    // Repopulate, then reclaim (flush + dispose the shared highlighter).
    await prefetchHighlightedDiff({ file, theme });
    expect(cache.size()).toBeGreaterThan(0);
    await reclaimHighlighterMemory();
    expect(cache.size()).toBe(0);

    // Calling it again with nothing loaded is a no-op, not a throw.
    await reclaimHighlighterMemory();
    expect(cache.size()).toBe(0);

    // A fresh highlight round-trips after the dispose — the shared highlighter
    // is transparently re-created on demand and colors real spans again.
    const again = await prefetchHighlightedDiff({ file, theme });
    expect(again.additionLines.filter(Boolean).length).toBeGreaterThan(0);
  });

  test("an in-flight highlight settling after a flush never repopulates the cache", async () => {
    const theme = resolveTheme("github-dark-default", null);
    const file = modifiedFile();
    cache.reset();

    // Start a highlight, then flush WHILE it is in flight (loadHighlightedDiff
    // resolves on a macrotask, so the promise is genuinely pending here). The
    // flush drops its promise-map entry, so commitHighlightResult's identity
    // guard rejects the late result — the emptied cache stays empty.
    const pending = prefetchHighlightedDiff({ file, theme });
    flushHighlightCache();
    await pending;
    expect(cache.size()).toBe(0);
  });
});
