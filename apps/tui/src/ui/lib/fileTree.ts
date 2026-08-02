/**
 * Pure file-tree building: paths → nested tree → the flat visible-row list a
 * list panel renders. Generic over the item type (the files panel feeds
 * StatusEntry; the future repo explorer will feed plain listings) — the only
 * requirement is a slash-separated `path`.
 *
 * Rows are DERIVED fresh from (items, collapsedDirs) every time: there is no
 * tree state to desync from a status refresh, and collapse is presentation
 * (a collapsed dir row still CARRIES its descendant items, so actions like
 * stage-directory and toggle-all see through the fold).
 */

export interface TreeItem {
  /** Slash-separated repo-relative path; never ends in "/". */
  path: string;
}

export interface TreeRowStats {
  additions: number;
  deletions: number;
}

export type FileTreeRow<T extends TreeItem> =
  | {
      kind: "file";
      /** The item's full path (row identity). */
      path: string;
      /** Display text: the basename in tree mode, the full path in flat mode. */
      label: string;
      depth: number;
      item: T;
    }
  | {
      kind: "dir";
      /** Full path of the deepest segment (compressed chains use the last). */
      path: string;
      /** Display text: the segment, or the compressed "a/b" chain. */
      label: string;
      depth: number;
      collapsed: boolean;
      /** A gitignored dir (grafted via extraDirs) — grey, lazy contents. */
      ignored?: boolean;
      /**
       * Every dir path this row REPRESENTS: the compressed prefixes plus the
       * final path (length 1 uncompressed). Collapse state matches ANY of
       * them — when entries shift a compression boundary, a fold made under
       * the old shape must survive — and expanding clears ALL of them, so no
       * stale prefix can resurrect the fold later.
       */
      chain: string[];
      /** ALL descendant items, in input order — visible or folded away.
       *  The builder's own accumulation array (not a copy): read-only for
       *  consumers, safe because each node emits at most one row. */
      items: T[];
      stats: TreeRowStats;
    };

interface DirNode<T extends TreeItem> {
  name: string;
  dirs: Map<string, DirNode<T>>;
  files: { name: string; item: T }[];
  /** ALL items below this node, appended at insertion — input order holds by
   *  construction (items are visited in input order). */
  descendants: T[];
  stats: TreeRowStats;
}

/**
 * Build the visible tree rows: directories first (alphabetical), then files
 * (input order — the caller's sort decides), depth-first. Single-child
 * directory chains with no files of their own compress into one "a/b" row.
 * Descendants of a collapsed dir emit no rows.
 */
export function buildFileTreeRows<T extends TreeItem>(
  items: readonly T[],
  options: {
    /** Default-EXPANDED mode: dirs in the set are folded (the files panel). */
    collapsedDirs?: ReadonlySet<string>;
    /**
     * Default-COLLAPSED mode: every dir is folded unless a chain path is in
     * the set (the explorer — a whole repo must open as its top level, both
     * for orientation and because expanding everything mounts every row).
     * Exactly one of collapsedDirs/expandedDirs applies; expandedDirs wins.
     */
    expandedDirs?: ReadonlySet<string>;
    statsOf?: (item: T) => TreeRowStats | undefined;
    /**
     * Dirs grafted into the tree WITHOUT derivable children (the explorer's
     * ignored layer: a fully-ignored dir is one listing entry whose contents
     * load lazily on expand, arriving as items + nested extraDirs). Rows for
     * these paths are stamped `ignored`.
     */
    extraDirs?: ReadonlySet<string>;
  },
): FileTreeRow<T>[] {
  const makeNode = (name: string): DirNode<T> => ({
    name,
    dirs: new Map(),
    files: [],
    descendants: [],
    stats: { additions: 0, deletions: 0 },
  });
  const root = makeNode("");
  // Single pass: each item lands on every ancestor's descendants/stats during
  // insertion — O(n·depth), replacing a per-dir-row scan of the whole item
  // list that turned quadratic on big trees (the explorer's full listing).
  for (const item of items) {
    const segments = item.path.split("/");
    const stats = options.statsOf?.(item);
    let node = root;
    for (const segment of segments.slice(0, -1)) {
      let child = node.dirs.get(segment);
      if (!child) {
        child = makeNode(segment);
        node.dirs.set(segment, child);
      }
      node = child;
      node.descendants.push(item);
      node.stats.additions += stats?.additions ?? 0;
      node.stats.deletions += stats?.deletions ?? 0;
    }
    node.files.push({ name: segments[segments.length - 1]!, item });
  }
  for (const dirPath of options.extraDirs ?? []) {
    let node = root;
    for (const segment of dirPath.split("/")) {
      let child = node.dirs.get(segment);
      if (!child) {
        child = makeNode(segment);
        node.dirs.set(segment, child);
      }
      node = child;
    }
  }

  const rows: FileTreeRow<T>[] = [];
  const emit = (node: DirNode<T>, nodePath: string, depth: number) => {
    const dirs = [...node.dirs.values()].sort((left, right) => left.name.localeCompare(right.name));
    for (let dir of dirs) {
      let label = dir.name;
      let path = nodePath === "" ? dir.name : `${nodePath}/${dir.name}`;
      // Compress a/b/c chains (each level: one subdir, no files) into one
      // row. `chain` records every prefix so collapse state survives the
      // boundary MOVING in either direction (a sibling appearing splits the
      // chain; a sibling vanishing merges it). Compression STOPS at a
      // grafted-dir boundary in either direction (review-caught HIGH): a
      // lazily-loaded ignored dir must keep its own row, or expanding it
      // relabels into its single child whose contents can never load — the
      // walk keys on exact expanded paths.
      const chain = [path];
      while (dir.dirs.size === 1 && dir.files.length === 0 && !options.extraDirs?.has(path)) {
        const next: DirNode<T> = dir.dirs.values().next().value!;
        const nextPath = `${path}/${next.name}`;
        if (options.extraDirs?.has(nextPath)) {
          break;
        }
        dir = next;
        label = `${label}/${next.name}`;
        path = nextPath;
        chain.push(path);
      }
      const collapsed = options.expandedDirs
        ? !chain.some((prefix) => options.expandedDirs!.has(prefix))
        : chain.some((prefix) => options.collapsedDirs?.has(prefix) ?? false);
      rows.push({
        kind: "dir",
        path,
        label,
        depth,
        collapsed,
        // The FINAL path decides: a compressed normal→ignored chain renders
        // whole-row grey, which is the honest reading of "this row's contents
        // are ignored".
        ignored: options.extraDirs?.has(path) || undefined,
        chain,
        // The deepest chain node's accumulation IS the compressed row's
        // descendant set (every prefix dir has exactly the same items — the
        // chain admits no siblings or own files).
        items: dir.descendants,
        stats: dir.stats,
      });
      if (!collapsed) {
        emit(dir, path, depth + 1);
      }
    }
    for (const file of node.files) {
      rows.push({ kind: "file", path: file.item.path, label: file.name, depth, item: file.item });
    }
  };
  emit(root, "", 0);
  return rows;
}

/** The flat presentation: one file row per item, full path as the label. */
export function flatFileRows<T extends TreeItem>(items: readonly T[]): FileTreeRow<T>[] {
  return items.map((item) => ({
    kind: "file",
    path: item.path,
    label: item.path,
    depth: 0,
    item,
  }));
}

/**
 * Every directory path in a corpus — what collapse-all/expand-all fold or
 * unfold (lazygit's `-`/`=`). EVERY level, not just the top: compression means
 * a row can stand for `a/b/c`, and expanding it must not leave `a/b` recorded
 * as folded from an earlier tree shape. `extraDirs` carries dirs that have no
 * item of their own (the explorer's lazily-read ignored dirs).
 */
export function allDirPaths(
  items: readonly TreeItem[],
  extraDirs: Iterable<string> = [],
): Set<string> {
  const dirs = new Set<string>();
  // Walks the separators instead of split+slice+join per level: that shape is
  // quadratic in DEPTH (it rebuilds every prefix from scratch), and this runs
  // over the whole repo inside one keypress.
  const addAncestors = (path: string, includeSelf: boolean) => {
    let cut = path.indexOf("/");
    while (cut >= 0) {
      dirs.add(path.slice(0, cut));
      cut = path.indexOf("/", cut + 1);
    }
    if (includeSelf && path !== "") {
      dirs.add(path);
    }
  };
  for (const item of items) {
    addAncestors(item.path, false);
  }
  for (const dir of extraDirs) {
    addAncestors(dir, true);
  }
  return dirs;
}

/**
 * The dir row that CONTAINS `index` — the nearest dir above it at a shallower
 * depth — with its own index, or null when the row sits at the top level.
 *
 * Read off the rendered rows rather than the path, deliberately: compression
 * means the parent of `src/ui/lib/scroll.ts` may be a single `src/ui/lib` row,
 * and a lazily-grafted ignored dir has no item to derive an ancestor from.
 * A parent found this way is EXPANDED by construction (its descendants are on
 * screen), which is what makes it safe to fold. Flat rows (a committed `/`
 * query) are all depth 0, so this correctly finds nothing there.
 */
export function parentDirRow<T extends TreeItem>(
  rows: readonly FileTreeRow<T>[],
  index: number,
): { index: number; row: Extract<FileTreeRow<T>, { kind: "dir" }> } | null {
  const start = rows[index];
  if (!start) {
    return null;
  }
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const row = rows[cursor]!;
    if (row.kind === "dir" && row.depth < start.depth) {
      return { index: cursor, row };
    }
  }
  return null;
}

/** Row identity for selection restore and React keys. A file and a dir can
 *  briefly share a path (a dir replaced by a file mid-status), so the kind
 *  participates. */
export function fileRowKey(row: FileTreeRow<TreeItem>): string {
  return `${row.kind}:${row.path}`;
}
