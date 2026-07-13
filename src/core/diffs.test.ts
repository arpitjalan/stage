import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  fileContentToDiffFiles,
  newDiffViewBudget,
  patchRenderCost,
  patchToDiffFiles,
  synthesizeAddedFilePatch,
  viewTruncation,
} from "./diffs";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chunk-diffs-test-"));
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
