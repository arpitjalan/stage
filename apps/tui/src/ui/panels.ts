import type {
  Branch,
  Commit,
  StashEntry,
  StatusEntry,
  Submodule,
  Tag,
  Worktree,
} from "../core/types";
import type { GrepHit } from "../search/fffClient";
import { fileRowKey, type FileTreeRow } from "./lib/fileTree";
import { remoteBranchFullName, type RemoteRow } from "./lib/remoteRows";
import type { ReflogRow } from "./lib/reflogRows";
import { clampIndex } from "../lib/list";
import { ALL_PANELS, panelJumpDisplay, PANEL_ORDER, slotOf, type PanelId } from "./keys";

/**
 * The two WINDOWS. Each replaces the sidebar wholesale, so a window is not a
 * panel: the git window holds the five jump-digit slots (PANEL_ORDER), the
 * explorer window holds its slot's two tabs (Explorer · Search, PANEL_TABS).
 * Both of the explorer window's keys reach it — E on the tree, <c-g> on grep —
 * so the strip names the WINDOW and its tab strip names the halves.
 */
export type WindowId = "git" | "explorer";

// Names only, no keys. Git never had one to show — the digits it used to
// advertise address a PANEL, and every one of them is already printed on a jump
// badge two rows below — which made the row read as "<window> <key that reaches
// it>" while saying something else. Once the two entries are a switch you can
// see and click, the explorer's key is the help modal's business.
export const WINDOW_DEFS: Array<{ id: WindowId; title: string }> = [
  { id: "git", title: "Git" },
  { id: "explorer", title: "Explorer" },
];

/** What the files panel lists: file rows (flat mode) or a dir/file tree. */
export type FileRow = FileTreeRow<StatusEntry>;

/** Panels whose body is a selectable list — everything except Status. */
export type ListPanelId = Exclude<PanelId, "status">;

// From ALL_PANELS, not PANEL_ORDER: filtering and selection restore must cover
// tabbed panels too, and PANEL_ORDER holds only the jump slots.
export const LIST_PANEL_ORDER = ALL_PANELS.filter((id): id is ListPanelId => id !== "status");

/** The items each list panel holds — the registry's type backbone. */
export interface PanelItems {
  files: FileRow[];
  worktrees: Worktree[];
  /** The current root's `.gitmodules` entries (the files slot's third tab). */
  submodules: Submodule[];
  branches: Branch[];
  remotes: RemoteRow[];
  tags: Tag[];
  commits: Commit[];
  /** HEAD's reflog as a browsable log (the commits slot's second tab). */
  reflog: ReflogRow[];
  stash: StashEntry[];
  /** The whole-repo tree (clean files as synthetic "." entries). */
  explorer: FileRow[];
  /** Live grep hits — the panel's `/` input is the query. */
  search: GrepHit[];
}

/** One selection index per list panel. */
export type PanelSelection = Record<ListPanelId, number>;

export const INITIAL_SELECTION: PanelSelection = {
  files: 0,
  worktrees: 0,
  submodules: 0,
  branches: 0,
  remotes: 0,
  tags: 0,
  commits: 0,
  reflog: 0,
  stash: 0,
  explorer: 0,
  search: 0,
};

/** Range-select anchors (lazygit's v / shift+j): null = no active range.
 *  The RANGE is derived — anchor..cursor — so plain j/k extends it (sticky). */
export type RangeAnchors = Record<ListPanelId, number | null>;

export const NO_RANGE_ANCHORS: RangeAnchors = {
  files: null,
  worktrees: null,
  submodules: null,
  branches: null,
  remotes: null,
  tags: null,
  commits: null,
  reflog: null,
  stash: null,
  explorer: null,
  search: null,
};

interface PanelDef<Id extends ListPanelId> {
  title: string;
  /** Sidebar height share (Panel's flexGrow). */
  flexGrow: number;
  /** Placeholder for an empty list. */
  emptyText: string;
  /** Panels with range-aware verbs allow v/shift+j range selection; the rest
   *  refuse — a highlighted span no verb consumes would be a lie. */
  rangeSelect: boolean;
  /** Identity key: what "the same item" means across refreshes (selection restore). */
  itemKey: (item: PanelItems[Id][number]) => string;
  /** The text a `/` filter matches against. */
  filterText: (item: PanelItems[Id][number]) => string;
  /** What `y` copies for a row; absent = no registry yank (commits keeps its
   *  bespoke sha/range yank, which shadows list.yank by dispatch order). */
  yankText?: (item: PanelItems[Id][number]) => string;
  /** Mount only the viewport∪cursor row windows (lib/listWindow). Opt-in for
   *  lists that can grow large: the explorer (repo-sized), files (a dirty tree
   *  runs to hundreds of rows) and commits (capped at 300). Mounting every row
   *  costs CPU per mounted row on scroll, so the big lists window; the small
   *  panels (branches/stash/…) skip the machinery. Static per panel — the branch
   *  is chosen at mount, so a runtime flip would remount. */
  windowed?: boolean;
}

/**
 * The panel registry: every per-panel fact that is data, in one place.
 * Selection state, identity restore, jump badges, chrome, and callbacks all
 * derive from it. Adding a list panel still touches a few typed sites — each
 * a compile error if missed: PanelId + ALL_PANELS (keys.ts), a PanelItems
 * field + PANEL_DEFS entry (here), the panelItems map + JSX in App.tsx, a row
 * renderer in SidePanels, a buildMainContent case, and its own KeyContext
 * rows if it has panel-specific actions.
 *
 * A panel is reachable by a jump digit only if it is in PANEL_ORDER; otherwise
 * it is someone's tab (PANEL_TABS) and shares that slot's digit. Anything
 * iterating "every panel" must use ALL_PANELS — PANEL_ORDER omits tabs.
 */
export const PANEL_DEFS: { [Id in ListPanelId]: PanelDef<Id> } = {
  files: {
    title: "Files",
    yankText: (row) => row.path,
    rangeSelect: true,
    flexGrow: 4,
    // A dirty tree can run to hundreds of rows; scroll cost tracks mounted
    // rows, so window it like the explorer (tree and flat modes both).
    windowed: true,
    emptyText: "working tree clean",
    // Kind participates: a dir and a file can briefly share a path. The key
    // is also stable across tree/flat toggles, so the selection survives.
    itemKey: fileRowKey,
    // Rows are FLAT whenever a filter is active (the shell builds them that
    // way), so dir rows never meet a query.
    filterText: (row) => row.path,
  },
  worktrees: {
    title: "Worktrees",
    yankText: (worktree) => worktree.path,
    rangeSelect: false,
    // Shares the files slot as a tab: equal shares keep the swap invisible.
    flexGrow: 4,
    // Effectively dead (the main worktree always exists; a filter empty-state
    // shows "no matches" instead) — kept truthful anyway.
    emptyText: "no worktrees",
    // Paths are unique (git refuses duplicates); names may collide (basename).
    itemKey: (worktree) => worktree.path,
    filterText: (worktree) => `${worktree.name} ${worktree.branch ?? ""}`,
  },
  submodules: {
    title: "Submodules",
    yankText: (submodule) => submodule.name,
    rangeSelect: false,
    // Shares the files slot as a tab: equal shares keep the swap invisible.
    flexGrow: 4,
    emptyText: "no submodules",
    // The section name is git's own unique key for a submodule.
    itemKey: (submodule) => submodule.name,
    filterText: (submodule) => `${submodule.name} ${submodule.path}`,
  },
  branches: {
    title: "Branches",
    yankText: (branch) => branch.name,
    rangeSelect: true,
    flexGrow: 3,
    emptyText: "no branches",
    // The detached stand-in has no ref name to key by, and its label moves per
    // commit mid-rebase. A NUL-prefixed constant cannot collide with a real ref
    // (detached AT tag v1.0 while a BRANCH v1.0 exists would otherwise give two
    // rows the same key) and holds the selection still while the label changes.
    itemKey: (branch) => (branch.detached ? "\0detached" : branch.name),
    filterText: (branch) => branch.name,
  },
  remotes: {
    title: "Remotes",
    yankText: (row) => (row.kind === "remote" ? row.remote.name : remoteBranchFullName(row.branch)),
    rangeSelect: false,
    // Shares the branches slot as a tab (see tags below): equal shares keep
    // the tab swap invisible.
    flexGrow: 3,
    emptyText: "no remotes — n adds one",
    // NUL-prefixed remote keys cannot collide with branch keys ("origin/main"):
    // ref names never contain NUL. Same trick as the detached stand-in.
    itemKey: (row) =>
      row.kind === "remote" ? `\0remote\0${row.remote.name}` : remoteBranchFullName(row.branch),
    // Branch rows match on the FULL name so "origin" narrows to a remote's
    // branches instead of hiding them under their filtered-out header.
    filterText: (row) =>
      row.kind === "remote" ? row.remote.name : remoteBranchFullName(row.branch),
  },
  tags: {
    title: "Tags",
    yankText: (tag) => tag.name,
    rangeSelect: false,
    // Shares the branches slot as a tab, so only one of the two is ever
    // measured; keeping the shares equal makes the swap invisible.
    flexGrow: 3,
    emptyText: "no tags",
    itemKey: (tag) => tag.name,
    filterText: (tag) => tag.name,
  },
  commits: {
    title: "Commits",
    rangeSelect: true,
    flexGrow: 4,
    // Up to 300 rows (the log cap); window it so deep scrolls don't mount
    // every row.
    windowed: true,
    emptyText: "no commits yet",
    itemKey: (commit) => commit.hash,
    filterText: (commit) => `${commit.shortHash} ${commit.subject}`,
    // <c-o> = lazygit's "copy commit hash to clipboard". It only became
    // reachable here once the attribute menu moved off this key onto `y`
    // (lazygit's split), so before that there was nothing for it to copy.
    yankText: (commit) => commit.hash,
  },
  reflog: {
    title: "Reflog",
    yankText: (row) => row.sha,
    rangeSelect: false,
    // Shares the commits slot as a tab: equal shares keep the swap invisible.
    flexGrow: 4,
    // Windowed like commits — the reflog is capped at 500 rows (loadReflog).
    windowed: true,
    emptyText: "no reflog entries",
    itemKey: (row) => row.key,
    filterText: (row) => `${row.shortHash} ${row.subject} ${row.message}`,
  },
  stash: {
    title: "Stash",
    yankText: (stash) => stash.ref,
    rangeSelect: true,
    flexGrow: 2,
    emptyText: "no stashes",
    itemKey: (stash) => stash.ref,
    filterText: (stash) => stash.summary,
  },
  search: {
    title: "Search",
    yankText: (hit) => `${hit.path}:${hit.line}`,
    rangeSelect: false,
    // Rendered alone like the explorer; flexGrow moot.
    flexGrow: 1,
    // The `/` input is the QUERY, so an empty panel means "no query yet" or
    // honest engine absence — App overrides emptyText live for those.
    emptyText: "press / and type to grep",
    itemKey: (hit) => `${hit.path}:${hit.line}`,
    // Never consulted: visibleItems always bypasses search narrowing (the
    // rows ARE the results of the query).
    filterText: (hit) => hit.path,
  },
  explorer: {
    title: "Explorer",
    yankText: (row) => row.path,
    rangeSelect: false,
    // The one repo-sized list: expanding node_modules must not mount
    // thousands of React rows.
    windowed: true,
    // Rendered alone (the sidebar swaps wholesale), so flexGrow is moot —
    // it fills whatever height it gets.
    flexGrow: 1,
    emptyText: "no files",
    itemKey: fileRowKey,
    filterText: (row) => row.path,
  },
};

/**
 * The panel's jump-key badge, read from the live global.jump binding (so a
 * config override changes the badge along with the key); null = no badge.
 * Resolved through the SLOT, so every tab sharing one advertises its digit.
 */
export function panelHotkey(id: PanelId): string | null {
  return panelJumpDisplay(PANEL_ORDER.indexOf(slotOf(id)));
}

/** One live `/` filter query per list panel ("" = none). */
export type PanelFilters = Record<ListPanelId, string>;

export const NO_FILTERS: PanelFilters = {
  files: "",
  worktrees: "",
  submodules: "",
  branches: "",
  remotes: "",
  tags: "",
  commits: "",
  reflog: "",
  stash: "",
  explorer: "",
  search: "",
};

/**
 * Narrow every panel's items to its filter query (case-insensitive substring
 * over the registry's filterText). Panels with an empty query keep their
 * original array identity, so memoized panels skip re-renders.
 */
export function filterPanelItems(items: PanelItems, filters: PanelFilters): PanelItems {
  const visible = { ...items };
  for (const id of LIST_PANEL_ORDER) {
    const query = filters[id].trim().toLowerCase();
    if (query === "") {
      continue;
    }
    const filterText = PANEL_DEFS[id].filterText as (item: unknown) => string;
    visible[id] = (items[id] as unknown[]).filter((item) =>
      filterText(item).toLowerCase().includes(query),
    ) as never;
  }
  return visible;
}

/**
 * After a refresh reshuffles the lists, keep the same ITEM selected in every
 * panel (by the registry's identity key), falling back to clamping when the
 * item disappeared. Returns `current` untouched when nothing moved, so React
 * state updates can bail out.
 */
/**
 * The anchor's twin of restoreSelection, and load-bearing for safety: the
 * CURSOR is remapped by item identity on every refresh, so an index-frozen
 * anchor would silently swing the highlighted span onto items the user never
 * selected — and a range DISCARD on that drifted span is unrecoverable. The
 * anchor follows its item; an anchor whose item vanished drops the range
 * (null) rather than guessing.
 */
export function restoreRangeAnchors(
  current: RangeAnchors,
  previous: PanelItems,
  next: PanelItems,
): RangeAnchors {
  const result = { ...current };
  let changed = false;
  for (const id of LIST_PANEL_ORDER) {
    const anchor = current[id];
    if (anchor === null) {
      continue;
    }
    const itemKey = PANEL_DEFS[id].itemKey as (item: unknown) => string;
    const previousItem = previous[id][anchor];
    const found =
      previousItem === undefined
        ? -1
        : next[id].findIndex((item) => itemKey(item) === itemKey(previousItem));
    const index = found >= 0 ? found : null;
    if (index !== anchor) {
      result[id] = index;
      changed = true;
    }
  }
  return changed ? result : current;
}

export function restoreSelection(
  current: PanelSelection,
  previous: PanelItems,
  next: PanelItems,
): PanelSelection {
  const result = { ...current };
  let changed = false;
  for (const id of LIST_PANEL_ORDER) {
    const itemKey = PANEL_DEFS[id].itemKey as (item: unknown) => string;
    const previousItem = previous[id][current[id]];
    const found =
      previousItem === undefined
        ? -1
        : next[id].findIndex((item) => itemKey(item) === itemKey(previousItem));
    const index = found >= 0 ? found : clampIndex(current[id], next[id].length);
    if (index !== current[id]) {
      result[id] = index;
      changed = true;
    }
  }
  return changed ? result : current;
}
