import { describe, expect, test } from "bun:test";
import { newDiffViewBudget, patchToDiffFiles } from "../../core/diffs";
import { resolveTheme, type AppTheme } from "../../hunkdiff/opentui";
import { commitBodyLines } from "./mainSelectView";
import {
  buildMatches,
  firstMatchAtOrAfter,
  lineMatchesQuery,
  matchScrollRow,
  searchEligible,
  stepMatchIndex,
  type SearchableContent,
  type SearchGeometryParams,
} from "./mainSearch";

const theme = resolveTheme("github-dark-default", null) as AppTheme;

/** Build one file's diff files from a raw unified patch. */
function patchFile(path: string, hunkBody: string, oldLen: number, newLen: number) {
  const patch =
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n` +
    `@@ -1,${oldLen} +1,${newLen} @@\n${hunkBody}\n`;
  return patchToDiffFiles(patch, `t:${path}`, newDiffViewBudget())[0]!;
}

// a.ts: a context line, a modified-in-place line (deletion then addition), and
// a trailing context line — the four line kinds search must see.
const A_BODY = [
  " context alpha",
  "-deleted NEEDLE line",
  "+added NEEDLE line",
  " shared omega",
].join("\n");
const aFile = () => patchFile("a.ts", A_BODY, 3, 3);

// b.ts: a pure addition run, one line carrying two occurrences.
const B_BODY = [" first", "+added needle here", "+needle needle twice", " last"].join("\n");
const bFile = () => patchFile("b.ts", B_BODY, 2, 4);

const params: SearchGeometryParams = {
  contentWidth: 80,
  theme,
  wrap: false,
  diffLayout: "stack",
  notes: undefined,
};

describe("lineMatchesQuery (smart case, mirrors overlayMatchSpans)", () => {
  test("all-lowercase is case-insensitive; any uppercase is exact", () => {
    expect(lineMatchesQuery("A NEEDLE here", "needle")).toBe(true);
    expect(lineMatchesQuery("A NEEDLE here", "NEEDLE")).toBe(true);
    expect(lineMatchesQuery("A NEEDLE here", "Needle")).toBe(false);
    expect(lineMatchesQuery("anything", "")).toBe(false);
  });
});

describe("buildMatches", () => {
  test("document order across sections/files, old side before new, once per line", () => {
    const content: SearchableContent = {
      kind: "diff",
      sections: [{ files: [aFile()] }, { label: "Staged", files: [bFile()] }],
    };
    const matches = buildMatches(content, "needle");
    // a.ts deletion (old, line 2) then addition (new, line 2); then b.ts two
    // addition lines — the double-occurrence line is ONE record.
    expect(matches).toEqual([
      { sectionIndex: 0, fileIndex: 0, hunkIndex: 0, side: "old", line: 2, newAnchor: 2 },
      { sectionIndex: 0, fileIndex: 0, hunkIndex: 0, side: "new", line: 2, newAnchor: 2 },
      { sectionIndex: 1, fileIndex: 0, hunkIndex: 0, side: "new", line: 2, newAnchor: 2 },
      { sectionIndex: 1, fileIndex: 0, hunkIndex: 0, side: "new", line: 3, newAnchor: 3 },
    ]);
  });

  test("smart case narrows: uppercase query drops the lowercase-only lines", () => {
    const content: SearchableContent = { kind: "diff", sections: [{ files: [aFile(), bFile()] }] };
    // "NEEDLE" (exact) hits only a.ts's two uppercase lines, not b.ts's lowercase.
    const exact = buildMatches(content, "NEEDLE");
    expect(exact.map((m) => m.fileIndex)).toEqual([0, 0]);
    // "needle" (insensitive) hits all four.
    expect(buildMatches(content, "needle")).toHaveLength(4);
  });

  test("commit views search the file hunks (details body is not content)", () => {
    const content: SearchableContent = {
      kind: "commit",
      files: [bFile()],
      details: { body: "needle needle needle" },
    };
    // Only the two hunk lines match; the message body is never searched.
    expect(buildMatches(content, "needle")).toHaveLength(2);
  });
});

describe("navigation", () => {
  test("stepMatchIndex wraps both directions", () => {
    expect(stepMatchIndex(3, 0, 1)).toBe(1);
    expect(stepMatchIndex(3, 2, 1)).toBe(0);
    expect(stepMatchIndex(3, 0, -1)).toBe(2);
    expect(stepMatchIndex(0, 0, 1)).toBe(-1);
  });

  test("firstMatchAtOrAfter picks the first below the viewport, wrapping", () => {
    const content: SearchableContent = { kind: "diff", sections: [{ files: [aFile(), bFile()] }] };
    const matches = buildMatches(content, "needle");
    // Viewport at the very top: the first match qualifies.
    expect(firstMatchAtOrAfter(content, matches, params, 0)).toBe(0);
    // A viewport top past every match wraps back to the first.
    expect(firstMatchAtOrAfter(content, matches, params, 100000)).toBe(0);
    // A viewport top between matches lands on the first at/after it.
    const rows = matches.map((m) => matchScrollRow(content, m, params)!);
    const mid = rows[1]!;
    const picked = firstMatchAtOrAfter(content, matches, params, mid);
    expect(rows[picked]!).toBeGreaterThanOrEqual(mid);
  });
});

describe("matchScrollRow", () => {
  test("old-side (deletion) rows resolve, before their paired addition", () => {
    const content: SearchableContent = { kind: "diff", sections: [{ files: [aFile()] }] };
    const [del, add] = buildMatches(content, "needle");
    const delRow = matchScrollRow(content, del!, params);
    const addRow = matchScrollRow(content, add!, params);
    expect(delRow).not.toBeNull();
    expect(addRow).not.toBeNull();
    expect(delRow!).toBeLessThan(addRow!);
  });

  test("wrap changes row tops, not line identity — the anchor still resolves", () => {
    const content: SearchableContent = { kind: "diff", sections: [{ files: [aFile(), bFile()] }] };
    const match = buildMatches(content, "needle")[2]!; // b.ts addition
    const wide = matchScrollRow(content, match, { ...params, contentWidth: 200, wrap: false });
    const wrapped = matchScrollRow(content, match, { ...params, contentWidth: 12, wrap: true });
    expect(wide).not.toBeNull();
    expect(wrapped).not.toBeNull();
    // Wrapping the narrow view folds the lines above the match into extra visual
    // rows, pushing the anchor's row top strictly lower — proof `wrap` actually
    // threads into the geometry. Dropping it (wrap=false always) collapses these.
    expect(wrapped!).toBeGreaterThan(wide!);
  });

  test("commit meta box offsets the file body (the commitBodyLines seam)", () => {
    const body = "one\ntwo\nthree";
    const commit: SearchableContent = { kind: "commit", files: [bFile()], details: { body } };
    const diff: SearchableContent = { kind: "diff", sections: [{ files: [bFile()] }] };
    const match = buildMatches(diff, "needle")[0]!;
    const commitRow = matchScrollRow(commit, { ...match, sectionIndex: 0 }, params)!;
    const diffRow = matchScrollRow(diff, match, params)!;
    // The commit view pushes the same file body down by the meta box: 3 header
    // lines + 1 blank + body lines + 1 bottom padding.
    const metaHeight = 4 + commitBodyLines(body, false, params.contentWidth).length + 1;
    expect(commitRow - diffRow).toBe(metaHeight);
  });
});

describe("searchEligible", () => {
  test("file views and stack diffs eligible; split diffs and non-diffs refused", () => {
    expect(searchEligible({ kind: "diff", fileView: "hints" }, "split")).toBe(true);
    expect(searchEligible({ kind: "diff" }, "stack")).toBe(true);
    expect(searchEligible({ kind: "diff" }, "split")).toBe(false);
    expect(searchEligible({ kind: "commit" }, "stack")).toBe(true);
    expect(searchEligible({ kind: "commit" }, "split")).toBe(false);
    expect(searchEligible({ kind: "empty" }, "stack")).toBe(false);
  });
});
