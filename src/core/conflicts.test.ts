import { describe, expect, test } from "bun:test";
import { createHunkDiffFilesFromPatch } from "../hunkdiff/opentui";
import { conflictLensPatch, parseConflictFile, resolveConflictBlock } from "./conflicts";

const FULL = Number.POSITIVE_INFINITY;

function text(lines: string[], trailingNewline = true) {
  return lines.join("\n") + (trailingNewline ? "\n" : "");
}

const ONE_CONFLICT = text([
  "line1",
  "line2",
  "line3",
  "line4",
  "line5",
  "<<<<<<< HEAD",
  "jitter",
  "=======",
  "backoff",
  ">>>>>>> feature/retry",
  "line6",
  "line7",
  "line8",
  "line9",
]);

describe("conflictLensPatch", () => {
  test("one conflict: ours as deletions, theirs as additions, context trimmed", () => {
    const lens = conflictLensPatch("f.ts", ONE_CONFLICT, 2);
    expect(lens).not.toBeNull();
    expect(lens!.oursLabel).toBe("HEAD");
    expect(lens!.theirsLabel).toBe("feature/retry");
    expect(lens!.conflicts).toBe(1);
    expect(lens!.patch).toBe(
      [
        "diff --git a/f.ts b/f.ts",
        "--- a/f.ts",
        "+++ b/f.ts",
        "@@ -4,5 +4,5 @@",
        " line4",
        " line5",
        "-jitter",
        "+backoff",
        " line6",
        " line7",
        "",
      ].join("\n"),
    );
  });

  test("full context keeps the whole file in one hunk", () => {
    const lens = conflictLensPatch("f.ts", ONE_CONFLICT, FULL)!;
    expect(lens.patch).toContain("@@ -1,10 +1,10 @@");
    expect(lens.patch).toContain(" line1");
    expect(lens.patch).toContain(" line9");
    expect(lens.patch).not.toContain("<<<<<<<");
  });

  test("two conflicts far apart become two hunks with shifted line starts", () => {
    const body = text([
      "a",
      "<<<<<<< HEAD",
      "ours1",
      "ours2",
      "=======",
      "theirs1",
      ">>>>>>> side",
      "b",
      "c",
      "d",
      "e",
      "f",
      "<<<<<<< HEAD",
      "ours3",
      "=======",
      "theirs2",
      ">>>>>>> side",
      "g",
    ]);
    const lens = conflictLensPatch("f.ts", body, 1)!;
    // First hunk: old side has a/ours1/ours2/b, new side a/theirs1/b.
    expect(lens.patch).toContain("@@ -1,4 +1,3 @@");
    // Second hunk starts after 4 old lines (a ours1 ours2 b) + c d e f = 8;
    // the new side is one line shorter.
    expect(lens.patch).toContain("@@ -8,3 +7,3 @@");
    expect(lens.conflicts).toBe(2);
  });

  test("diff3/zdiff3 base sections belong to neither side and are dropped", () => {
    const body = text([
      "ctx",
      "<<<<<<< HEAD",
      "mine",
      "||||||| merged common ancestors",
      "original",
      "=======",
      "yours",
      ">>>>>>> topic",
      "tail",
    ]);
    const lens = conflictLensPatch("f.ts", body, FULL)!;
    expect(lens.patch).toContain("-mine");
    expect(lens.patch).toContain("+yours");
    expect(lens.patch).not.toContain("original");
    expect(lens.oursLabel).toBe("HEAD");
    expect(lens.theirsLabel).toBe("topic");
  });

  test("an empty ours side emits a git-style zero-count old range", () => {
    const body = text(["ctx", "<<<<<<< HEAD", "=======", "added", ">>>>>>> side"]);
    const lens = conflictLensPatch("f.ts", body, 0)!;
    expect(lens.patch).toContain("@@ -1,0 +2,1 @@");
    expect(lens.patch).toContain("+added");
  });

  test("the no-newline marker attaches only to a kept CONTEXT tail", () => {
    // Context tail without a trailing newline: shared by both sides, marker OK.
    const contextTail = text(
      ["<<<<<<< HEAD", "one", "=======", "two", ">>>>>>> side", "tail"],
      false,
    );
    expect(conflictLensPatch("f.ts", contextTail, FULL)!.patch).toContain(
      "\\ No newline at end of file",
    );
    // A ONE-SIDED last line: attribution would be a guess — omit the marker.
    // (Unreachable from git, which always newline-terminates the closer.)
    const eofConflict = text(
      ["start", "<<<<<<< HEAD", "one", "=======", "two", ">>>>>>> side"],
      false,
    );
    expect(conflictLensPatch("f.ts", eofConflict, FULL)!.patch).not.toContain("\\ No newline");
    // Tail lines beyond the context window: the unkept last line owns it.
    const midConflict = text(
      ["<<<<<<< HEAD", "one", "=======", "two", ">>>>>>> side", "t1", "t2", "t3", "t4", "t5"],
      false,
    );
    expect(conflictLensPatch("f.ts", midConflict, 1)!.patch).not.toContain("\\ No newline");
  });

  test("marker-shaped SIDE CONTENT is ambiguous and falls back (null)", () => {
    // A literal ======= in the ours side (Markdown setext underline): two
    // separator candidates — attribution would be a guess.
    expect(
      conflictLensPatch(
        "f.md",
        text(["<<<<<<< HEAD", "Title", "=======", "body", "=======", "THEIRS", ">>>>>>> b"]),
        3,
      ),
    ).toBeNull();
    // A literal ======= in the theirs side: same ambiguity, other order.
    expect(
      conflictLensPatch(
        "f.md",
        text(["<<<<<<< HEAD", "ours", "=======", "Title", "=======", ">>>>>>> b"]),
        3,
      ),
    ).toBeNull();
    // A bare 7-pipe line as ours content (git's real base marker is labeled).
    expect(
      conflictLensPatch(
        "f.ts",
        text(["<<<<<<< HEAD", "aaa", "|||||||", "bbb", "=======", "ccc", ">>>>>>> b"]),
        3,
      ),
    ).toBeNull();
    // A closer-shaped line inside the theirs side closes early; the real
    // closer then hits merged content — ambiguous, not silently mis-split.
    expect(
      conflictLensPatch(
        "f.ts",
        text(["<<<<<<< HEAD", "o", "=======", "t1", ">>>>>>> fake", "t2", ">>>>>>> real"]),
        3,
      ),
    ).toBeNull();
    // A closer-shaped content line ANYWHERE outside a conflict is equally
    // indistinguishable from an early-close artifact.
    expect(
      conflictLensPatch(
        "f.ts",
        text([">>>>>>> stray", "<<<<<<< HEAD", "a", "=======", "b", ">>>>>>> side"]),
        3,
      ),
    ).toBeNull();
  });

  test("CRLF files parse: markers match, labels and content lose the \\r", () => {
    const body =
      ["ctx", "<<<<<<< HEAD", "mine", "=======", "yours", ">>>>>>> feature", "tail"].join("\r\n") +
      "\r\n";
    const lens = conflictLensPatch("f.ts", body, FULL)!;
    expect(lens.oursLabel).toBe("HEAD");
    expect(lens.theirsLabel).toBe("feature");
    expect(lens.patch).toContain("-mine");
    expect(lens.patch).toContain("+yours");
    expect(lens.patch).not.toContain("\r");
  });

  test("marker-less, malformed, and pathological inputs fall back (null)", () => {
    expect(conflictLensPatch("f.ts", text(["plain", "content"]), 3)).toBeNull();
    expect(conflictLensPatch("f.ts", "", 3)).toBeNull();
    // Unclosed conflict (EOF inside): git never writes this shape.
    expect(conflictLensPatch("f.ts", text(["<<<<<<< HEAD", "x", "======="]), 3)).toBeNull();
    // Nested opener mid-conflict.
    expect(
      conflictLensPatch("f.ts", text(["<<<<<<< HEAD", "<<<<<<< HEAD", "=======", ">>>>>>> s"]), 3),
    ).toBeNull();
    // A stray closer in ordinary content is content, so no conflict → null.
    expect(conflictLensPatch("f.ts", text(["a", ">>>>>>> hmm", "b"]), 3)).toBeNull();
    // Custom conflict-marker-size (not 7) reads as plain content → null.
    expect(
      conflictLensPatch(
        "f.ts",
        text(["<<<<<<<<<< HEAD", "x", "==========", "y", ">>>>>>>>>> s"]),
        3,
      ),
    ).toBeNull();
  });

  test("resolveConflictBlock picks a side byte-preservingly (CRLF intact)", () => {
    const body =
      ["ctx", "<<<<<<< HEAD", "mine", "=======", "yours", ">>>>>>> f", "tail"].join("\r\n") +
      "\r\n";
    expect(resolveConflictBlock(body, 0, "ours")).toBe(
      ["ctx", "mine", "tail"].join("\r\n") + "\r\n",
    );
    expect(resolveConflictBlock(body, 0, "theirs")).toBe(
      ["ctx", "yours", "tail"].join("\r\n") + "\r\n",
    );
    expect(resolveConflictBlock(body, 0, "both")).toBe(
      ["ctx", "mine", "yours", "tail"].join("\r\n") + "\r\n",
    );
  });

  test("resolveConflictBlock resolves one block, drops base, keeps the rest", () => {
    const body = text([
      "a",
      "<<<<<<< HEAD",
      "o1",
      "||||||| merged common ancestors",
      "base",
      "=======",
      "t1",
      ">>>>>>> s",
      "b",
      "<<<<<<< HEAD",
      "o2",
      "=======",
      "t2",
      ">>>>>>> s",
    ]);
    const once = resolveConflictBlock(body, 1, "theirs")!;
    // Block 1 resolved; block 0 (markers AND base) untouched.
    expect(once).toBe(
      text([
        "a",
        "<<<<<<< HEAD",
        "o1",
        "||||||| merged common ancestors",
        "base",
        "=======",
        "t1",
        ">>>>>>> s",
        "b",
        "t2",
      ]),
    );
    // The remaining conflict re-parses as block 0 and resolves cleanly.
    expect(resolveConflictBlock(once, 0, "ours")).toBe(text(["a", "o1", "b", "t2"]));
  });

  test("resolveConflictBlock refuses when the file changed underneath", () => {
    const body = text(["<<<<<<< HEAD", "mine", "=======", "yours", ">>>>>>> f"]);
    // Expected content mismatch (the view showed something else): null.
    expect(
      resolveConflictBlock(body, 0, "ours", { ours: ["STALE"], theirs: ["yours"] }),
    ).toBeNull();
    // Matching expectation resolves; an empty result is the empty file.
    expect(resolveConflictBlock(body, 0, "ours", { ours: ["mine"], theirs: ["yours"] })).toBe(
      "mine\n",
    );
    // Out-of-range block: null.
    expect(resolveConflictBlock(body, 3, "ours")).toBeNull();
    // Unparseable current text: null.
    expect(resolveConflictBlock("no markers here\n", 0, "ours")).toBeNull();
  });

  test("resolving a whole-file conflict to an empty side empties the file", () => {
    const body = text(["<<<<<<< HEAD", "=======", "gone", ">>>>>>> s"]);
    expect(resolveConflictBlock(body, 0, "ours")).toBe("");
  });

  test("parseConflictFile exposes raw block content and marker positions", () => {
    const parsed = parseConflictFile(
      text(["pre", "<<<<<<< HEAD", "o", "=======", "t", ">>>>>>> side", "post"]),
    )!;
    expect(parsed.blocks).toEqual([{ start: 1, end: 5, ours: ["o"], theirs: ["t"] }]);
    expect(parsed.oursLabel).toBe("HEAD");
    expect(parsed.theirsLabel).toBe("side");
  });

  test("separator and pipe runs OUTSIDE a conflict stay ordinary content", () => {
    const body = text(["=======", "|||||||", "<<<<<<< HEAD", "a", "=======", "b", ">>>>>>> side"]);
    const lens = conflictLensPatch("f.ts", body, FULL)!;
    expect(lens.patch).toContain(" =======");
    expect(lens.patch).toContain(" |||||||");
    expect(lens.conflicts).toBe(1);
  });

  test("full-context lenses carry per-block body-row spans", () => {
    const body = text([
      "a",
      "<<<<<<< HEAD",
      "o1",
      "o2",
      "=======",
      "t1",
      ">>>>>>> s",
      "b",
      "<<<<<<< HEAD",
      "=======",
      "t2",
      ">>>>>>> s",
      "c",
    ]);
    const lens = conflictLensPatch("f.ts", body, FULL)!;
    // Body rows: a o1 o2 t1 b t2 c → block 0 ours [1,3) theirs [3,4);
    // block 1 (empty ours) ours [5,5) theirs [5,6).
    expect(lens.blockRows).toEqual([
      { ours: [1, 3], theirs: [3, 4] },
      { ours: [5, 5], theirs: [5, 6] },
    ]);
    // Compact lenses do NOT claim row spans (rows ≠ line indices there).
    expect(conflictLensPatch("f.ts", body, 1)!.blockRows).toBeUndefined();
  });

  test("every synthesized patch parses through the real diff parser", () => {
    for (const [body, context] of [
      [ONE_CONFLICT, 2],
      [ONE_CONFLICT, FULL],
      [text(["ctx", "<<<<<<< HEAD", "=======", "added", ">>>>>>> side"]), 0],
      [text(["<<<<<<< HEAD", "one", "=======", "two", ">>>>>>> side", "tail"], false), FULL],
    ] as const) {
      const lens = conflictLensPatch("f.ts", body, context)!;
      const files = createHunkDiffFilesFromPatch(lens.patch, "test");
      expect(files).toHaveLength(1);
      expect(files[0]!.metadata.hunks.length).toBeGreaterThan(0);
    }
  });
});
