import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { patchToDiffFiles, synthesizeAddedFilePatch } from "./diffs";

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

    const files = patchToDiffFiles(patch, "test");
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
    expect(patchToDiffFiles(patch, "test")).toHaveLength(1);
  });

  test("a newline in the filename cannot split the header lines", async () => {
    const evil = "evil\nname.txt";
    fs.writeFileSync(path.join(root, evil), "content\n");
    const patch = await synthesizeAddedFilePatch(root, evil);
    // Renders as the binary-style placeholder with the newline made visible —
    // never a header whose line count depends on the filename.
    expect(patch).toContain("Binary files");
    expect(patch).not.toContain("evil\nname");
    expect(patchToDiffFiles(patch, "test")).toHaveLength(1);
  });

  test("binary content becomes a binary placeholder", async () => {
    fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    const patch = await synthesizeAddedFilePatch(root, "bin.dat");
    expect(patch).toContain("Binary files /dev/null and b/bin.dat differ");
    const files = patchToDiffFiles(patch, "test");
    expect(files).toHaveLength(1);
  });
});
