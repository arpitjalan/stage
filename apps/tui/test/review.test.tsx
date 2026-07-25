/**
 * The reviewer arc: line-anchored comments left on a diff inside stage, listed
 * in their own main-pane mask (#), and handed to an agent as clipboard text.
 */

import { afterEach, expect, test } from "bun:test";
import { newDiffViewBudget, patchToDiffFiles } from "../src/core/diffs";
import { resolveTheme } from "../src/hunkdiff/opentui";
import {
  selectGeometry,
  selectRangeAnchor,
  selectTargetOf,
  streamFiles,
} from "../src/ui/lib/mainSelectView";
import {
  ANCHOR_MAX_LINES,
  groupReviewComments,
  markedLinesByFile,
  serializeReview,
  type AnchorLine,
  type ReviewComment,
} from "../src/ui/lib/reviewText";
import { resolveStageTheme } from "../src/ui/theme";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** A repo with two dirty files, so the combined diff has more than one. */
function seedTwoDirtyFiles() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write(
    "src/app.ts",
    ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"]
      .map((word) => `const ${word} = 2;`)
      .join("\n") + "\n",
  );
  repo.write("README.md", "# fixture changed\n");
  return repo;
}

/**
 * Focus the whole-working-tree diff (several files), open select mode, and
 * step onto the first CONTENT row — the cursor materializes on the hunk
 * header, which carries no line number to anchor a comment to.
 */
async function openCombinedSelect(app: AppHarness, marker: string) {
  await app.waitForText("[2] Files");
  await app.press("1");
  await app.waitForText(marker);
  await app.press("RETURN"); // focus the diff — v lives in the main context
  await app.press("v");
  await app.waitForText("v anchor");
  await app.press("j");
}

/** c → type a body → ctrl+s. The mode stays open behind the modal. Waits on
 *  the modal's CTA row, not its title — "nothing to comment on" contains the
 *  title's text. */
async function leaveComment(app: AppHarness, body: string) {
  await app.press("c");
  await app.waitForText("ctrl+s save comment");
  await app.type(body);
  await app.press("s", { ctrl: true });
}

test("c on a file view records a comment against that file's line", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${String(i + 1).padStart(2, "0")}`);
  repo.write("zz.txt", lines.join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -qm "add zz"');
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");
  await harness.press("6");
  await harness.waitForText("▸  src/");
  await harness.press(">");
  await harness.waitForText("zz.txt (file)");
  await harness.waitForText("line 01");
  await harness.press("RETURN");

  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("j"); // line 02
  await leaveComment(harness, "rename this");
  await harness.waitForText("commented zz.txt:2 (1 total)");
  // The mode STAYS OPEN (unlike yank): c reaches mainSelect.comment again
  // rather than global's c, which would open the commit modal.
  await harness.press("j");
  await leaveComment(harness, "and this");
  await harness.waitForText("commented zz.txt:3 (2 total)");

  // # reaches the list from INSIDE select mode: mainSelect isolates the key
  // chain, so the row is repeated there rather than left to `global`.
  await harness.type("#");
  await harness.waitForText("review comments (2)");
  const list = harness.screen();
  expect(list).toContain("zz.txt  (2)");
  expect(list).toContain("rename this");
});

test("# opens the list from select mode, and closing it returns to the diff", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  // leaveComment's `c` only reaches the comment modal from INSIDE select mode
  // (outside, c is global.commit), so getting here proves the mode is open —
  // the footer can't: it shows the notice, not the hints, right after a save.
  await leaveComment(harness, "from inside the mode");
  await harness.waitForText("(1 total)");

  await harness.type("#");
  await harness.waitForText("review comments (1)");

  // # again closes it and the DIFF comes back (not an empty pane), so reviewing
  // resumes. Proved by BEHAVIOUR, not the footer: once a notice has fired it
  // owns the footer line for the rest of the run, so hint text says nothing
  // about the live context. `c` reaching the comment modal can only happen in
  // select mode — outside it, c is global.commit.
  await harness.type("#");
  await harness.waitForGone("review comments (1)");
  await harness.waitForText("# fixture changed");
  await harness.press("v");
  await harness.press("c");
  const resumed = await harness.waitForText("ctrl+s save comment");
  expect(resumed).toContain("comment on ");
});

test("j crosses into the next file and the comment names THAT file", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");

  // README.md is the first file (hunk header + one deletion + one addition);
  // five more steps land well inside src/app.ts, the SECOND file.
  await harness.type("jjjjj");
  await leaveComment(harness, "second file");
  await harness.waitForText("commented src/app.ts:");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  expect(harness.screen()).toContain("src/app.ts  (1)");
});

test("an anchored range records start-end and the list shows it", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");

  // Into src/app.ts, then anchor across two of its rows.
  await harness.type("jjj");
  await harness.press("v"); // anchor
  await harness.waitForText("v clear anchor");
  await harness.press("j");
  await leaveComment(harness, "spans two lines");
  await harness.waitForText("(1 total)");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  // A range renders as start-end in the gutter, never a bare line.
  expect(harness.screen()).toMatch(/\d+-\d+ {2}spans two lines/);
});

test("y copies the whole review and names the counts", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "first note");
  await harness.waitForText("(1 total)");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  await harness.press("y");
  // The bytes are unobservable here (OSC 52 → stdout); serializeReview's exact
  // output is pinned by the unit tests below.
  await harness.waitForText("copied review — 1 comment in 1 file");
});

test("e edits a comment's body in place", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "original");
  await harness.waitForText("(1 total)");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  await harness.press("e");
  const modal = await harness.waitForText("ctrl+s save comment");
  expect(modal).toContain("edit comment on ");
  expect(modal).toContain("original"); // prefilled, so nothing is retyped
  await harness.type("EXTRA");
  await harness.press("s", { ctrl: true });
  await harness.waitForText("updated comment");
  expect(harness.screen()).toContain("EXTRA");
});

test("enter refuses a comment left on the STAGED copy of a path", async () => {
  // One path in BOTH working-tree sections: staged is HEAD→index, so its
  // new-side numbers are index-side and the unstaged edit above them means
  // they no longer name the same lines on disk.
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const staged = 1;\nconst tail = 1;\n");
  repo.git("add src/app.ts");
  repo.write("src/app.ts", "const added = 0;\nconst staged = 1;\nconst tail = 1;\n");
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");
  await harness.press("1");
  await harness.waitForText("STAGED CHANGES");
  await harness.press("RETURN");
  await harness.press("v");
  await harness.waitForText("v anchor");

  // Walk down into the STAGED section (it renders after the unstaged one).
  await harness.type("jjjjjjjj");
  // Body deliberately shares no words with the notice: otherwise the list row
  // itself would satisfy the assertion and the test would pass vacuously.
  await leaveComment(harness, "look at this");
  await harness.waitForText("(1 total)");

  await harness.type("#");
  await harness.waitForText("review comments (1)");
  await harness.press("RETURN");
  // Refused, not silently opened at an index-side line. This only fires for
  // origin === "index", so it also proves the comment landed in the STAGED
  // section — had it landed in the unstaged one, enter would have jumped.
  await harness.waitForText("its lines are index-side");
  // Still on the list: the mask only closes on a jump that actually happens.
  expect(harness.screen()).toContain("review comments (1)");
});

test("d confirms before deleting, and the last deletion shows the empty state", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "doomed");
  await harness.waitForText("(1 total)");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  await harness.press("d");
  // The confirm names the comment under the CURSOR — assert that before y.
  const confirm = await harness.waitForText("Delete comment?");
  expect(confirm).toContain("README.md:");
  await harness.press("y");
  await harness.waitForText("deleted comment (0 left)");
  await harness.waitForText("no review comments yet");
});

test("comments survive a refresh that restages the file they sit on", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "still here");
  await harness.waitForText("(1 total)");
  // `h`, not esc: BACK is [esc, h, ←], and back-to-back with the next key
  // the harness delivers esc as ONE sequence (esc+2 reads as alt+2), which
  // swallows the jump. Not `q` either — that is inert in this mode by design.
  await harness.press("h");

  // Stage README.md: the status view rebuilds with the file in a different
  // section, which is a REFRESH, not a reason to lose the review.
  await harness.press("2");
  await harness.press(" ");
  await harness.waitForText("staged README.md");
  await harness.waitForText("1 staged");

  await harness.type("#");
  await harness.waitForText("review comments (1)");
  expect(harness.screen()).toContain("README.md  (1)");
});

test("enter on a worktree comment opens the file; a commit comment is refused", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "worktree note");
  await harness.waitForText("(1 total)");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  await harness.press("RETURN");
  // The mask drops and the commented file opens as its own view.
  await harness.waitForGone("review comments (1)");
  await harness.waitForText("README.md");

  // A comment left on a COMMIT diff addresses lines that need not mean the
  // same thing in today's worktree, so the jump refuses.
  await harness.press("4");
  await harness.waitForText("initial commit");
  await harness.press("RETURN");
  await harness.waitForText("Author:");
  await harness.press("v");
  // No "v anchor" wait here: the previous notice still owns the footer row.
  // leaveComment's own wait is the check — global's c would open the COMMIT
  // modal instead, whose CTA row differs.
  await harness.press("j");
  await leaveComment(harness, "history note");
  await harness.waitForText("(2 total)");
  await harness.type("#");
  await harness.waitForText("review comments (2)");
  await harness.press(">"); // the commit comment sorts last (src/app.ts)
  await harness.press("RETURN");
  await harness.waitForText("comment was made on a non-worktree diff");
});

test("the cursor reaches the last file of a large combined diff", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  for (let index = 0; index < 24; index += 1) {
    repo.write(`f${String(index).padStart(2, "0")}.txt`, `seed ${index}\n`);
  }
  repo.git("add -A");
  repo.git('commit -qm "many files"');
  for (let index = 0; index < 24; index += 1) {
    repo.write(`f${String(index).padStart(2, "0")}.txt`, `changed ${index}\n`);
  }
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "seed 0");

  // > jumps past the windowed viewport; the cursor slice must MOUNT the
  // destination, not leave it a spacer.
  await harness.press(">");
  await harness.waitForText("changed 23");
  await leaveComment(harness, "last file");
  await harness.waitForText("commented f23.txt:1 (1 total)");
});

/** Every span the frame paints with the review-mark background — the in-diff
 *  tint, read as the actual painted colour (a char frame cannot see it). */
function markedText(app: AppHarness): string {
  const hex = resolveStageTheme("github-dark-default").markedBg.replace("#", "");
  const parts: string[] = [];
  for (const line of app.setup.captureSpans().lines) {
    for (const span of line.spans) {
      const channels = span.bg.toInts();
      const marked = [0, 1, 2].every(
        (index) =>
          Math.abs((channels[index] ?? 0) - parseInt(hex.slice(index * 2, index * 2 + 2), 16)) <= 2,
      );
      if (marked) {
        parts.push(span.text);
      }
    }
  }
  return parts.join("").trim();
}

test("the in-diff mark tints the commented file's line, not another file's", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // Two dirty files whose NEW-side line numbers overlap 1..5, with distinct
  // text per line: a mark routed by line number alone (or broadcast to every
  // body instead of forwarded by file id) tints the wrong file visibly.
  repo.write(
    "README.md",
    ["readme A", "readme B", "readme C", "readme D", "readme E"].join("\n") + "\n",
  );
  repo.write("src/app.ts", ["app A", "app B", "app C", "app D", "app E"].join("\n") + "\n");
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "readme A");

  // > lands on the LAST row of the last file: src/app.ts's new-side line 5.
  await harness.press(">");
  await harness.waitForText("app E");
  await leaveComment(harness, "the last line");
  await harness.waitForText("commented src/app.ts:5 (1 total)");
  // Off the commented row: the cursor band owns the single row-background
  // slot, so the mark is only observable once the cursor moves away.
  await harness.press("k");

  const tinted = markedText(harness);
  expect(tinted).toContain("app E");
  expect(tinted).not.toContain("readme E");
});

test("v after a search opens on the MATCH's file, not the first with that line", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // Both files change around new-side line 3; only src/app.ts has the needle.
  repo.write("README.md", ["# fixture", "one", "two", "three", "four"].join("\n") + "\n");
  repo.write(
    "src/app.ts",
    ["const one = 1;", "const two = 2;", "const NEEDLE = 3;", "const four = 4;"].join("\n") + "\n",
  );
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");
  await harness.press("1");
  await harness.waitForText("# fixture");
  await harness.press("RETURN");

  await harness.press("/");
  await harness.waitForText("jump");
  await harness.type("NEEDLE");
  await harness.press("RETURN");
  await harness.waitForText("1/1");

  // v opens ON the current match. A bare line number does not identify a file:
  // README.md also renders a new-side line 3, and it comes first in the stream.
  await harness.press("v");
  await harness.waitForText("v anchor");
  await leaveComment(harness, "on the match");
  await harness.waitForText("commented src/app.ts:3 (1 total)");
});

test("# opens the review list and closes back to the previous content", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("2");
  // Files row 0 is README.md; its diff is what the mask must restore.
  await harness.waitForText("# fixture changed");

  await harness.type("#");
  await harness.waitForText("review comments (0)");
  expect(harness.screen()).toContain("no review comments yet");

  // Closing restores the diff that was under the mask — not the empty view.
  await harness.type("#");
  await harness.waitForGone("review comments (0)");
  await harness.waitForText("# fixture changed");
});

test("the review mask survives navigating to another panel", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.type("#");
  await harness.waitForText("review comments (0)");

  // Every other main-pane mask (references, the jump view) clears on a
  // selection change; a review is about the session, so it stays.
  await harness.press("4");
  await harness.waitForText("[4] Commits");
  expect(harness.screen()).toContain("review comments (0)");
});

// ── unit: the handoff text (the clipboard is unobservable in the harness) ────

let nextId = 0;
function comment(
  path: string,
  start: number,
  end: number,
  body: string,
  anchor: AnchorLine[],
  extra: Partial<ReviewComment> = {},
): ReviewComment {
  return {
    id: (nextId += 1),
    path,
    fileId: `f:0:${path}`,
    origin: "worktree",
    start,
    end,
    side: "new",
    body,
    anchor,
    hidden: 0,
    jumpLine: start,
    ...extra,
  };
}

const anchorLine = (line: number, sign: string, code: string): AnchorLine => ({
  line,
  side: "new",
  sign,
  code,
});

test("serializeReview renders one comment as brief, location, body and anchor", () => {
  const text = serializeReview([
    comment("src/core/patch.ts", 42, 44, "drops the trailing newline", [
      anchorLine(42, "+", 'const lines = text.split("\\n");'),
      anchorLine(43, " ", "for (const line of lines) {"),
      anchorLine(44, " ", "  out.push(line);"),
    ]),
  ]);
  expect(text).toBe(
    [
      "Code review of 1 file, 1 comment. Address each.",
      "",
      "src/core/patch.ts:42-44 — drops the trailing newline",
      '    42 + const lines = text.split("\\n");',
      "    43   for (const line of lines) {",
      "    44     out.push(line);",
    ].join("\n"),
  );
});

test("serializeReview groups by first-commented file order across interleaving", () => {
  const first = comment("a.ts", 10, 10, "one", [anchorLine(10, "+", "a10")]);
  const second = comment("b.ts", 5, 5, "two", [anchorLine(5, "+", "b5")]);
  const third = comment("a.ts", 2, 2, "three", [anchorLine(2, "+", "a2")]);
  const text = serializeReview([first, second, third]);
  expect(text).toBe(
    [
      "Code review of 2 files, 3 comments. Address each.",
      "",
      // a.ts came first, and within it the lower line sorts first.
      "a.ts:2 — three",
      "    2 + a2",
      "",
      "a.ts:10 — one",
      "    10 + a10",
      "",
      "b.ts:5 — two",
      "    5 + b5",
    ].join("\n"),
  );
  expect(groupReviewComments([first, second, third]).map((group) => group.path)).toEqual([
    "a.ts",
    "b.ts",
  ]);
});

test("serializeReview renders a single-line location without a range", () => {
  const text = serializeReview([comment("x.ts", 88, 88, "off-by-one", [])]);
  expect(text).toContain("x.ts:88 — off-by-one");
  expect(text).not.toContain("88-88");
});

test("serializeReview indents multi-line bodies by two", () => {
  const text = serializeReview([
    comment("x.ts", 1, 1, "first line\nsecond line\nthird", [anchorLine(1, " ", "code")]),
  ]);
  expect(text).toContain("x.ts:1 — first line\n  second line\n  third\n    1   code");
});

test("serializeReview names an old-side selection as deleted lines", () => {
  const text = serializeReview([
    comment(
      "x.ts",
      7,
      9,
      "why was this dropped?",
      [{ line: 7, side: "old", sign: "-", code: "gone" }],
      {
        side: "old",
      },
    ),
  ]);
  expect(text).toContain("x.ts:7-9 (deleted lines) — why was this dropped?");
});

test("serializeReview marks a truncated anchor with the hidden count", () => {
  const anchor = Array.from({ length: 10 }, (_, index) =>
    anchorLine(index + 1, "+", `line ${index + 1}`),
  );
  const text = serializeReview([comment("x.ts", 1, 40, "too long", anchor, { hidden: 30 })]);
  expect(text).toContain("    10 + line 10");
  expect(text).toContain("    … (30 more lines)");
});

test("the hidden count is the rows dropped, not the line-number span", () => {
  // A range whose numbers are NOT one-per-row: 5 captured rows spanning lines
  // 1..40 (a collapsed gap inside the selection) with nothing dropped. Deriving
  // the count from end - start + 1 would invent 35 phantom lines.
  const anchor = [1, 2, 38, 39, 40].map((line) => anchorLine(line, " ", `line ${line}`));
  const text = serializeReview([comment("x.ts", 1, 40, "spans a gap", anchor)]);
  expect(text).not.toContain("more line");
});

test("serializeReview right-aligns the gutter per comment", () => {
  const text = serializeReview([
    comment("x.ts", 9, 100, "wide", [anchorLine(9, "+", "nine"), anchorLine(100, " ", "hundred")]),
  ]);
  // Widest number in THIS comment is three digits, so 9 pads to its width.
  expect(text).toContain("      9 + nine");
  expect(text).toContain("    100   hundred");
});

test("serializeReview returns the empty string for no comments", () => {
  expect(serializeReview([])).toBe("");
});

// ── unit: the anchor, over REAL renderer geometry ───────────────────────────

const theme = resolveTheme("github-dark-default", null);

/** One measured compact-diff geometry for a hand-written patch. */
function geometryFor(patch: string) {
  const file = patchToDiffFiles(patch, "t", newDiffViewBudget())[0]!;
  return selectGeometry(file, theme, 80, false, undefined);
}

test("selectRangeAnchor addresses the NEW side and captures the rendered code", () => {
  const geometry = geometryFor(
    [
      "diff --git a/t.txt b/t.txt",
      "--- a/t.txt",
      "+++ b/t.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      "-two",
      "+TWO",
      " three",
      "",
    ].join("\n"),
  );
  // Rows: hunk header, " one", "-two", "+TWO", " three".
  const anchored = selectRangeAnchor(geometry, 1, 3, 80, theme, 10)!;
  expect(anchored.side).toBe("new");
  expect(anchored.start).toBe(1);
  expect(anchored.end).toBe(2);
  // Each ROW keeps its own side, so the deletion still reads as one.
  expect(anchored.anchor).toEqual([
    { line: 1, side: "new", sign: " ", code: "one" },
    { line: 2, side: "old", sign: "-", code: "two" },
    { line: 2, side: "new", sign: "+", code: "TWO" },
  ]);
});

test("a pure-deletion range falls back to the old side and says so", () => {
  const geometry = geometryFor(
    [
      "diff --git a/t.txt b/t.txt",
      "--- a/t.txt",
      "+++ b/t.txt",
      "@@ -1,3 +1,1 @@",
      "-one",
      "-two",
      " three",
      "",
    ].join("\n"),
  );
  const anchored = selectRangeAnchor(geometry, 1, 2, 80, theme, 10)!;
  expect(anchored.side).toBe("old");
  expect(anchored.start).toBe(1);
  expect(anchored.end).toBe(2);
  expect(
    serializeReview([comment("t.txt", 1, 2, "why?", anchored.anchor, { side: "old" })]),
  ).toContain("t.txt:1-2 (deleted lines) — why?");
  // start/end are OLD-side, so the jump must NOT use them: line 1 on disk is
  // "three" now. jumpLine is the nearest surviving new-side line instead.
  expect(anchored.jumpLine).toBe(1);
});

test("an old-side jumpLine prefers the line ABOVE the deletion", () => {
  const geometry = geometryFor(
    [
      "diff --git a/t.txt b/t.txt",
      "--- a/t.txt",
      "+++ b/t.txt",
      "@@ -1,5 +1,3 @@",
      " one",
      " two",
      "-three",
      "-four",
      " five",
      "",
    ].join("\n"),
  );
  // Row 0 is the `@@` header, so rows 3-4 are the deletions. The reader should
  // land on "two" (new line 2), the line the deleted code used to follow — not
  // on whatever shifted up into its old number.
  const anchored = selectRangeAnchor(geometry, 3, 4, 80, theme, 10)!;
  expect(anchored.side).toBe("old");
  expect(anchored.start).toBe(3);
  expect(anchored.jumpLine).toBe(2);
});

test("a wholly deleted file offers no jumpLine at all", () => {
  const geometry = geometryFor(
    [
      "diff --git a/gone.txt b/gone.txt",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-one",
      "-two",
      "",
    ].join("\n"),
  );
  const anchored = selectRangeAnchor(geometry, 1, 2, 80, theme, 10)!;
  expect(anchored.side).toBe("old");
  // Nothing survives on the new side, so review.pick refuses rather than guess.
  expect(anchored.jumpLine).toBeNull();
});

test("a range past ANCHOR_MAX_LINES keeps the first ten and counts the rest", () => {
  const body = Array.from({ length: 40 }, (_, index) => `+line ${index + 1}`);
  const geometry = geometryFor(
    [
      "diff --git a/t.txt b/t.txt",
      "--- a/t.txt",
      "+++ b/t.txt",
      "@@ -0,0 +1,40 @@",
      ...body,
      "",
    ].join("\n"),
  );
  const anchored = selectRangeAnchor(geometry, 1, 40, 80, theme, ANCHOR_MAX_LINES)!;
  expect(anchored.anchor).toHaveLength(ANCHOR_MAX_LINES);
  expect(anchored.start).toBe(1);
  expect(anchored.end).toBe(40);
  // Counted from the rows the walk actually saw, not from end - start + 1.
  expect(anchored.hidden).toBe(30);
  const text = serializeReview([
    comment("t.txt", anchored.start, anchored.end, "too much", anchored.anchor, {
      hidden: anchored.hidden,
    }),
  ]);
  expect(text).toContain("    10 + line 10");
  expect(text).toContain("    … (30 more lines)");
});

// ── unit: the file axis (streamFiles) ───────────────────────────────────────

test("streamFiles places bodies where the file-view offset resolver does", () => {
  const files = patchToDiffFiles(
    [
      "diff --git a/one.txt b/one.txt",
      "--- a/one.txt",
      "+++ b/one.txt",
      "@@ -1,1 +1,1 @@",
      "-a",
      "+A",
      "diff --git a/two.txt b/two.txt",
      "--- a/two.txt",
      "+++ b/two.txt",
      "@@ -1,1 +1,1 @@",
      "-b",
      "+B",
      "",
    ].join("\n"),
    "t",
    newDiffViewBudget(),
  );

  // A file view: one file, chrome hidden. bodyTop must equal the offset
  // selectTargetOf reports, or scroll-follow double-counts the pre-body rows.
  const fileView = {
    kind: "diff" as const,
    title: "one.txt",
    fileView: "hints" as const,
    note: "a note",
    sections: [{ label: undefined, files: [files[0]!] }],
  };
  const viewed = streamFiles(fileView, 80, false, theme, "hints");
  expect(viewed).toHaveLength(1);
  expect(viewed[0]!.bodyTop).toBe(selectTargetOf(fileView)!.offsetRows);

  // A compact multi-file diff: bodies in reading order, each starting after
  // the previous one's rows plus its own separator + header.
  const combined = {
    kind: "diff" as const,
    title: "Working tree",
    sections: [{ label: "unstaged changes", files }],
  };
  const stream = streamFiles(combined, 80, false, theme, undefined);
  expect(stream.map((entry) => entry.path)).toEqual(["one.txt", "two.txt"]);
  expect(stream.map((entry) => entry.sectionIndex)).toEqual([0, 0]);
  // label(1) + header(1) = 2 for the first body.
  expect(stream[0]!.bodyTop).toBe(2);
  expect(stream[1]!.bodyTop).toBe(
    stream[0]!.bodyTop + stream[0]!.bodyHeight + 2, // separator + header
  );
  // The compact measurement RENDERS the hunk header a file view hides (the
  // row is planned either way, but zero-high there) — the two option bags are
  // genuinely different geometries, which is the whole point of the parameter.
  expect(stream[0]!.geometry.plannedRows[0]!.row.type).toBe("hunk-header");
  expect(stream[0]!.geometry.rowBounds[0]!.height).toBeGreaterThan(0);
  expect(viewed[0]!.geometry.rowBounds[0]!.height).toBe(0);
});

// ── unit: the in-diff mark's routing table ──────────────────────────────────

test("markedLinesByFile routes by file id, falls back to a UNIQUE path", () => {
  const zed = comment("src/z.ts", 42, 43, "note", [], {
    fileId: "worktree:unstaged:0:src/z.ts",
  });

  // The exact id: the marks reach that body and no other.
  expect(
    markedLinesByFile(
      [zed],
      [
        { id: "worktree:unstaged:0:src/z.ts", path: "src/z.ts" },
        { id: "worktree:unstaged:1:other.ts", path: "other.ts" },
      ],
    ),
  ).toEqual(new Map([["worktree:unstaged:0:src/z.ts", [[42, 43]]]]));

  // A HunkDiffFile id embeds the file's ordinal in its bulk patch, so an
  // unrelated file turning dirty renumbers it. The tint must follow the file
  // it was left on, whose content and line numbers never changed.
  expect(
    markedLinesByFile(
      [zed],
      [
        { id: "worktree:unstaged:0:aa.ts", path: "aa.ts" },
        { id: "worktree:unstaged:1:src/z.ts", path: "src/z.ts" },
      ],
    ),
  ).toEqual(new Map([["worktree:unstaged:1:src/z.ts", [[42, 43]]]]));

  // …but never when the stream renders that path TWICE: the working tree's
  // staged copy has index-side line numbers, so no tint beats a wrong one.
  expect(
    markedLinesByFile(
      [zed],
      [
        { id: "worktree:unstaged:1:src/z.ts", path: "src/z.ts" },
        { id: "worktree:staged:0:src/z.ts", path: "src/z.ts" },
      ],
    ).size,
  ).toBe(0);

  // Old-side comments paint nothing — the mark's line space is the new side.
  const deleted = comment("src/z.ts", 7, 7, "gone", [], {
    fileId: "worktree:unstaged:0:src/z.ts",
    side: "old",
  });
  expect(
    markedLinesByFile([deleted], [{ id: "worktree:unstaged:0:src/z.ts", path: "src/z.ts" }]).size,
  ).toBe(0);
});
