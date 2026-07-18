// STAGE: stage-authored test for the stale-while-revalidate snapshot logic
// (theme-preview browsing must not flash diffs to plain text).
import { describe, expect, test } from "bun:test";
import {
  fileWithinHighlightBudget,
  HIGHLIGHT_MAX_ROWS,
  prefetchHighlightedDiff,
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
