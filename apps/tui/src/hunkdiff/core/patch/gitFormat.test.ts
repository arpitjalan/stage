// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import { describe, expect, test } from "bun:test";
import { sanitizeGitPatch, sanitizeGitPatchText } from "./gitFormat";

/** Build a one-file `diff --git` block with the given header and body lines. */
function patch(...lines: string[]) {
  return lines.join("\n");
}

describe("sanitizeGitPatchText", () => {
  test("returns text untouched when it contains no git header", () => {
    const text = "hello\nworld\n--- not a real header";
    expect(sanitizeGitPatchText(text)).toBe(text);
  });

  test("leaves already-canonical a/ b/ headers unchanged", () => {
    const input = patch(
      "diff --git a/foo.ts b/foo.ts",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    );
    expect(sanitizeGitPatchText(input)).toBe(input);
  });

  test("adds a/ b/ prefixes to a noprefix non-rename block", () => {
    const input = patch(
      "diff --git foo.ts foo.ts",
      "--- foo.ts",
      "+++ foo.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    );
    expect(sanitizeGitPatchText(input)).toBe(
      patch(
        "diff --git a/foo.ts b/foo.ts",
        "--- a/foo.ts",
        "+++ b/foo.ts",
        "@@ -1 +1 @@",
        "-a",
        "+b",
      ),
    );
  });

  test("rewrites mnemonic-prefixed paths into canonical a/ b/ form", () => {
    const input = patch(
      "diff --git i/foo.ts w/foo.ts",
      "--- i/foo.ts",
      "+++ w/foo.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    );
    expect(sanitizeGitPatchText(input)).toBe(
      patch(
        "diff --git a/foo.ts b/foo.ts",
        "--- a/foo.ts",
        "+++ b/foo.ts",
        "@@ -1 +1 @@",
        "-a",
        "+b",
      ),
    );
  });

  test("adds prefixes to a two-token noprefix rename and updates its file headers", () => {
    const input = patch(
      "diff --git old.ts new.ts",
      "rename from old.ts",
      "rename to new.ts",
      "--- old.ts",
      "+++ new.ts",
    );
    expect(sanitizeGitPatchText(input)).toBe(
      patch(
        "diff --git a/old.ts b/new.ts",
        "rename from old.ts",
        "rename to new.ts",
        "--- a/old.ts",
        "+++ b/new.ts",
      ),
    );
  });

  test("unquotes already-prefixed quoted paths into Pierre's unquoted form", () => {
    const input = patch(
      'diff --git "a/foo bar.ts" "b/foo bar.ts"',
      '--- "a/foo bar.ts"',
      '+++ "b/foo bar.ts"',
    );
    expect(sanitizeGitPatchText(input)).toBe(
      patch("diff --git a/foo bar.ts b/foo bar.ts", "--- a/foo bar.ts", "+++ b/foo bar.ts"),
    );
  });

  test("adds prefixes to quoted noprefix paths containing spaces", () => {
    const input = patch('diff --git "foo bar.ts" "foo bar.ts"', "--- foo bar.ts", "+++ foo bar.ts");
    expect(sanitizeGitPatchText(input)).toBe(
      patch("diff --git a/foo bar.ts b/foo bar.ts", "--- a/foo bar.ts", "+++ b/foo bar.ts"),
    );
  });

  // STAGE: check decoded paths separately from parser-safe patch text.
  test("decodes escaped backslashes in quoted paths instead of doubling them", () => {
    const input = patch(
      'diff --git "a/back\\\\slash.txt" "b/back\\\\slash.txt"',
      '--- "a/back\\\\slash.txt"',
      '+++ "b/back\\\\slash.txt"',
    );
    expect(sanitizeGitPatch(input).filePaths).toEqual([{ path: "back\\slash.txt" }]);
  });

  test("decodes octal UTF-8 escapes (core.quotePath) into real characters", () => {
    const input = patch(
      'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
      '--- "a/caf\\303\\251.txt"',
      '+++ "b/caf\\303\\251.txt"',
    );
    expect(sanitizeGitPatchText(input)).toBe(
      patch("diff --git a/café.txt b/café.txt", "--- a/café.txt", "+++ b/café.txt"),
    );
  });

  test("decodes escaped quotes and mixed raw multibyte characters", () => {
    const input = patch(
      'diff --git "a/say \\"hi\\" 你好.ts" "b/say \\"hi\\" 你好.ts"',
      '--- "a/say \\"hi\\" 你好.ts"',
      '+++ "b/say \\"hi\\" 你好.ts"',
    );
    expect(sanitizeGitPatch(input).filePaths).toEqual([{ path: 'say "hi" 你好.ts' }]);
  });

  test("line-hazard escapes stay visible text — a decoded newline would split the header", () => {
    const input = patch(
      'diff --git "a/foo\\nbar.txt" "b/foo\\nbar.txt"',
      '--- "a/foo\\nbar.txt"',
      '+++ "b/foo\\nbar.txt"',
    );
    // \n stays as the two-character escape, keeping every header single-line.
    expect(sanitizeGitPatchText(input)).toBe(
      patch(
        "diff --git a/foo\\nbar.txt b/foo\\nbar.txt",
        "--- a/foo\\nbar.txt",
        "+++ b/foo\\nbar.txt",
      ),
    );
  });

  test("decodes quoted rename metadata paths", () => {
    const input = patch(
      'diff --git "a/old\\\\p.txt" "b/new\\\\p.txt"',
      "similarity index 100%",
      'rename from "old\\\\p.txt"',
      'rename to "new\\\\p.txt"',
    );
    expect(sanitizeGitPatch(input).filePaths).toEqual([
      { path: "new\\p.txt", previousPath: "old\\p.txt" },
    ]);
  });

  test("never rewrites hunk-body lines that merely look like file headers", () => {
    const input = patch(
      "diff --git foo.ts foo.ts",
      "--- foo.ts",
      "+++ foo.ts",
      "@@ -1 +1 @@",
      "-diff --git x y",
      "+changed",
    );
    expect(sanitizeGitPatchText(input)).toBe(
      patch(
        "diff --git a/foo.ts b/foo.ts",
        "--- a/foo.ts",
        "+++ b/foo.ts",
        "@@ -1 +1 @@",
        // The deletion line is body content and must survive verbatim.
        "-diff --git x y",
        "+changed",
      ),
    );
  });

  test("preserves /dev/null file headers when prefixing a new file", () => {
    const input = patch(
      "diff --git new.ts new.ts",
      "--- /dev/null",
      "+++ new.ts",
      "@@ -0,0 +1 @@",
      "+a",
    );
    expect(sanitizeGitPatchText(input)).toBe(
      patch("diff --git a/new.ts b/new.ts", "--- /dev/null", "+++ b/new.ts", "@@ -0,0 +1 @@", "+a"),
    );
  });

  test("projects a combined patch to the first parent's view", () => {
    const input = patch(
      "diff --cc example.ts",
      "--- a/example.ts",
      "+++ b/example.ts",
      "@@@ -1,2 -1,2 +1,3 @@@",
      "  keep",
      "--before",
      "++after",
      "++another",
    );
    expect(sanitizeGitPatchText(input)).toBe(
      patch(
        "diff --git a/example.ts b/example.ts",
        "--- a/example.ts",
        "+++ b/example.ts",
        "@@ -1,2 +1,3 @@",
        " keep",
        "-before",
        "+after",
        "+another",
      ),
    );
  });

  test("normalizes every block in a multi-file patch independently", () => {
    const input = patch(
      "diff --git one.ts one.ts",
      "--- one.ts",
      "+++ one.ts",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "diff --git a/two.ts b/two.ts",
      "--- a/two.ts",
      "+++ b/two.ts",
      "@@ -1 +1 @@",
      "-p",
      "+q",
    );
    expect(sanitizeGitPatchText(input)).toBe(
      patch(
        "diff --git a/one.ts b/one.ts",
        "--- a/one.ts",
        "+++ b/one.ts",
        "@@ -1 +1 @@",
        "-x",
        "+y",
        "diff --git a/two.ts b/two.ts",
        "--- a/two.ts",
        "+++ b/two.ts",
        "@@ -1 +1 @@",
        "-p",
        "+q",
      ),
    );
  });
});
