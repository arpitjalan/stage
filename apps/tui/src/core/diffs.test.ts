import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  difftoolCommand,
  hasDiffTool,
  FULL_DIFF_VIEW_LINES,
  fileContentToDiffFiles,
  loadCommitPatch,
  loadCommitPatchText,
  loadDiffBetween,
  loadFullUnstagedDiff,
  loadRawUnstagedPatch,
  loadRevSliceDiff,
  loadRevStats,
  MAX_DIFF_VIEW_LINES,
  newDiffViewBudget,
  patchRenderCost,
  patchToDiffFiles,
  setIgnoreWhitespace,
  setRenameThreshold,
  synthesizeAddedFilePatch,
  viewTruncation,
} from "./diffs";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-diffs-test-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("synthesizeAddedFilePatch", () => {
  test("renders an added file, preserving content lines that look like headers", async () => {
    fs.writeFileSync(path.join(root, "notes.txt"), "++ hello world\nplain line\n");

    const patch = await synthesizeAddedFilePatch(root, "notes.txt");
    expect(patch).toContain("diff --git a/notes.txt b/notes.txt");
    expect(patch).toContain("@@ -0,0 +1,2 @@");
    expect(patch).toContain("+++ hello world"); // content, not a rewritten header

    const files = patchToDiffFiles(patch, "test", null);
    expect(files).toHaveLength(1);
    expect(files[0]!.path).toBe("notes.txt");
    expect(files[0]!.stats.additions).toBe(2);
  });

  test("marks a missing trailing newline", async () => {
    fs.writeFileSync(path.join(root, "f.txt"), "one\ntwo");
    const patch = await synthesizeAddedFilePatch(root, "f.txt");
    expect(patch).toContain("@@ -0,0 +1,2 @@");
    expect(patch.trimEnd().endsWith("\\ No newline at end of file")).toBe(true);
  });

  test("empty file yields headers only, like git", async () => {
    fs.writeFileSync(path.join(root, "empty.txt"), "");
    const patch = await synthesizeAddedFilePatch(root, "empty.txt");
    expect(patch).toContain("new file mode");
    expect(patch).not.toContain("@@");
    expect(patchToDiffFiles(patch, "test", null)).toHaveLength(1);
  });

  test("a newline in the filename cannot split the header lines", async () => {
    const evil = "evil\nname.txt";
    fs.writeFileSync(path.join(root, evil), "content\n");
    const patch = await synthesizeAddedFilePatch(root, evil);
    // Renders as the binary-style placeholder with the newline made visible —
    // never a header whose line count depends on the filename.
    expect(patch).toContain("Binary files");
    expect(patch).not.toContain("evil\nname");
    expect(patchToDiffFiles(patch, "test", null)).toHaveLength(1);
  });

  test("binary content becomes a binary placeholder", async () => {
    fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    const patch = await synthesizeAddedFilePatch(root, "bin.dat");
    expect(patch).toContain("Binary files /dev/null and b/bin.dat differ");
    const files = patchToDiffFiles(patch, "test", null);
    expect(files).toHaveLength(1);
  });
});

describe("display truncation", () => {
  /** A single-file patch with `hunks` hunks of `linesPerHunk` +/- pairs each. */
  function bigPatch(hunks: number, linesPerHunk: number, name = "x.ts") {
    const parts = [
      `diff --git a/${name} b/${name}`,
      "index 000..111 100644",
      `--- a/${name}`,
      `+++ b/${name}`,
    ];
    for (let h = 0; h < hunks; h += 1) {
      const start = h * 100 + 1;
      const half = linesPerHunk / 2;
      parts.push(`@@ -${start},${half} +${start},${half} @@ fn h${h}()`);
      for (let i = 0; i < half; i += 1) {
        parts.push(`-old ${h}:${i}`, `+new ${h}:${i}`);
      }
    }
    return parts.join("\n") + "\n";
  }

  test("render cost counts hunk headers and body rows, not ---/+++ metadata", () => {
    expect(patchRenderCost(bigPatch(3, 10))).toBe(33); // 30 body + 3 headers
  });

  test("render cost is wrap-aware: one very long line costs several rows", () => {
    const patch = `diff --git a/m.js b/m.js\n--- a/m.js\n+++ b/m.js\n@@ -1,1 +1,1 @@\n-x\n+${"y".repeat(1000)}\n`;
    expect(patchRenderCost(patch)).toBe(1 + 1 + 6); // header + short + wrapped
  });

  // Pins the two budgets against silent drift: the DEFAULT display budget is
  // the lower RSS-friendly value, the escape-hatch/circuit-breaker ceiling is
  // the original 100k. newDiffViewBudget() with no arg must use the default.
  test("the default view budget is 15k and the full-diff ceiling is 100k", () => {
    expect(MAX_DIFF_VIEW_LINES).toBe(15_000);
    expect(FULL_DIFF_VIEW_LINES).toBe(100_000);
    expect(newDiffViewBudget().limit).toBe(15_000);
    expect(newDiffViewBudget().remaining).toBe(15_000);
    expect(newDiffViewBudget(FULL_DIFF_VIEW_LINES).limit).toBe(100_000);
  });

  test("a patch under the budget passes through untouched", () => {
    const budget = newDiffViewBudget(100);
    const files = patchToDiffFiles(bigPatch(2, 10), "test", budget);
    expect(viewTruncation(budget)).toBeNull();
    expect(budget.remaining).toBe(100 - 22);
    expect(files[0]!.stats.additions + files[0]!.stats.deletions).toBe(20);
  });

  test("a mid-hunk cut rewrites the @@ counts so the result still parses", () => {
    // Budget 15: hunk 1 costs 11 (header + 10), the cut keeps 3 rows of hunk 2.
    const budget = newDiffViewBudget(15);
    const files = patchToDiffFiles(bigPatch(3, 10), "test", budget);
    expect(files).toHaveLength(1);
    expect(viewTruncation(budget)).toEqual({ shown: 15, total: 33, hiddenFiles: 0 });
    expect(files[0]!.stats.additions + files[0]!.stats.deletions).toBe(13);
    expect(files[0]!.metadata.hunks).toHaveLength(2);
  });

  test("the budget is shared ACROSS calls composing one view", () => {
    const budget = newDiffViewBudget(30);
    const first = patchToDiffFiles(bigPatch(2, 10), "a", budget); // costs 22
    const second = patchToDiffFiles(bigPatch(2, 10), "b", budget); // 8 left
    const third = patchToDiffFiles(bigPatch(1, 10), "c", budget); // 0 left: dropped whole
    expect(first[0]!.metadata.hunks).toHaveLength(2);
    expect(second[0]!.metadata.hunks).toHaveLength(1); // cut mid-second-call
    expect(third).toHaveLength(0);
    const truncation = viewTruncation(budget);
    expect(truncation?.shown).toBe(30);
    expect(truncation?.total).toBe(22 + 22 + 11);
    expect(truncation?.hiddenFiles).toBe(1); // the whole third patch
  });

  test("a cut on an exact file boundary drops the phantom header-only block", () => {
    const patch = bigPatch(1, 10, "a.ts") + bigPatch(1, 10, "b.ts");
    const budget = newDiffViewBudget(11); // exactly file A's cost
    const files = patchToDiffFiles(patch, "test", budget);
    expect(files).toHaveLength(1);
    expect(files[0]!.path).toBe("a.ts");
    expect(viewTruncation(budget)).toEqual({ shown: 11, total: 22, hiddenFiles: 1 });
  });

  test("combined merge hunks (@@@) drain the budget at whole-hunk granularity", () => {
    const parts = ["diff --git a/m.ts b/m.ts", "index 000,111..222", "--- a/m.ts", "+++ b/m.ts"];
    for (const start of [1, 100]) {
      parts.push(`@@@ -${start},30 -${start},30 +${start},30 @@@`);
      for (let i = 0; i < 30; i += 1) {
        parts.push(`++m ${start}:${i}`);
      }
    }
    const budget = newDiffViewBudget(40);
    patchToDiffFiles(parts.join("\n") + "\n", "test", budget);
    // Hunk 1 (31 rows) fits; hunk 2 cannot be cut mid-body and drops whole —
    // before this rule @@@ headers bypassed the budget entirely.
    expect(budget.remaining).toBe(40 - 31);
    expect(budget.total).toBe(62);
    expect(viewTruncation(budget)).toEqual({ shown: 31, total: 62, hiddenFiles: 0 });
  });

  test("the staging path (budget null) never truncates", () => {
    const files = patchToDiffFiles(bigPatch(3, 10), "test", null);
    expect(files[0]!.stats.additions + files[0]!.stats.deletions).toBe(30);
  });
});

describe("fileContentToDiffFiles", () => {
  /** Context-line count of the single synthesized hunk. */
  function contextLines(files: ReturnType<typeof fileContentToDiffFiles>) {
    expect(files).toHaveLength(1);
    const hunks = files[0]!.metadata.hunks;
    expect(hunks).toHaveLength(1);
    const segments = hunks[0]!.hunkContent;
    expect(segments.every((segment) => segment.type === "context")).toBe(true);
    return segments.reduce(
      (total, segment) => total + (segment.type === "context" ? segment.lines : 0),
      0,
    );
  }

  test("synthesizes an all-context hunk: language set, zero +/- stats", () => {
    const files = fileContentToDiffFiles("src/x.ts", "one\ntwo\nthree\n", newDiffViewBudget());
    expect(files[0]!.language).toBe("typescript");
    expect(files[0]!.stats).toMatchObject({ additions: 0, deletions: 0 });
    expect(contextLines(files)).toBe(3);
  });

  test("a missing trailing newline does not add a phantom empty line", () => {
    expect(contextLines(fileContentToDiffFiles("a.txt", "x\ny\n", newDiffViewBudget()))).toBe(2);
    expect(contextLines(fileContentToDiffFiles("b.txt", "x\ny", newDiffViewBudget()))).toBe(2);
  });

  test("a content line reading like the no-newline marker stays a content line", () => {
    const files = fileContentToDiffFiles(
      "tricky.txt",
      "before\n\\ No newline at end of file\nafter\n",
      newDiffViewBudget(),
    );
    // 3 context lines: the marker-lookalike counts as content (the " "
    // prefix protects it), and nothing after it is swallowed.
    expect(contextLines(files)).toBe(3);
  });

  test("terminal escape sequences become visible symbols, never a count mismatch", () => {
    // A cross-line OSC (ESC ] … BEL) would let the parser's terminal-control
    // stripping delete the NEWLINES inside it — declared @@ count 4, body 2,
    // parser throw. The ␛ substitution keeps every line and shows the bytes.
    const files = fileContentToDiffFiles(
      "capture.log",
      "before\x1b]0;title\nl1\nl2\x07after\nlast\n",
      newDiffViewBudget(),
    );
    expect(contextLines(files)).toBe(4);
    // Inline ANSI stays visible instead of silently vanishing.
    const colored = fileContentToDiffFiles(
      "ansi.txt",
      "red \x1b[31mtext\x1b[0m here\n",
      newDiffViewBudget(),
    );
    expect(contextLines(colored)).toBe(1);
  });

  test("the display budget still applies (a giant file truncates with a banner)", () => {
    const giant = Array.from({ length: 120000 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const budget = newDiffViewBudget();
    fileContentToDiffFiles("giant.txt", giant, budget);
    expect(viewTruncation(budget)).not.toBeNull();
  });
});

describe("revision lens loaders against real git", () => {
  const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });
  const write = (rel: string, content: string) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const initRepo = () => {
    git("init -q -b main");
    git("config user.email t@t");
    git("config user.name t");
  };

  test("loadRevStats: a commit's own touches (root commit included)", async () => {
    initRepo();
    write("a.txt", "one\n");
    git("add -A");
    git('commit -qm "root"');
    const rootSha = git("rev-parse HEAD").trim();
    write("a.txt", "one\ntwo\n");
    write("b.txt", "new\n");
    git("add -A");
    git('commit -qm "second"');

    const second = await loadRevStats(root, "HEAD");
    expect(second.get("a.txt")).toMatchObject({ additions: 1, deletions: 0 });
    expect(second.get("b.txt")).toMatchObject({ additions: 1 });
    // The initial commit decorates via --root instead of coming up empty.
    const first = await loadRevStats(root, rootSha);
    expect(first.get("a.txt")).toMatchObject({ additions: 1 });
    expect(await loadRevStats(root, "no-such-rev")).toEqual(new Map());
  });

  test("loadRevStats with a base: merge-base semantics — a behind branch decorates EMPTY", async () => {
    initRepo();
    write("shared.txt", "a\n");
    git("add -A");
    git('commit -qm "base"');
    git("checkout -qb stable"); // stays at base
    git("checkout -q main");
    write("shared.txt", "a\nb\nc\n"); // HEAD advances; stable never touched it
    git('commit -qam "advance"');

    const stats = await loadRevStats(root, "stable", "HEAD");
    // Two-endpoint diff would report -2 here, painting HEAD's own additions
    // as deletions the branch never made. Three-dot: nothing to decorate.
    expect(stats.size).toBe(0);
  });

  test("loadRevStats with a base: what a diverged branch carries", async () => {
    initRepo();
    write("a.txt", "one\n");
    git("add -A");
    git('commit -qm "base"');
    git("checkout -qb side");
    write("a.txt", "one\nside\n");
    write("side-only.txt", "x\n");
    git("add -A");
    git('commit -qm "side work"');
    git("checkout -q main");

    const stats = await loadRevStats(root, "side", "HEAD");
    expect(stats.get("a.txt")).toMatchObject({ additions: 1, deletions: 0 });
    expect(stats.get("side-only.txt")).toMatchObject({ additions: 1 });
    expect(stats.has("never-touched")).toBe(false);
  });

  test("loadRevSliceDiff: a commit's change to one path; empty when untouched", async () => {
    initRepo();
    write("a.txt", "one\n");
    write("sub/b.txt", "b\n");
    git("add -A");
    git('commit -qm "root"');
    write("a.txt", "one\nadded\n");
    git("add -A");
    git('commit -qm "edit a"');

    const slice = await loadRevSliceDiff(root, "HEAD", undefined, "a.txt", newDiffViewBudget());
    expect(slice).toHaveLength(1);
    expect(slice[0]!.stats).toMatchObject({ additions: 1, deletions: 0 });
    expect(
      await loadRevSliceDiff(root, "HEAD", undefined, "sub/b.txt", newDiffViewBudget()),
    ).toEqual([]);
    // Directory pathspec: the commit's changes under sub/ (root commit here).
    const rootSha = git("rev-parse HEAD~1").trim();
    const dirSlice = await loadRevSliceDiff(root, rootSha, undefined, "sub/", newDiffViewBudget());
    expect(dirSlice).toHaveLength(1);
    expect(dirSlice[0]!.path).toBe("sub/b.txt");
  });

  test("loadRevSliceDiff with a base: the branch's difference at one path", async () => {
    initRepo();
    write("a.txt", "one\n");
    git("add -A");
    git('commit -qm "base"');
    git("checkout -qb side");
    write("a.txt", "one\nside\n");
    git('commit -qam "side"');
    git("checkout -q main");

    const slice = await loadRevSliceDiff(root, "side", "HEAD", "a.txt", newDiffViewBudget());
    expect(slice).toHaveLength(1);
    expect(slice[0]!.stats).toMatchObject({ additions: 1 });
  });
});

describe("loadCommitPatchText (yank diff) against real git", () => {
  const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

  test("returns the raw patch with a/ b/ prefixes and the added line", async () => {
    git("init -q -b main");
    git("config user.email t@t");
    git("config user.name t");
    fs.writeFileSync(path.join(root, "a.txt"), "one\n");
    git("add -A");
    git('commit -qm "root"');
    fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
    git("add -A");
    git('commit -qm "second"');

    const text = await loadCommitPatchText(root, "HEAD");
    expect(text).toContain("diff --git a/a.txt b/a.txt");
    expect(text).toContain("--- a/a.txt");
    expect(text).toContain("+++ b/a.txt");
    expect(text).toContain("+two");
    // --format= emits the patch only — none of the commit-message subject.
    expect(text).not.toContain("second");
  });
});

describe("ignore-whitespace toggle (ctrl+w)", () => {
  const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

  afterEach(() => {
    setIgnoreWhitespace(false); // module state must never leak between tests
  });

  test("view diffs drop whitespace-only hunks; the engine's raw patch stays exact", async () => {
    git("init -q -b main");
    git("config user.email t@t");
    git("config user.name t");
    fs.writeFileSync(path.join(root, "f.txt"), "const a = 1;\n");
    git("add -A");
    git('commit -qm "base"');
    fs.writeFileSync(path.join(root, "f.txt"), "const  a  =  1;\n"); // whitespace-only

    const before = await loadFullUnstagedDiff(root, newDiffViewBudget(), 3);
    expect(before).toHaveLength(1);

    setIgnoreWhitespace(true);
    const after = await loadFullUnstagedDiff(root, newDiffViewBudget(), 3);
    expect(after).toHaveLength(0);

    // The staging engine's loader passes NO context and must stay -w-free:
    // a whitespace-suppressed patch would not apply.
    const raw = await loadRawUnstagedPatch(root, "f.txt");
    expect(raw).toContain("+const  a  =  1;");
  });
});

describe("loadDiffBetween (diffing mode) against real git", () => {
  const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });
  const write = (rel: string, content: string) => {
    fs.writeFileSync(path.join(root, rel), content);
  };

  /** main edits a.txt one way, side edits it another and adds side.txt. */
  const seedTwoBranches = () => {
    git("init -q -b main");
    git("config user.email t@t");
    git("config user.name t");
    write("a.txt", "base\n");
    git("add -A");
    git('commit -qm "base"');
    git("checkout -q -b side");
    write("a.txt", "side\n");
    write("side.txt", "extra\n");
    git("add -A");
    git('commit -qm "side work"');
    git("checkout -q main");
    write("a.txt", "main\n");
    git("add -A");
    git('commit -qm "main work"');
  };

  test("two-endpoint diff: both branches' edits appear, direction from → to", async () => {
    seedTwoBranches();
    const files = await loadDiffBetween(root, "main", "side", false, newDiffViewBudget());
    const names = files.map((file) => file.path ?? "").sort((a, b) => a.localeCompare(b));
    expect(names).toEqual(["a.txt", "side.txt"]);
    // From main's tree TO side's tree: side.txt is an addition.
    const sideFile = files.find((file) => file.path === "side.txt")!;
    expect(sideFile.stats.additions).toBe(1);
    expect(sideFile.stats.deletions).toBe(0);
  });

  test("reverse swaps the endpoints: the sign flips, the files stay", async () => {
    seedTwoBranches();
    const files = await loadDiffBetween(root, "main", "side", true, newDiffViewBudget());
    // Reversed: side.txt now reads as a deletion.
    const sideFile = files.find((file) => file.path === "side.txt")!;
    expect(sideFile.stats.additions).toBe(0);
    expect(sideFile.stats.deletions).toBe(1);
  });

  test("identical trees produce no files; a bad ref throws", async () => {
    seedTwoBranches();
    expect(await loadDiffBetween(root, "main", "main", false, newDiffViewBudget())).toEqual([]);
    let failure: unknown = null;
    try {
      await loadDiffBetween(root, "no-such-ref", "main", false, newDiffViewBudget());
    } catch (error) {
      failure = error;
    }
    expect(failure).not.toBeNull();
  });
});

describe("rename similarity threshold", () => {
  const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });
  const write = (rel: string, content: string) => {
    fs.writeFileSync(path.join(root, rel), content);
  };

  // Module state leaks across tests otherwise (setRenameThreshold is global).
  afterEach(() => setRenameThreshold(null));

  // A commit that renames old.txt → new.txt while rewriting ~27% of its lines
  // (git reports 73% similar): a rename above the 50% default, an add+delete
  // above 90%.
  const seedRenameCommit = () => {
    git("init -q -b main");
    git("config user.email t@t");
    git("config user.name t");
    const base = Array.from({ length: 20 }, (_, i) => `line${i}`).join("\n") + "\n";
    write("old.txt", base);
    git("add -A");
    git('commit -qm "base"');
    git("mv old.txt new.txt");
    const edited =
      Array.from({ length: 20 }, (_, i) =>
        [0, 7, 12, 16].includes(i) ? `CHANGED${i}` : `line${i}`,
      ).join("\n") + "\n";
    write("new.txt", edited);
    git("add -A");
    git('commit -qm "rename"');
  };

  test("default (null) reports one renamed file; 90% reports add + delete", async () => {
    seedRenameCommit();

    const renamed = await loadCommitPatch(root, "HEAD", newDiffViewBudget());
    expect(renamed).toHaveLength(1);
    expect(renamed[0]!.path).toBe("new.txt");
    expect(renamed[0]!.previousPath).toBe("old.txt");

    setRenameThreshold(90);
    const split = await loadCommitPatch(root, "HEAD", newDiffViewBudget());
    expect(split).toHaveLength(2);
    expect(split.map((file) => file.path).sort((a, b) => (a! < b! ? -1 : 1))).toEqual([
      "new.txt",
      "old.txt",
    ]);
    // Neither side is a rename now: no file carries a previousPath.
    expect(split.every((file) => file.previousPath === undefined)).toBe(true);
  });

  test("the diffBaseArgs path (working-tree/two-endpoint diffs) honors the threshold too", async () => {
    // loadCommitPatch above rides `git show`'s own ...renameArgs(); the view
    // and staging loaders instead go through diffBaseArgs(). The invariant is
    // that BOTH paths respond to the threshold, so exercise the second one
    // directly (loadDiffBetween → diffBaseArgs) — otherwise a regression that
    // dropped renameArgs() from diffBaseArgs would leave the view/engine
    // disagreeing while the suite stayed green.
    seedRenameCommit();

    const renamed = await loadDiffBetween(root, "HEAD~1", "HEAD", false, newDiffViewBudget());
    expect(renamed).toHaveLength(1);
    expect(renamed[0]!.path).toBe("new.txt");
    expect(renamed[0]!.previousPath).toBe("old.txt");

    setRenameThreshold(90);
    const split = await loadDiffBetween(root, "HEAD~1", "HEAD", false, newDiffViewBudget());
    expect(split).toHaveLength(2);
    expect(split.map((file) => file.path).sort((a, b) => (a! < b! ? -1 : 1))).toEqual([
      "new.txt",
      "old.txt",
    ]);
    expect(split.every((file) => file.previousPath === undefined)).toBe(true);
  });
});

describe("difftoolCommand (lazygit's OpenDiffToolCmdObj)", () => {
  // --end-of-options rides along ONLY with a ref: it is the guard for refs
  // (which git would read as options), and emitting it always would break
  // every press on git < 2.24, where the flag does not exist.
  test("a worktree file is the bare shape, with no ref guard", () => {
    expect(difftoolCommand({ path: "src/app.ts" })).toBe(
      "git difftool --no-prompt -- 'src/app.ts'",
    );
  });

  test("--cached compares the index; --dir-diff a directory", () => {
    expect(difftoolCommand({ path: "src/app.ts", staged: true })).toBe(
      "git difftool --no-prompt --cached -- 'src/app.ts'",
    );
    expect(difftoolCommand({ path: "src", directory: true })).toBe(
      "git difftool --no-prompt --dir-diff -- 'src'",
    );
  });

  // lazygit's commit shape: the whole tree between a commit and its parent.
  test("a commit diffs its parent against it, whole-tree", () => {
    expect(difftoolCommand({ path: ".", directory: true, from: "abc123^", to: "abc123" })).toBe(
      "git difftool --no-prompt --dir-diff --end-of-options 'abc123^' 'abc123' -- '.'",
    );
  });

  // The ref shape: no left side, so the comparison is against the worktree.
  test("a ref alone diffs the working copy against it", () => {
    expect(difftoolCommand({ path: ".", directory: true, to: "refs/remotes/origin/main" })).toBe(
      "git difftool --no-prompt --dir-diff --end-of-options 'refs/remotes/origin/main' -- '.'",
    );
  });

  // -R sits BEFORE --end-of-options: after it, git reads -R as a revision.
  test("diffing mode supplies the left side, and -R swaps the ends", () => {
    expect(
      difftoolCommand({ path: ".", directory: true, from: "main", to: "feature", reverse: true }),
    ).toBe("git difftool --no-prompt --dir-diff -R --end-of-options 'main' 'feature' -- '.'");
  });

  /**
   * A ref beginning with "-" is an OPTION to git however the shell quotes it,
   * and difftool's options run programs (--extcmd). `git update-ref` creates
   * such a ref where `git branch` refuses, and a hostile TAG of that shape
   * survives `git clone` — so this is reachable by cloning someone's repo.
   * Probed: the pre-fix command really did execute the payload.
   */
  test("REFUSES a ref git would read as an option", () => {
    // ${IFS} is the shell's word separator — the payload needs no literal
    // space, which git's ref rules would have rejected.
    const payload = "--extcmd=touch${IFS}/tmp/pwned";
    expect(difftoolCommand({ path: ".", directory: true, to: payload })).toBeNull();
    expect(difftoolCommand({ path: ".", directory: true, from: payload, to: "main" })).toBeNull();
    // A dash INSIDE the name is fine — only a leading one parses as a flag.
    expect(difftoolCommand({ path: ".", to: "feature-x" })).toContain("'feature-x'");
  });

  // A path is data, never syntax: the quoting is what stops a filename from
  // reaching /bin/sh as a command.
  test("quotes a hostile path", () => {
    expect(difftoolCommand({ path: "a b/$(touch pwned).ts" })).toBe(
      "git difftool --no-prompt -- 'a b/$(touch pwned).ts'",
    );
    expect(difftoolCommand({ path: "it's.ts" })).toContain(String.raw`'it'\''s.ts'`);
  });

  test("-- separates a leading-dash path from the flags", () => {
    expect(difftoolCommand({ path: "-weird.ts" })).toBe("git difftool --no-prompt -- '-weird.ts'");
  });
});

describe("hasDiffTool", () => {
  let toolRoot: string;
  const at = (args: string) => execSync(`git ${args}`, { cwd: toolRoot, encoding: "utf8" });

  beforeEach(() => {
    toolRoot = fs.mkdtempSync(path.join(os.tmpdir(), "stage-difftool-"));
    at("init -q");
    // The developer's own ~/.gitconfig must not decide these answers.
    fs.writeFileSync(path.join(toolRoot, "empty-global"), "");
  });

  afterEach(() => fs.rmSync(toolRoot, { recursive: true, force: true }));

  test("false with nothing configured — the case git answers by walking a candidate list", async () => {
    expect(await hasDiffTool(toolRoot)).toBe(false);
  });

  test("every key git can resolve counts, GUI ones included", async () => {
    // diff.tool and merge.tool are the obvious pair; diff.guitool /
    // merge.guitool drive `git difftool` too once difftool.guiDefault is on,
    // and refusing those users would leave the verb unreachable for them.
    for (const key of ["diff.tool", "merge.tool", "diff.guitool", "merge.guitool"]) {
      at(`config ${key} faketool`);
      expect(await hasDiffTool(toolRoot)).toBe(true);
      at(`config --unset ${key}`);
      expect(await hasDiffTool(toolRoot)).toBe(false);
    }
  });

  test("a tool COMMAND without a tool key is not a configured tool", async () => {
    // difftool.<name>.cmd alone tells git how to run a tool it has not been
    // told to use.
    at("config difftool.faketool.cmd true");
    expect(await hasDiffTool(toolRoot)).toBe(false);
  });
});
