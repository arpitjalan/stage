import { describe, expect, test } from "bun:test";
import {
  allDirPaths,
  buildFileTreeRows,
  fileRowKey,
  flatFileRows,
  parentDirRow,
  type FileTreeRow,
} from "./fileTree";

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

describe("buildFileTreeRows expandedDirs (default-collapsed) mode", () => {
  test("everything starts folded; expanding reveals children (still folded)", () => {
    const items = [item("src/ui/App.tsx"), item("src/core/git.ts"), item("root.md")];
    const closed = buildFileTreeRows(items, { expandedDirs: new Set() });
    expect(sketch(closed)).toEqual(["dir:src@0", "file:root.md@0"]);

    const open = buildFileTreeRows(items, { expandedDirs: new Set(["src"]) });
    // src's children appear, themselves collapsed.
    expect(sketch(open)).toEqual(["dir:src@0", "dir:src/core@1", "dir:src/ui@1", "file:root.md@0"]);
  });

  test("expansion matches any chain path of a compressed row", () => {
    // a/b compresses; expanding via the SHALLOW prefix "a" opens the row.
    const items = [item("a/b/c.txt")];
    expect(sketch(buildFileTreeRows(items, { expandedDirs: new Set(["a"]) }))).toEqual([
      "dir:a/b@0",
      "file:a/b/c.txt@1",
    ]);
  });

  test("an expansion recorded over the WHOLE chain survives the chain splitting", () => {
    // src/components compresses; the caller expands ALL chain paths. When a
    // sibling file later splits the chain at src, both resulting dirs stay
    // open — recording only the deepest path would fold the subtree on a
    // routine refresh.
    const expanded = new Set(["src", "src/components"]);
    const before = buildFileTreeRows([item("src/components/Button.tsx")], {
      expandedDirs: expanded,
    });
    expect(sketch(before)).toEqual(["dir:src/components@0", "file:src/components/Button.tsx@1"]);

    const after = buildFileTreeRows([item("src/components/Button.tsx"), item("src/index.ts")], {
      expandedDirs: expanded,
    });
    expect(sketch(after)).toEqual([
      "dir:src@0",
      "dir:src/components@1",
      "file:src/components/Button.tsx@2",
      "file:src/index.ts@1",
    ]);
  });
});

describe("single-pass descendants match the prefix-filter spec (scale-pass equivalence)", () => {
  // The old algorithm's definition of a dir row's payload, kept as the oracle:
  // items = ORIGINAL-list prefix filter (stable input order), stats = the sum
  // over that filter. The accumulator rewrite must be byte-identical to it.
  const oracleItems = (all: readonly { path: string }[], dirPath: string) =>
    all.filter((entry) => entry.path.startsWith(`${dirPath}/`));

  // mulberry32 — deterministic, so a failure names its seed.
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (const seed of [1, 2, 3, 4, 5]) {
    test(`seed ${seed}: random tree, random folds, random grafts`, () => {
      const random = rng(seed);
      const pick = <V>(list: V[]) => list[Math.floor(random() * list.length)]!;
      const segments = ["src", "ui", "core", "a", "b", "deep", "src2", "x.ts", "mod"];
      const seen = new Set<string>();
      const items: { path: string }[] = [];
      for (let index = 0; index < 120; index += 1) {
        const depth = 1 + Math.floor(random() * 4);
        const path = Array.from({ length: depth }, () => pick(segments)).join("/");
        if (!seen.has(path)) {
          seen.add(path);
          items.push({ path });
        }
      }
      const dirPool = [...new Set(items.flatMap((entry) => ancestors(entry.path)))];
      const someDirs = () => new Set(dirPool.filter(() => random() < 0.3));
      const statsOf = (entry: { path: string }) =>
        entry.path.length % 3 === 0
          ? { additions: entry.path.length, deletions: entry.path.charCodeAt(0) }
          : undefined;

      const variants = [
        { collapsedDirs: someDirs(), statsOf },
        { expandedDirs: someDirs(), statsOf },
        { expandedDirs: someDirs(), extraDirs: someDirs(), statsOf },
      ];
      for (const options of variants) {
        for (const row of buildFileTreeRows(items, options)) {
          if (row.kind !== "dir") {
            continue;
          }
          const expected = oracleItems(items, row.path);
          expect(row.items).toEqual(expected);
          expect(row.stats).toEqual(
            expected.reduce(
              (sum, entry) => {
                const stats = statsOf(entry);
                sum.additions += stats?.additions ?? 0;
                sum.deletions += stats?.deletions ?? 0;
                return sum;
              },
              { additions: 0, deletions: 0 },
            ),
          );
        }
      }
    });
  }

  function ancestors(path: string): string[] {
    const parts = path.split("/");
    return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
  }
});

describe("flatFileRows", () => {
  test("one depth-0 row per item, full path as label, input order", () => {
    const rows = flatFileRows([item("src/b.ts"), item("a.txt")]);
    expect(rows.map((row) => row.label)).toEqual(["src/b.ts", "a.txt"]);
    expect(rows.every((row) => row.kind === "file" && row.depth === 0)).toBe(true);
  });
});

describe("extraDirs (the explorer's ignored layer)", () => {
  test("a grafted dir renders childless, stamped ignored, and folds like any dir", () => {
    const items = [item("src/app.ts")];
    const rows = buildFileTreeRows(items, {
      expandedDirs: new Set(["src"]),
      extraDirs: new Set(["node_modules"]),
    });
    expect(sketch(rows)).toEqual(["dir:node_modules@0", "dir:src@0", "file:src/app.ts@1"]);
    const grafted = rows.find((row) => row.kind === "dir" && row.path === "node_modules")!;
    expect(grafted.kind === "dir" && grafted.ignored).toBe(true);
    expect(grafted.kind === "dir" && grafted.collapsed).toBe(true);
    expect(grafted.kind === "dir" && grafted.items).toEqual([]);
    // Normal dirs stay unstamped.
    const src = rows.find((row) => row.kind === "dir" && row.path === "src")!;
    expect(src.kind === "dir" && src.ignored).toBeUndefined();
  });

  test("expanded grafted dirs show injected children; nested dirs graft again", () => {
    // The lazy-load cycle: children arrive as items + nested extraDirs.
    const items = [item("dist/bundle.js")];
    const rows = buildFileTreeRows(items, {
      expandedDirs: new Set(["dist"]),
      extraDirs: new Set(["dist", "dist/chunks"]),
    });
    expect(sketch(rows)).toEqual(["dir:dist@0", "dir:dist/chunks@1", "file:dist/bundle.js@1"]);
    const nested = rows.find((row) => row.kind === "dir" && row.path === "dist/chunks")!;
    expect(nested.kind === "dir" && nested.ignored).toBe(true);
    expect(nested.kind === "dir" && nested.collapsed).toBe(true);
  });

  test("a grafted dir already derived from items is stamped, not duplicated", () => {
    const items = [item("dist/kept.js")]; // a negation-kept file inside
    const rows = buildFileTreeRows(items, {
      expandedDirs: new Set(),
      extraDirs: new Set(["dist"]),
    });
    expect(sketch(rows)).toEqual(["dir:dist@0"]);
    expect(rows[0]!.kind === "dir" && rows[0]!.ignored).toBe(true);
  });
});

describe("extraDirs compression boundary (review-caught)", () => {
  test("a grafted dir with a single grafted subdir stays TWO rows", () => {
    // dist/ whose only loaded child is chunks/: compression would relabel
    // dist into "dist/chunks" whose contents can never lazy-load (the walk
    // keys on exact expanded paths) — the boundary must block it.
    const rows = buildFileTreeRows([], {
      expandedDirs: new Set(["dist"]),
      extraDirs: new Set(["dist", "dist/chunks"]),
    });
    expect(sketch(rows)).toEqual(["dir:dist@0", "dir:dist/chunks@1"]);
    const child = rows[1]!;
    expect(child.kind === "dir" && child.collapsed).toBe(true); // own expand step
    expect(child.kind === "dir" && child.ignored).toBe(true);
  });

  test("a normal single-child parent does not compress INTO a grafted dir", () => {
    // vendor/ (normal, no files) containing only grafted node_modules: the
    // graft keeps its own row so its expansion path stays exact.
    const rows = buildFileTreeRows([], {
      expandedDirs: new Set(["vendor"]),
      extraDirs: new Set(["vendor", "vendor/node_modules"]),
    });
    expect(sketch(rows)).toEqual(["dir:vendor@0", "dir:vendor/node_modules@1"]);
  });
});

describe("allDirPaths", () => {
  test("every level of every path, files excluded", () => {
    const dirs = allDirPaths([{ path: "src/ui/lib/scroll.ts" }, { path: "README.md" }]);
    expect([...dirs].sort()).toEqual(["src", "src/ui", "src/ui/lib"]);
  });

  test("extraDirs count as dirs themselves, ancestors included", () => {
    const dirs = allDirPaths([], ["dist/chunks"]);
    expect([...dirs].sort()).toEqual(["dist", "dist/chunks"]);
  });

  test("collapsing with it hides everything below the top level", () => {
    const items = [{ path: "src/ui/panel.ts" }, { path: "docs/notes.md" }];
    const rows = buildFileTreeRows(items, { collapsedDirs: allDirPaths(items) });
    // Compression is irrelevant here: a folded top-level dir emits one row and
    // no descendants, so what is left IS the top level.
    expect(rows.every((row) => row.depth === 0)).toBe(true);
    expect(rows.every((row) => row.kind === "dir")).toBe(true);
  });
});

describe("parentDirRow", () => {
  // The explorer's h: fold the dir you are INSIDE, from wherever the cursor is.
  const items = [item("src/ui/panel.ts"), item("src/app.ts"), item("README.md")];
  const rows = buildFileTreeRows(items, { collapsedDirs: NONE });

  test("a file's parent is the dir row that contains it", () => {
    // dir:src@0, dir:src/ui@1, file:src/ui/panel.ts@2, file:src/app.ts@1, file:README.md@0
    expect(sketch(rows)).toEqual([
      "dir:src@0",
      "dir:src/ui@1",
      "file:src/ui/panel.ts@2",
      "file:src/app.ts@1",
      "file:README.md@0",
    ]);
    expect(parentDirRow(rows, 2)?.row.path).toBe("src/ui");
    expect(parentDirRow(rows, 3)?.row.path).toBe("src"); // skips the deeper ui/
    expect(parentDirRow(rows, 1)?.index).toBe(0);
  });

  test("top-level rows have none", () => {
    expect(parentDirRow(rows, 0)).toBeNull();
    expect(parentDirRow(rows, 4)).toBeNull();
    expect(parentDirRow(rows, 99)).toBeNull();
  });

  test("compressed chains resolve to the single row that stands for them", () => {
    // a/b/c is ONE row: the parent of a file inside it is that row, not "a/b".
    const compressed = buildFileTreeRows([item("a/b/c/deep.ts")], { collapsedDirs: NONE });
    expect(parentDirRow(compressed, 1)?.row.path).toBe("a/b/c");
  });

  test("flat rows (a committed filter) have no parents at all", () => {
    const flat = flatFileRows(items);
    expect(flat.map((_, index) => parentDirRow(flat, index))).toEqual([null, null, null]);
  });
});
