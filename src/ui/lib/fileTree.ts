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
      /**
       * Every dir path this row REPRESENTS: the compressed prefixes plus the
       * final path (length 1 uncompressed). Collapse state matches ANY of
       * them — when entries shift a compression boundary, a fold made under
       * the old shape must survive — and expanding clears ALL of them, so no
       * stale prefix can resurrect the fold later.
       */
      chain: string[];
      /** ALL descendant items, in input order — visible or folded away. */
      items: T[];
      stats: TreeRowStats;
    };

interface DirNode<T extends TreeItem> {
  name: string;
  dirs: Map<string, DirNode<T>>;
  files: { name: string; item: T }[];
}

function sumStats<T extends TreeItem>(
  items: readonly T[],
  statsOf?: (item: T) => TreeRowStats | undefined,
): TreeRowStats {
  let additions = 0;
  let deletions = 0;
  if (statsOf) {
    for (const item of items) {
      const stats = statsOf(item);
      additions += stats?.additions ?? 0;
      deletions += stats?.deletions ?? 0;
    }
  }
  return { additions, deletions };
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
  },
): FileTreeRow<T>[] {
  const root: DirNode<T> = { name: "", dirs: new Map(), files: [] };
  for (const item of items) {
    const segments = item.path.split("/");
    let node = root;
    for (const segment of segments.slice(0, -1)) {
      let child = node.dirs.get(segment);
      if (!child) {
        child = { name: segment, dirs: new Map(), files: [] };
        node.dirs.set(segment, child);
      }
      node = child;
    }
    node.files.push({ name: segments[segments.length - 1]!, item });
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
      // chain; a sibling vanishing merges it).
      const chain = [path];
      while (dir.dirs.size === 1 && dir.files.length === 0) {
        dir = dir.dirs.values().next().value!;
        label = `${label}/${dir.name}`;
        path = `${path}/${dir.name}`;
        chain.push(path);
      }
      // Prefix-filter the ORIGINAL list: descendant items in stable input
      // order, independent of tree traversal (status entries are few).
      const descendants = items.filter((item) => item.path.startsWith(`${path}/`));
      const collapsed = options.expandedDirs
        ? !chain.some((prefix) => options.expandedDirs!.has(prefix))
        : chain.some((prefix) => options.collapsedDirs?.has(prefix) ?? false);
      rows.push({
        kind: "dir",
        path,
        label,
        depth,
        collapsed,
        chain,
        items: descendants,
        stats: sumStats(descendants, options.statsOf),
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

/** Row identity for selection restore and React keys. A file and a dir can
 *  briefly share a path (a dir replaced by a file mid-status), so the kind
 *  participates. */
export function fileRowKey(row: FileTreeRow<TreeItem>): string {
  return `${row.kind}:${row.path}`;
}
