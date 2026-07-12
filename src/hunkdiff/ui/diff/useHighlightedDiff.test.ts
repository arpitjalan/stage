// CHUNK: chunk-authored test for the stale-while-revalidate snapshot logic
// (theme-preview browsing must not flash diffs to plain text).
import { describe, expect, test } from "bun:test";
import { resolveHighlightedSnapshot } from "./useHighlightedDiff";
import type { HighlightedDiffCode } from "./pierre";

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
