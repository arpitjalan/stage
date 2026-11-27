// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import type { ReactNode } from "react";
// STAGE: split-paint assertions read real colors off the frame buffer, so they
// need the RGBA→hex helper and the pane split the renderer itself lays out.
import { rgbToHex } from "@opentui/core";
import { resolveSplitPaneWidths } from "../ui/diff/codeColumns";
import {
  HUNK_DIFF_THEME_NAMES,
  HunkDiffBody,
  HunkDiffFileHeader,
  HunkDiffView,
  HunkFileNav,
  HunkReviewStream,
  createHunkDiffFile,
  createHunkDiffFilesFromPatch,
  parseDiffFromFile,
} from "./index";
import type { HunkDiffBodyProps } from "./types";

async function captureFrame(node: ReactNode, width = 120, height = 24) {
  const setup = await testRender(node, { width, height });

  try {
    await act(async () => {
      await setup.renderOnce();
    });

    return setup.captureCharFrame();
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
}

function createExampleDiff() {
  const metadata = parseDiffFromFile(
    {
      cacheKey: "before",
      contents: "export const value = 1;\n",
      name: "example.ts",
    },
    {
      cacheKey: "after",
      contents: "export const value = 2;\nexport const added = true;\n",
      name: "example.ts",
    },
    { context: 3 },
    true,
  );

  return createHunkDiffFile({
    id: "example",
    language: "typescript",
    metadata,
    path: "example.ts",
  });
}

describe("OpenTUI public components", () => {
  test("renders a diff through the public OpenTUI entrypoint", async () => {
    const frame = await captureFrame(
      <HunkDiffView
        diff={createExampleDiff()}
        layout="split"
        theme="github-dark-default"
        width={88}
        scrollable={false}
      />,
      92,
      12,
    );

    expect(frame).toContain("@@ -1,1 +1,2 @@");
    expect(frame).toContain("1 - export const value = 1;");
    expect(frame).toContain("1 + export const value = 2;");
    expect(frame).toContain("2 + export const added = true;");
  });

  test("renders the lower-level single-file body primitive", async () => {
    const frame = await captureFrame(
      <HunkDiffBody
        file={createExampleDiff()}
        layout="stack"
        theme="github-dark-default"
        width={88}
        highlight={false}
      />,
      92,
      12,
    );

    expect(frame).toContain("@@ -1,1 +1,2 @@");
    expect(frame).toContain("1   -  export const value = 1;");
    expect(frame).toContain("  1 +  export const value = 2;");
  });

  test("renders reusable file header and multi-file review stream primitives", async () => {
    const diff = createExampleDiff();
    const frame = await captureFrame(
      <box style={{ width: "100%", flexDirection: "column" }}>
        <HunkDiffFileHeader file={diff} width={88} theme="github-light-default" />
        <HunkReviewStream files={[diff]} layout="split" width={88} theme="github-light-default" />
      </box>,
      92,
      14,
    );

    expect(frame).toContain("example.ts");
    expect(frame).toContain("+2 -1");
    expect(frame).toContain("@@ -1,1 +1,2 @@");
  });

  test("renders the dedicated file navigation primitive", async () => {
    const frame = await captureFrame(
      <HunkFileNav
        files={[createExampleDiff()]}
        selectedFileId="example"
        width={32}
        theme="github-dark-default"
      />,
      36,
      8,
    );

    expect(frame).toContain("example.ts");
    expect(frame).toContain("+2 -1");
  });

  test("creates public file models from patch text", () => {
    const files = createHunkDiffFilesFromPatch(`diff --git a/example.ts b/example.ts
--- a/example.ts
+++ b/example.ts
@@ -1 +1,2 @@
-export const value = 1;
+export const value = 2;
+export const added = true;
`);

    expect(files).toHaveLength(1);
    expect(files[0]?.path).toBe("example.ts");
    expect(files[0]?.stats).toEqual({ additions: 2, deletions: 1 });
    expect(files[0]?.patch).toContain("diff --git a/example.ts b/example.ts");
  });

  test("normalizes noprefix patch text for public file models", () => {
    const files = createHunkDiffFilesFromPatch(`diff --git example.ts example.ts
--- example.ts
+++ example.ts
@@ -1 +1 @@
-before
+after
`);

    expect(files).toHaveLength(1);
    expect(files[0]?.path).toBe("example.ts");
    expect(files[0]?.patch).toContain("diff --git a/example.ts b/example.ts");
  });

  test("retains a readable file after a malformed patch chunk", async () => {
    const files = createHunkDiffFilesFromPatch(
      [
        "diff --git a/broken.ts b/broken.ts",
        "--- a/broken.ts",
        "+++ b/broken.ts",
        "@@ -1,3 +1,3 @@",
        "-old",
        "+new",
        "diff --git a/readable.ts b/readable.ts",
        "--- a/readable.ts",
        "+++ b/readable.ts",
        "@@ -1,2 +1,2 @@",
        "-before",
        "+after",
        " ",
        "",
      ].join("\n"),
    );

    expect(files.map((file) => file.path)).toEqual(["broken.ts", "readable.ts"]);
    expect(files[0]?.isUnparseable).toBe(true);
    expect(files[1]?.stats).toEqual({ additions: 1, deletions: 1 });
    const frame = await captureFrame(
      <HunkReviewStream files={files} layout="stack" width={88} highlight={false} />,
      92,
      18,
    );
    expect(frame).toContain("Could not parse this file's diff.");
    expect(frame).toContain("after");
  });

  test("exports the bundled theme names", () => {
    expect(HUNK_DIFF_THEME_NAMES).toContain("github-dark-default");
    expect(HUNK_DIFF_THEME_NAMES).toContain("github-light-default");
    expect(HUNK_DIFF_THEME_NAMES).toContain("dracula");
    expect(HUNK_DIFF_THEME_NAMES).toContain("catppuccin-mocha");
  });
});

// STAGE: split-layout paint. Every claim here is about WHICH COLUMN a color
// landed in, and a char frame cannot see color — so these read the captured
// spans instead and expand them to one styled entry per terminal cell.
const SPLIT_PAINT_WIDTH = 100;
const CURSOR_FG = "#ff0000";
const RANGE_BG = "#00ff00";
const MATCH_BG = "#0000ff";
const CURRENT_BG = "#ff00ff";

interface FrameCell {
  char: string;
  fg: string;
  bg: string;
}

/**
 * The planned rows this fixture builds under `split` — the index space
 * `lineCursor` addresses:
 *
 * ```
 *   0  hunk header
 *   1  context  alpha    | alpha
 *   2  deletion old-one  | new-one    addition
 *   3  deletion old-two  | (empty)
 *   4  context  bravo    | bravo
 *   5  (empty)           | new-extra  addition
 *   6  context  charlie  | charlie
 * ```
 *
 * Both fillers matter: 3 is an empty RIGHT cell and 5 an empty LEFT one, so a
 * range in either column has a hole to paint through. A note anchored on
 * new-side line 4 inserts a card row at 6 and pushes charlie to 7.
 */
function createSplitPaintDiff() {
  const metadata = parseDiffFromFile(
    {
      cacheKey: "before",
      contents: "alpha\nold-one\nold-two\nbravo\ncharlie\n",
      name: "example.ts",
    },
    {
      cacheKey: "after",
      contents: "alpha\nnew-one\nbravo\nnew-extra\ncharlie\n",
      name: "example.ts",
    },
    { context: 3 },
    true,
  );

  return createHunkDiffFile({
    id: "example",
    language: "typescript",
    metadata,
    path: "example.ts",
  });
}

/** Render the fixture at SPLIT_PAINT_WIDTH and return styled cells per frame row. */
async function captureSplitCells(props: Partial<HunkDiffBodyProps>) {
  const setup = await testRender(
    <HunkDiffBody
      file={createSplitPaintDiff()}
      layout="split"
      theme="github-dark-default"
      width={SPLIT_PAINT_WIDTH}
      // Plain spans keep the assertions on the OVERLAY colors, and skip an
      // async shiki load the single renderOnce below would not wait for.
      highlight={false}
      {...props}
    />,
    { width: SPLIT_PAINT_WIDTH, height: 16 },
  );

  try {
    await act(async () => {
      await setup.renderOnce();
    });

    return setup.captureSpans().lines.map((line) => {
      const cells: FrameCell[] = [];
      for (const span of line.spans) {
        // One code point per cell holds because the fixture is ASCII plus the
        // single-width rail glyph — no wide or combining characters.
        const chars = Array.from(span.text);
        const fg = rgbToHex(span.fg);
        const bg = rgbToHex(span.bg);
        for (let index = 0; index < span.width; index += 1) {
          cells.push({ char: chars[index] ?? " ", fg, bg });
        }
      }
      return cells;
    });
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
}

/** The text of every cell painted with `bg`, in column order. */
function textPaintedWith(cells: FrameCell[], bg: string) {
  return cells
    .filter((cell) => cell.bg === bg)
    .map((cell) => cell.char)
    .join("");
}

describe("split-layout row paint", () => {
  const { leftWidth } = resolveSplitPaneWidths(SPLIT_PAINT_WIDTH);

  test("paints the cursor rail and band on the addressed column only", async () => {
    const baseline = await captureSplitCells({});
    const painted = await captureSplitCells({
      lineCursor: {
        index: 2,
        rangeStart: 2,
        rangeEnd: 2,
        cursorColor: CURSOR_FG,
        rangeBg: RANGE_BG,
        side: "right",
      },
    });

    expect(painted[2]![leftWidth]).toEqual({ char: "▌", fg: CURSOR_FG, bg: RANGE_BG });
    expect(painted[2]!.slice(leftWidth).every((cell) => cell.bg === RANGE_BG)).toBe(true);
    // the old-side column is untouched, cell for cell
    expect(painted[2]!.slice(0, leftWidth)).toEqual(baseline[2]!.slice(0, leftWidth));
  });

  test("paints a range band on range rows, through the empty cell of either column", async () => {
    const baseline = await captureSplitCells({});
    const rightRange = await captureSplitCells({
      lineCursor: {
        index: 2,
        rangeStart: 2,
        rangeEnd: 5,
        cursorColor: CURSOR_FG,
        rangeBg: RANGE_BG,
        side: "right",
      },
    });

    // rows 3, 4 and 5 carry no cursor — the band still paints them
    for (const rowIndex of [2, 3, 4, 5]) {
      expect(rightRange[rowIndex]!.slice(leftWidth).every((cell) => cell.bg === RANGE_BG)).toBe(
        true,
      );
      expect(rightRange[rowIndex]!.slice(0, leftWidth)).toEqual(
        baseline[rowIndex]!.slice(0, leftWidth),
      );
    }
    // row 3's right cell is an empty filler — blank after its rail. The band
    // covers it anyway, so a range over a deletion block reads as one
    // selection rather than a dashed one.
    expect(
      rightRange[3]!
        .slice(leftWidth + 1)
        .map((cell) => cell.char)
        .join("")
        .trim(),
    ).toBe("");
    // rows outside the range keep every color they had
    expect(rightRange[6]).toEqual(baseline[6]!);

    const leftRange = await captureSplitCells({
      lineCursor: {
        index: 4,
        rangeStart: 4,
        rangeEnd: 5,
        cursorColor: CURSOR_FG,
        rangeBg: RANGE_BG,
        side: "left",
      },
    });

    // the mirror case — row 5's LEFT cell is the empty filler
    expect(leftRange[5]!.slice(0, leftWidth).every((cell) => cell.bg === RANGE_BG)).toBe(true);
    expect(leftRange[5]!.slice(leftWidth)).toEqual(baseline[5]!.slice(leftWidth));
    expect(leftRange[4]![0]).toEqual({ char: "▌", fg: CURSOR_FG, bg: RANGE_BG });
  });

  test("paints a search overlay on an old-side occurrence in the left column", async () => {
    const cells = await captureSplitCells({
      searchOverlay: {
        query: "old",
        matchBg: MATCH_BG,
        // old-side line 2 is `old-one`, the left cell of row 2
        current: { line: 2, side: "old", bg: CURRENT_BG },
      },
    });

    // the current match takes the strong tier; the other occurrence matchBg
    expect(textPaintedWith(cells[2]!, CURRENT_BG)).toBe("old");
    expect(textPaintedWith(cells[3]!, MATCH_BG)).toBe("old");
    // neither occurrence exists on the new side, so the right pane stays clean
    for (const rowIndex of [2, 3]) {
      const rightPane = cells[rowIndex]!.slice(leftWidth);
      expect(rightPane.some((cell) => cell.bg === CURRENT_BG || cell.bg === MATCH_BG)).toBe(false);
    }
  });

  test("a column-scoped range never stripes a review card", async () => {
    const notes: HunkDiffBodyProps["notes"] = [{ id: 1, line: 4, label: "4", body: "look here" }];
    const baseline = await captureSplitCells({ notes });
    const cursor = {
      index: 5,
      rangeStart: 5,
      rangeEnd: 7,
      cursorColor: CURSOR_FG,
      rangeBg: RANGE_BG,
    };
    const scoped = await captureSplitCells({ notes, lineCursor: { ...cursor, side: "right" } });
    const unscoped = await captureSplitCells({ notes, lineCursor: cursor });

    // row 6 is the card, inside the range — the band is full width, so painting
    // it would stripe both panes across content that is not code
    expect(scoped[6]).toEqual(baseline[6]!);
    expect(scoped[5]!.slice(leftWidth).every((cell) => cell.bg === RANGE_BG)).toBe(true);
    // a caller with no column model still gets the pre-existing full-row band
    expect(unscoped[6]!.every((cell) => cell.bg === RANGE_BG)).toBe(true);
  });
});
