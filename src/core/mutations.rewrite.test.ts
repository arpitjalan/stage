/**
 * rewriteWorktreeFile's decline contract: it must return false (and touch
 * nothing) for every input the resolve mode's picks depend on it refusing —
 * vanished files, mutate-declines, path escapes, and lossy-decode files
 * whose rewrite would corrupt bytes far from the mutated region.
 */

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rewriteWorktreeFile } from "./mutations";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "chunk-rewrite-"));
}

describe("rewriteWorktreeFile", () => {
  test("writes the mutated text and reports true", async () => {
    const root = tempDir();
    fs.writeFileSync(path.join(root, "f.txt"), "old\n");
    expect(await rewriteWorktreeFile(root, "f.txt", () => "new\n")).toBe(true);
    expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toBe("new\n");
  });

  test("a mutate decline (null) leaves the file untouched", async () => {
    const root = tempDir();
    fs.writeFileSync(path.join(root, "f.txt"), "keep\n");
    expect(await rewriteWorktreeFile(root, "f.txt", () => null)).toBe(false);
    expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toBe("keep\n");
  });

  test("a vanished file declines instead of throwing ENOENT", async () => {
    const root = tempDir();
    expect(await rewriteWorktreeFile(root, "gone.txt", () => "x\n")).toBe(false);
  });

  test("path escapes decline without touching the filesystem", async () => {
    const root = tempDir();
    expect(await rewriteWorktreeFile(root, "../escape.txt", () => "x\n")).toBe(false);
    expect(await rewriteWorktreeFile(root, "/abs.txt", () => "x\n")).toBe(false);
  });

  test("a lossy-decode (non-UTF-8) file declines — bytes stay exact", async () => {
    const root = tempDir();
    const latin1 = Buffer.concat([Buffer.from("caf"), Buffer.from([0xe9]), Buffer.from("\nx\n")]);
    fs.writeFileSync(path.join(root, "l.txt"), latin1);
    expect(await rewriteWorktreeFile(root, "l.txt", (text) => text.replace("x", "y"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "l.txt")).equals(latin1)).toBe(true);
  });
});
