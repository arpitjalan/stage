import type { Branch, Commit, StashEntry, StatusEntry } from "../core/types";
import { fileRowKey, type FileTreeRow } from "./lib/fileTree";
import { clampIndex } from "../lib/list";
import { panelJumpDisplay, PANEL_ORDER, type PanelId } from "./keys";

/** What the files panel lists: file rows (flat mode) or a dir/file tree. */
export type FileRow = FileTreeRow<StatusEntry>;

/** Panels whose body is a selectable list — everything except Status. */
export type ListPanelId = Exclude<PanelId, "status">;

export const LIST_PANEL_ORDER = PANEL_ORDER.filter((id): id is ListPanelId => id !== "status");

/** The items each list panel holds — the registry's type backbone. */
export interface PanelItems {
  files: FileRow[];
  branches: Branch[];
  commits: Commit[];
  stash: StashEntry[];
  /** The whole-repo tree (clean files as synthetic "." entries). */
  explorer: FileRow[];
}

/** One selection index per list panel. */
export type PanelSelection = Record<ListPanelId, number>;

export const INITIAL_SELECTION: PanelSelection = {
  files: 0,
  branches: 0,
  commits: 0,
  stash: 0,
  explorer: 0,
};

interface PanelDef<Id extends ListPanelId> {
  title: string;
  /** Sidebar height share (Panel's flexGrow). */
  flexGrow: number;
  /** Placeholder for an empty list. */
  emptyText: string;
  /** Identity key: what "the same item" means across refreshes (selection restore). */
  itemKey: (item: PanelItems[Id][number]) => string;
  /** The text a `/` filter matches against. */
  filterText: (item: PanelItems[Id][number]) => string;
}

/**
 * The panel registry: every per-panel fact that is data, in one place.
 * Selection state, identity restore, jump badges, chrome, and callbacks all
 * derive from it. Adding a list panel still touches a few typed sites — each
 * a compile error if missed: PanelId + PANEL_ORDER (keys.ts), a PanelItems
 * field + PANEL_DEFS entry (here), the panelItems map + JSX in App.tsx, a row
 * renderer in SidePanels, a buildMainContent case, and its own KeyContext
 * rows if it has panel-specific actions.
 */
export const PANEL_DEFS: { [Id in ListPanelId]: PanelDef<Id> } = {
  files: {
    title: "Files",
    flexGrow: 4,
    emptyText: "working tree clean",
    // Kind participates: a dir and a file can briefly share a path. The key
    // is also stable across tree/flat toggles, so the selection survives.
    itemKey: fileRowKey,
    // Rows are FLAT whenever a filter is active (the shell builds them that
    // way), so dir rows never meet a query.
    filterText: (row) => row.path,
  },
  branches: {
    title: "Branches",
    flexGrow: 3,
    emptyText: "no branches",
    itemKey: (branch) => branch.name,
    filterText: (branch) => branch.name,
  },
  commits: {
    title: "Commits",
    flexGrow: 4,
    emptyText: "no commits yet",
    itemKey: (commit) => commit.hash,
    filterText: (commit) => `${commit.shortHash} ${commit.subject}`,
  },
  stash: {
    title: "Stash",
    flexGrow: 2,
    emptyText: "no stashes",
    itemKey: (stash) => stash.ref,
    filterText: (stash) => stash.summary,
  },
  explorer: {
    title: "Explorer",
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
 */
export function panelHotkey(id: PanelId): string | null {
  return panelJumpDisplay(PANEL_ORDER.indexOf(id));
}

/** One live `/` filter query per list panel ("" = none). */
export type PanelFilters = Record<ListPanelId, string>;

export const NO_FILTERS: PanelFilters = {
  files: "",
  branches: "",
  commits: "",
  stash: "",
  explorer: "",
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
