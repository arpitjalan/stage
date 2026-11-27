// STAGE: stage-authored test for the vendored formatHunkHeader (double-context fix).
import { describe, expect, test } from "bun:test";
import type { Hunk } from "@pierre/diffs";
import { formatHunkHeader } from "./hunkHeader";

const base = {
  deletionStart: 12,
  deletionCount: 3,
  deletionLines: 1,
  additionStart: 12,
  additionCount: 4,
  additionLines: 2,
} as Hunk;

describe("formatHunkHeader", () => {
  test("does not duplicate a context already present in hunkSpecs", () => {
    const hunk = {
      ...base,
      hunkSpecs: "@@ -12,3 +12,4 @@ const h = 8;",
      hunkContext: "const h = 8;",
    } as Hunk;
    expect(formatHunkHeader(hunk)).toBe("@@ -12,3 +12,4 @@ const h = 8;");
  });

  test("appends the context when the specs line lacks it", () => {
    const hunk = {
      ...base,
      hunkSpecs: "@@ -12,3 +12,4 @@",
      hunkContext: "const h = 8;",
    } as Hunk;
    expect(formatHunkHeader(hunk)).toBe("@@ -12,3 +12,4 @@ const h = 8;");
  });

  test("a normalization mismatch between specs tail and context cannot duplicate", () => {
    const hunk = {
      ...base,
      hunkSpecs: "@@ -12,3 +12,4 @@ const  h  =  8;", // raw tail, odd spacing
      hunkContext: "const h = 8;", // parsed/normalized form
    } as Hunk;
    expect(formatHunkHeader(hunk)).toBe("@@ -12,3 +12,4 @@ const  h  =  8;");
  });

  test("synthesizes specs when absent", () => {
    const hunk = { ...base, hunkContext: "fn main()" } as Hunk;
    expect(formatHunkHeader(hunk)).toBe("@@ -12,3 +12,4 @@ fn main()");
  });
});
