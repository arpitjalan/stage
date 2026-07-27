/**
 * The file-header row is a GEOMETRY fact, and four callers derive it: MainPane's
 * render (one value spent on its measure and its mount), the select/copy walk,
 * navTargetOf's code-nav offset, and mainSearch's scroll anchor. They must agree
 * to the row, because a disagreement is silent — a click resolves to the line
 * above the one under the cursor, a drag anchors on the wrong row, `v` opens the
 * cursor a line off. Nothing about the PAINT changes, so a character-frame test
 * cannot see any of it; that is why this pins the numbers directly.
 *
 * pathTitled content (the pane title already names the single file, so no header
 * renders) is the case that made the derivations disagree in the first place.
 */

import { describe, expect, test } from "bun:test";
import { newDiffViewBudget, patchToDiffFiles } from "../../core/diffs";
import { resolveTheme, type AppTheme } from "../../hunkdiff/opentui";
import { buildMatches, matchScrollRow, type SearchGeometryParams } from "./mainSearch";
import {
  navTargetOf,
  sectionPlacements,
  showFileHeadersFor,
  streamFiles,
  type CopyableMainContent,
  type SelectableContent,
} from "./mainSelectView";
import type { SignatureStatus } from "../../core/types";

const theme = resolveTheme("github-dark-default", null) as AppTheme;
const CONTENT_WIDTH = 80;

function patchFile(path: string) {
  const patch =
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n` +
    `@@ -1,3 +1,3 @@\n context alpha\n-deleted NEEDLE line\n+added NEEDLE line\n shared omega\n`;
  return patchToDiffFiles(patch, `t:${path}`, newDiffViewBudget())[0]!;
}

/** One labelled section holding one file — the shape every pathTitled builder
 *  produces. `pathTitled` is the only difference between the two contents. */
function oneSection(pathTitled: boolean): SelectableContent {
  return {
    kind: "diff",
    ...(pathTitled ? { pathTitled: true as const } : {}),
    sections: [{ label: "Unstaged changes", files: [patchFile("a.ts")] }],
  };
}

const streamOptions = (content: SelectableContent) => ({
  layout: "stack" as const,
  width: CONTENT_WIDTH,
  theme,
  wrapLines: false,
  showFileHeaders: showFileHeadersFor(content.fileView === undefined, content),
  showFileSeparators: true,
  showLineNumbers: true,
  showHunkHeaders: content.fileView === undefined,
  fileViewStyle: content.fileView,
  notes: undefined,
});

const searchParams: SearchGeometryParams = {
  contentWidth: CONTENT_WIDTH,
  theme,
  wrap: false,
  diffLayout: "stack",
  notes: undefined,
};

describe("the commit meta box, counted the same way by every consumer", () => {
  const commitContent = (signature?: SignatureStatus): CopyableMainContent => ({
    kind: "commit",
    files: [patchFile("a.ts")],
    details: { body: "subject line", ...(signature ? { signature } : {}) },
  });
  const streamTop = (content: CopyableMainContent) =>
    sectionPlacements(content, streamOptions(content))[0]!.top;
  const bodyTop = (content: CopyableMainContent) =>
    streamFiles(content, CONTENT_WIDTH, false, theme, undefined, undefined)[0]!.bodyTop;

  test("the rendered Signed: row pushes the stream down exactly one row", () => {
    // MainPane paints that row only for a signed commit; a walk that missed it
    // would resolve every click/drag/search row in a signed commit view one
    // line off, and nothing about the paint would show it.
    expect(streamTop(commitContent("G"))).toBe(streamTop(commitContent("N")) + 1);
    expect(bodyTop(commitContent("G"))).toBe(bodyTop(commitContent("N")) + 1);
  });

  test("an unsigned commit and a signature-less caller measure identically", () => {
    expect(streamTop(commitContent(undefined))).toBe(streamTop(commitContent("N")));
  });
});

describe("showFileHeadersFor", () => {
  test("pathTitled drops the file headers; a file view drops them either way", () => {
    expect(showFileHeadersFor(true, { kind: "diff" })).toBe(true);
    expect(showFileHeadersFor(true, { kind: "diff", pathTitled: true })).toBe(false);
    // showChrome=false is the file-view rule, which already hid them.
    expect(showFileHeadersFor(false, { kind: "diff" })).toBe(false);
    expect(showFileHeadersFor(false, { kind: "diff", pathTitled: true })).toBe(false);
  });
});

describe("the file-header row, counted the same way by every consumer", () => {
  test("a compact diff counts it; a pathTitled one does not", () => {
    // Section label = 1 row. The header adds a second row above the body.
    expect(
      streamFiles(oneSection(false), CONTENT_WIDTH, false, theme, undefined, undefined)[0]!.bodyTop,
    ).toBe(2);
    expect(
      streamFiles(oneSection(true), CONTENT_WIDTH, false, theme, undefined, undefined)[0]!.bodyTop,
    ).toBe(1);
  });

  test("navTargetOf's code-nav offset tracks the same row", () => {
    // offsetRows is what a click's y is measured against (MainPane's
    // handleCodeClick): one row too many and every click resolves one line up.
    expect(navTargetOf(oneSection(false))!.offsetRows).toBe(2);
    expect(navTargetOf(oneSection(true))!.offsetRows).toBe(1);
  });

  test.each([false, true])("the four derivations agree (pathTitled=%p)", (pathTitled) => {
    const content = oneSection(pathTitled);
    const walked = streamFiles(content, CONTENT_WIDTH, false, theme, undefined, undefined)[0]!;

    // 1+2. The placement walk MainPane windows and measures against.
    const placement = sectionPlacements(content, streamOptions(content))[0]!;
    const placed = placement.stream.sections[0]!;
    expect(placement.top + placed.bodyTop).toBe(walked.bodyTop);

    // 3. Code nav: the body's top IS the offset a click subtracts.
    expect(navTargetOf(content)!.offsetRows).toBe(walked.bodyTop);

    // 4. Search: the first match sits inside this file's body, never above it.
    const match = buildMatches(content, "NEEDLE")[0]!;
    const row = matchScrollRow(content, match, searchParams)!;
    expect(row).toBeGreaterThanOrEqual(walked.bodyTop);
    expect(row).toBeLessThan(walked.bodyTop + walked.bodyHeight);
  });
});
