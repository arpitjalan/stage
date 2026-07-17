import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  listIgnoredDirChildren,
  listIgnoredEntries,
  listRepoFiles,
  listTreeFiles,
  readBlobAt,
  readStageBlob,
  readWorktreeFile,
} from "./blob";

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });
const write = (rel: string, content: string | Buffer) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-blob-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("listRepoFiles against real git", () => {
  test("tracked + staged + untracked, minus gitignored; deleted stays (index has it)", async () => {
    write("a.txt", "x\n");
    write("src/b.ts", "x\n");
    git("add -A");
    git('commit -qm "base"');
    write("untracked.md", "x\n");
    write("staged-new.ts", "x\n");
    git("add staged-new.ts");
    write(".gitignore", "ignored.log\n");
    write("ignored.log", "x\n");
    fs.rmSync(path.join(root, "a.txt")); // deleted from worktree, still cached

    const files = await listRepoFiles(root);
    expect(files).toContain("a.txt");
    expect(files).toContain("src/b.ts");
    expect(files).toContain("untracked.md");
    expect(files).toContain("staged-new.ts");
    expect(files).toContain(".gitignore");
    expect(files).not.toContain("ignored.log");
  });

  test("paths with spaces and unicode arrive literal (-z, no C-quoting)", async () => {
    write("with space.txt", "x\n");
    write("héllo/世界.md", "x\n");
    git("add -A");
    const files = await listRepoFiles(root);
    expect(files).toContain("with space.txt");
    expect(files).toContain("héllo/世界.md");
  });

  test("conflicted paths appear ONCE (--cached emits one row per index stage)", async () => {
    write("c.txt", "base\n");
    git("add -A");
    git('commit -qm "base"');
    git("checkout -qb side");
    write("c.txt", "theirs\n");
    git('commit -qam "side"');
    git("checkout -q main");
    write("c.txt", "ours\n");
    git('commit -qam "main"');
    try {
      git("merge side");
    } catch {
      // conflict expected
    }
    const files = await listRepoFiles(root);
    expect(files.filter((file) => file === "c.txt")).toEqual(["c.txt"]);
  });
});

describe("listTreeFiles against real git", () => {
  test("lists the tree AT the rev — later files absent, sinced-deleted present", async () => {
    write("old.txt", "x\n");
    write("sub/keep.ts", "x\n");
    git("add -A");
    git('commit -qm "first"');
    const first = git("rev-parse HEAD").trim();
    fs.rmSync(path.join(root, "old.txt"));
    write("later.txt", "x\n");
    git("add -A");
    git('commit -qm "second"');

    const atFirst = await listTreeFiles(root, first);
    expect(atFirst.sort()).toEqual(["old.txt", "sub/keep.ts"]);
    const atHead = await listTreeFiles(root, "HEAD");
    expect(atHead.sort()).toEqual(["later.txt", "sub/keep.ts"]);
    // Branch names are revs too; bad revs list empty (no stderr matching).
    expect((await listTreeFiles(root, "main")).sort()).toEqual(["later.txt", "sub/keep.ts"]);
    expect(await listTreeFiles(root, "no-such-rev")).toEqual([]);
  });
});

describe("readWorktreeFile", () => {
  test("text round-trips; empty files are text; unicode decodes", async () => {
    write("t.txt", "line one\nline two\n");
    write("empty.txt", "");
    write("uni.txt", "héllo 世界\n");
    expect(await readWorktreeFile(root, "t.txt")).toEqual({
      kind: "text",
      text: "line one\nline two\n",
      size: 18,
    });
    expect(await readWorktreeFile(root, "empty.txt")).toMatchObject({ kind: "text", text: "" });
    expect(await readWorktreeFile(root, "uni.txt")).toMatchObject({ text: "héllo 世界\n" });
  });

  test("a NUL in the first 8000 bytes reads as binary (git's heuristic)", async () => {
    write("bin.dat", Buffer.from([0x50, 0x4b, 0x00, 0x01, 0xff]));
    expect(await readWorktreeFile(root, "bin.dat")).toEqual({ kind: "binary", size: 5 });
    // NUL past the sniff window: NOT binary, same as git.
    write("late-nul.dat", Buffer.concat([Buffer.alloc(8000, 0x61), Buffer.from([0x00])]));
    expect(await readWorktreeFile(root, "late-nul.dat")).toMatchObject({ kind: "text" });
  });

  test("missing paths, directories, and oversized files are refused cleanly", async () => {
    write("dir/child.txt", "x\n");
    expect(await readWorktreeFile(root, "nope.txt")).toEqual({ kind: "missing" });
    expect(await readWorktreeFile(root, "dir")).toEqual({ kind: "missing" });
    write("big.txt", "0123456789\n");
    expect(await readWorktreeFile(root, "big.txt", 10)).toEqual({ kind: "too-large", size: 11 });
    // The cap is inclusive: a file EXACTLY at the limit reads.
    expect(await readWorktreeFile(root, "big.txt", 11)).toMatchObject({ kind: "text" });
  });

  test("escape attempts (absolute and .. paths) read as missing, never outside", async () => {
    expect(await readWorktreeFile(root, "/etc/hosts")).toEqual({ kind: "missing" });
    expect(await readWorktreeFile(root, "../outside.txt")).toEqual({ kind: "missing" });
    expect(await readWorktreeFile(root, "dir/../../outside.txt")).toEqual({ kind: "missing" });
  });

  test("a symlink reads as its target PATH — the blob git stores, never the target's content", async () => {
    write("target.txt", "target content\n");
    fs.symlinkSync("target.txt", path.join(root, "link.txt"));
    fs.symlinkSync("/nowhere/broken", path.join(root, "broken.txt"));
    git("add -A");
    git('commit -qm "links"');

    // Worktree and at-rev views AGREE (fs.readFile would have followed the
    // link and shown "target content\n" — or leaked a file outside the repo).
    expect(await readWorktreeFile(root, "link.txt")).toEqual({
      kind: "text",
      text: "target.txt",
      size: 10,
    });
    expect(await readBlobAt(root, "HEAD", "link.txt")).toMatchObject({ text: "target.txt" });
    // Broken links still show their target path, same as git.
    expect(await readWorktreeFile(root, "broken.txt")).toMatchObject({
      text: "/nowhere/broken",
    });
  });

  test("invalid UTF-8 without NULs decodes lossily instead of throwing", async () => {
    write("latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); // "café\n" in latin-1
    const read = await readWorktreeFile(root, "latin1.txt");
    expect(read.kind).toBe("text");
    if (read.kind === "text") {
      expect(read.text).toBe("caf�\n");
    }
  });
});

describe("readBlobAt against real git", () => {
  test("reads the content AT the rev, not the worktree", async () => {
    write("f.txt", "committed\n");
    git("add -A");
    git('commit -qm "base"');
    write("f.txt", "edited since\n");
    expect(await readBlobAt(root, "HEAD", "f.txt")).toMatchObject({ text: "committed\n" });
    // Also addressable by sha and by branch name.
    const sha = git("rev-parse HEAD").trim();
    expect(await readBlobAt(root, sha, "f.txt")).toMatchObject({ text: "committed\n" });
    expect(await readBlobAt(root, "main", "f.txt")).toMatchObject({ text: "committed\n" });
  });

  test("absent path, bad rev, and directory specs all read as missing", async () => {
    write("f.txt", "x\n");
    write("sub/g.txt", "x\n");
    git("add -A");
    git('commit -qm "base"');
    expect(await readBlobAt(root, "HEAD", "nope.txt")).toEqual({ kind: "missing" });
    expect(await readBlobAt(root, "no-such-branch", "f.txt")).toEqual({ kind: "missing" });
    // A tree spec has a size but no blob content.
    expect(await readBlobAt(root, "HEAD", "sub")).toEqual({ kind: "missing" });
  });

  test("binary blobs and the size guard work at a rev too", async () => {
    write("bin.dat", Buffer.from([0x00, 0x01]));
    write("big.txt", "0123456789\n");
    git("add -A");
    git('commit -qm "base"');
    expect(await readBlobAt(root, "HEAD", "bin.dat")).toEqual({ kind: "binary", size: 2 });
    expect(await readBlobAt(root, "HEAD", "big.txt", 10)).toEqual({
      kind: "too-large",
      size: 11,
    });
    // Inclusive cap on the cat-file path too.
    expect(await readBlobAt(root, "HEAD", "big.txt", 11)).toMatchObject({ kind: "text" });
  });

  test("non-UTF-8 blob BYTES survive the rev path (runGitBytes must not decode)", async () => {
    // "café\n" in latin-1: invalid UTF-8, no NUL. A regression that routed
    // blob content through a text decode would mangle the bytes BEFORE the
    // lossy display decode — the two are distinguishable by the exact size.
    write("latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    git("add -A");
    git('commit -qm "latin1"');
    const read = await readBlobAt(root, "HEAD", "latin1.txt");
    expect(read).toEqual({ kind: "text", text: "caf�\n", size: 5 });
  });

  test("annotated tags peel to their commit (REF:path from a tags panel)", async () => {
    write("f.txt", "tagged\n");
    git("add -A");
    git('commit -qm "base"');
    git('tag -a v1 -m "release"');
    write("f.txt", "moved on\n");
    git('commit -qam "next"');
    expect(await readBlobAt(root, "v1", "f.txt")).toMatchObject({ text: "tagged\n" });
  });
});

describe("readStageBlob against a real conflict", () => {
  test("stages 1/2/3 hold base/ours/theirs; non-conflicted paths have no stages", async () => {
    write("c.txt", "base\n");
    write("clean.txt", "clean\n");
    git("add -A");
    git('commit -qm "base"');
    git("checkout -qb side");
    write("c.txt", "theirs\n");
    git('commit -qam "side"');
    git("checkout -q main");
    write("c.txt", "ours\n");
    git('commit -qam "main"');
    try {
      git("merge side");
    } catch {
      // conflict expected
    }

    expect(await readStageBlob(root, 1, "c.txt")).toMatchObject({ text: "base\n" });
    expect(await readStageBlob(root, 2, "c.txt")).toMatchObject({ text: "ours\n" });
    expect(await readStageBlob(root, 3, "c.txt")).toMatchObject({ text: "theirs\n" });
    expect(await readStageBlob(root, 2, "clean.txt")).toEqual({ kind: "missing" });
  });

  test("add/add conflict: stage 1 (base) legitimately missing, 2/3 present", async () => {
    write("seed.txt", "seed\n");
    git("add -A");
    git('commit -qm "seed"');
    git("checkout -qb side");
    write("new.txt", "theirs\n");
    git("add -A");
    git('commit -qm "side adds"');
    git("checkout -q main");
    write("new.txt", "ours\n");
    git("add -A");
    git('commit -qm "main adds"');
    try {
      git("merge side");
    } catch {
      // conflict expected
    }
    expect(await readStageBlob(root, 1, "new.txt")).toEqual({ kind: "missing" });
    expect(await readStageBlob(root, 2, "new.txt")).toMatchObject({ text: "ours\n" });
    expect(await readStageBlob(root, 3, "new.txt")).toMatchObject({ text: "theirs\n" });
  });
});

describe("listIgnoredEntries against real git", () => {
  test("fully-ignored dirs collapse; negated dirs and plain files list individually", async () => {
    fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n.env\nbuild/*\n!build/keep.js\n");
    fs.mkdirSync(path.join(root, "dist/deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "dist/a.js"), "a\n");
    fs.writeFileSync(path.join(root, "dist/deep/b.js"), "b\n");
    fs.writeFileSync(path.join(root, ".env"), "SECRET=1\n");
    fs.mkdirSync(path.join(root, "build"));
    fs.writeFileSync(path.join(root, "build/out.js"), "o\n");
    fs.writeFileSync(path.join(root, "build/keep.js"), "k\n");
    git("add .gitignore");
    git("commit -qm ignore");

    const { dirs, files } = await listIgnoredEntries(root);
    expect(dirs).toEqual(["dist"]); // collapsed to ONE entry, contents unlisted
    expect(files).toContain(".env");
    expect(files).toContain("build/out.js"); // negation keeps build/ uncollapsed
    expect(files).not.toContain("build/keep.js"); // the kept file is NOT ignored
    expect(files).not.toContain("dist/a.js"); // laziness: contents never listed
  });

  test("a tracked (force-added) file inside an ignored dir is never listed", async () => {
    fs.writeFileSync(path.join(root, ".gitignore"), "vendor/\n");
    fs.mkdirSync(path.join(root, "vendor"));
    fs.writeFileSync(path.join(root, "vendor/lib.js"), "l\n");
    git("add .gitignore");
    git("add -f vendor/lib.js");
    git("commit -qm vendored");

    const { dirs, files } = await listIgnoredEntries(root);
    // vendor/ is not FULLY ignored (a tracked file lives there), so no
    // collapsed dir entry; and the tracked file itself is not an "other".
    expect(dirs).not.toContain("vendor");
    expect(files.every((file) => !file.startsWith("vendor/lib"))).toBe(true);
  });

  test("listIgnoredDirChildren reads one level, sorted, dirs split from files", async () => {
    fs.mkdirSync(path.join(root, "dist/deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "dist/z.js"), "z\n");
    fs.writeFileSync(path.join(root, "dist/a.js"), "a\n");

    const children = await listIgnoredDirChildren(root, "dist");
    expect(children.dirs).toEqual(["dist/deep"]);
    expect(children.files).toEqual(["dist/a.js", "dist/z.js"]);
    // One level only: deep's contents wait for their own expand.
    expect(await listIgnoredDirChildren(root, "missing-dir")).toEqual({ dirs: [], files: [] });
  });
});
