import { describe, expect, test } from "bun:test";
import { buildFileTreeRows, fileRowKey, flatFileRows, type FileTreeRow } from "./fileTree";

const item = (path: string) => ({ path });
const NONE: ReadonlySet<string> = new Set();

/** Compact shape for order assertions: "dir src/ui" / "file src/ui/App.tsx@2". */
function sketch(rows: FileTreeRow<{ path: string }>[]) {
  return rows.map((row) => `${row.kind}:${row.kind === "dir" ? row.path : row.path}@${row.depth}`);
}

describe("buildFileTreeRows", () => {
  test("nests by directory: dirs first (alphabetical), then files in input order", () => {
    const rows = buildFileTreeRows(
      [item("zeta.txt"), item("src/b.ts"), item("src/a.ts"), item("README.md")],
      { collapsedDirs: NONE },
    );
    // Input order of files is PRESERVED per dir (the caller's sort decides).
    expect(sketch(rows)).toEqual([
      "dir:src@0",
      "file:src/b.ts@1",
      "file:src/a.ts@1",
      "file:zeta.txt@0",
      "file:README.md@0",
    ]);
    expect(rows[1]!.label).toBe("b.ts"); // basenames in tree mode
  });

  test("compresses single-child dir chains into one row, path = deepest dir", () => {
    const rows = buildFileTreeRows([item("a/b/c/deep.ts"), item("a/b/c/two.ts")], {
      collapsedDirs: NONE,
    });
    expect(rows[0]).toMatchObject({ kind: "dir", label: "a/b/c", path: "a/b/c", depth: 0 });
    expect(sketch(rows)).toEqual(["dir:a/b/c@0", "file:a/b/c/deep.ts@1", "file:a/b/c/two.ts@1"]);
  });

  test("a chain with its own file does NOT compress past it", () => {
    const rows = buildFileTreeRows([item("a/b/x.ts"), item("a/own.ts")], { collapsedDirs: NONE });
    expect(sketch(rows)).toEqual(["dir:a@0", "dir:a/b@1", "file:a/b/x.ts@2", "file:a/own.ts@1"]);
  });

  test("collapse hides descendants but the dir row still carries its items", () => {
    const rows = buildFileTreeRows(
      [item("src/ui/App.tsx"), item("src/core/git.ts"), item("root.md")],
      { collapsedDirs: new Set(["src"]) },
    );
    expect(sketch(rows)).toEqual(["dir:src@0", "file:root.md@0"]);
    const dir = rows[0]!;
    expect(dir.kind).toBe("dir");
    if (dir.kind === "dir") {
      expect(dir.collapsed).toBe(true);
      expect(dir.items.map((entry) => entry.path)).toEqual(["src/ui/App.tsx", "src/core/git.ts"]);
    }
  });

  test("prefix matching is segment-safe: src2 is not inside src", () => {
    const rows = buildFileTreeRows([item("src/a.ts"), item("src2/b.ts")], {
      collapsedDirs: new Set(["src"]),
    });
    const src = rows.find((row) => row.kind === "dir" && row.path === "src");
    if (src?.kind === "dir") {
      expect(src.items.map((entry) => entry.path)).toEqual(["src/a.ts"]);
    }
    expect(sketch(rows)).toEqual(["dir:src@0", "dir:src2@0", "file:src2/b.ts@1"]);
  });

  test("aggregates stats over descendants", () => {
    const stats = new Map([
      ["src/a.ts", { additions: 3, deletions: 1 }],
      ["src/deep/b.ts", { additions: 2, deletions: 0 }],
    ]);
    const rows = buildFileTreeRows([item("src/a.ts"), item("src/deep/b.ts")], {
      collapsedDirs: NONE,
      statsOf: (entry) => stats.get(entry.path),
    });
    const src = rows[0]!;
    if (src.kind === "dir") {
      expect(src.stats).toEqual({ additions: 5, deletions: 1 });
    }
    const deep = rows.find((row) => row.kind === "dir" && row.path === "src/deep");
    if (deep?.kind === "dir") {
      expect(deep.stats).toEqual({ additions: 2, deletions: 0 });
    }
  });

  test("collapse survives a compression boundary moving (the chain matches any prefix)", () => {
    // Collapse "a" while a/x.txt keeps the chain split…
    const before = buildFileTreeRows([item("a/x.txt"), item("a/b/c.txt")], {
      collapsedDirs: new Set(["a"]),
    });
    expect(sketch(before)).toEqual(["dir:a@0"]);

    // …then a/x.txt leaves and "a/b" compresses into one row: the fold made
    // under the old shape must still hold (its chain contains "a").
    const after = buildFileTreeRows([item("a/b/c.txt")], { collapsedDirs: new Set(["a"]) });
    expect(sketch(after)).toEqual(["dir:a/b@0"]);
    const dir = after[0]!;
    if (dir.kind === "dir") {
      expect(dir.collapsed).toBe(true);
      expect(dir.chain).toEqual(["a", "a/b"]);
    }
  });

  test("a file and a dir sharing a path get distinct row keys", () => {
    // Possible mid-refresh: dir replaced by a file (deleted a/b + untracked a).
    const rows = buildFileTreeRows([item("a/b"), item("a")], { collapsedDirs: NONE });
    const keys = rows.map(fileRowKey);
    expect(keys).toEqual(["dir:a", "file:a/b", "file:a"]);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("flatFileRows", () => {
  test("one depth-0 row per item, full path as label, input order", () => {
    const rows = flatFileRows([item("src/b.ts"), item("a.txt")]);
    expect(rows.map((row) => row.label)).toEqual(["src/b.ts", "a.txt"]);
    expect(rows.every((row) => row.kind === "file" && row.depth === 0)).toBe(true);
  });
});
