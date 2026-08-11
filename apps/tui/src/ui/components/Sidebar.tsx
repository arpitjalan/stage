import type { GithubPullRequest } from "../../core/github";
import type { RebaseStop } from "../../core/repo";
import type { statusCounts } from "../../core/status";
import type { FileStats, RepoActivity, StatusModel, Worktree } from "../../core/types";
import { slotOf, type FocusArea, type PanelId } from "../keys";
import {
  panelHotkey,
  PANEL_DEFS,
  type ListPanelId,
  type PanelFilters,
  type PanelItems,
  type WindowId,
} from "../panels";
import type { StageTheme } from "../theme";
import { PaneErrorBoundary } from "./ErrorBoundary";
import {
  BranchesPanel,
  CommitsPanel,
  ExplorerPanel,
  FilesPanel,
  ReflogPanel,
  RemotesPanel,
  SearchPanel,
  StashPanel,
  StatusPanel,
  SubmodulesPanel,
  TagsPanel,
  WorktreesPanel,
} from "./SidePanels";
import { WindowStrip } from "./WindowStrip";

interface SlotTab {
  title: string;
  active: boolean;
}

/**
 * The whole sidebar: one of three WINDOWS (git panels / explorer / search)
 * swapped in WHOLESALE (VS Code's activity-bar model), inside one error
 * boundary — the five git panels share the registry-driven ListPanel, so
 * crashes are near-certain to be correlated; resetKey changes on every data
 * refresh or filter edit, so r retries. Presentation-only: every behavior
 * arrives as a handler prop.
 *
 * The window strip sits OUTSIDE that boundary, for the Footer's reason: it is
 * the way out of a crashed sidebar, so it must survive one.
 */
export function Sidebar({
  group,
  onSelectWindow,
  explorerTab,
  explorerSlotTabs,
  tabCallbacks,
  width,
  solo,
  expandSlot,
  expandWeight,
  theme,
  resetKey,
  focus,
  items,
  selection,
  filters,
  filterEditing,
  onFilterInput,
  rangeOf,
  panelCallbacks,
  onExplorerSelect,
  onFilesSelect,
  onRemotesSelect,
  searchEmptyText,
  explorerStats,
  reviewCounts,
  explorerTitle,
  filesNote,
  explorerLoading,
  status,
  activity,
  rebaseStop,
  counts,
  worktrees,
  prMap,
  filesTab,
  branchesTab,
  commitsTab,
  filesSlotTabs,
  branchSlotTabs,
  commitsSlotTabs,
  commitsTitle,
  commitsCopied,
  commitsMarkedBase,
  graphEnabled,
}: {
  group: WindowId;
  /** Strip clicks: switch windows (each entry resumes what it last showed). */
  onSelectWindow: (id: WindowId) => void;
  /** Which tab the explorer window shows, and its strip (activeTabOf). */
  explorerTab: PanelId;
  explorerSlotTabs: SlotTab[] | undefined;
  /** Tab-strip clicks, keyed by the SLOT the strip belongs to. */
  tabCallbacks: Record<PanelId, (index: number) => void>;
  width: number;
  /** Screen mode's grown sidebar: render only this panel's SLOT (null = the
   *  stack). Never "main" — a grown main pane hides the sidebar instead. */
  solo: PanelId | null;
  /** The slot whose height share is multiplied by `expandWeight`; null = the
   *  feature is off and every panel keeps its registry share. */
  expandSlot: PanelId | null;
  expandWeight: number;
  theme: StageTheme;
  resetKey: unknown;
  focus: FocusArea;
  items: PanelItems;
  selection: Record<ListPanelId, number>;
  filters: PanelFilters;
  filterEditing: ListPanelId | null;
  onFilterInput: Record<ListPanelId, (value: string) => void>;
  rangeOf: (panel: ListPanelId) => { start: number; end: number } | null;
  panelCallbacks: Record<PanelId, { onFocus: () => void; onSelect: (index: number) => void }>;
  /** Row clicks with panel-specific gestures (dir/remote expand-collapse). */
  onExplorerSelect: (index: number) => void;
  onFilesSelect: (index: number) => void;
  onRemotesSelect: (index: number) => void;
  searchEmptyText: string | undefined;
  explorerStats: ReadonlyMap<string, FileStats> | undefined;
  /** Review comments per path — the files/explorer rows' `(N)` badge. */
  reviewCounts: ReadonlyMap<string, number> | undefined;
  explorerTitle: string | undefined;
  /** The files panel's status narrowing, shown as its own row (ctrl+b). */
  filesNote: string | undefined;
  explorerLoading: boolean;
  status: StatusModel | null;
  activity: RepoActivity;
  rebaseStop: RebaseStop | null;
  counts: ReturnType<typeof statusCounts>;
  worktrees: Worktree[];
  /** branch name → its GitHub PR, for the status markers. */
  prMap: Map<string, GithubPullRequest>;
  /** Which tab each tabbed slot is showing (activeTabOf). */
  filesTab: PanelId;
  branchesTab: PanelId;
  commitsTab: PanelId;
  filesSlotTabs: SlotTab[] | undefined;
  branchSlotTabs: SlotTab[] | undefined;
  commitsSlotTabs: SlotTab[] | undefined;
  commitsTitle: string | undefined;
  /** Shas in the cherry-pick copy buffer — tinted in the commits/reflog rows. */
  commitsCopied: ReadonlySet<string>;
  /** The rebase-base mark's hash — its row shows the banner, rows above get ✓. */
  commitsMarkedBase: string | undefined;
  graphEnabled: boolean;
}) {
  // Compared by SLOT, never by raw id: focus and a slot's active tab can
  // legitimately disagree (useRebasePlanController's onExit hard-codes
  // setFocus("commits") while that slot may be showing Reflog), and an
  // id-to-id gate would then match no panel at all and paint an EMPTY sidebar
  // — the whole screen in full mode, with nothing on it saying how to get out.
  const soloSlot = solo === null ? null : slotOf(solo);
  const show = (id: PanelId) => soloSlot === null || slotOf(id) === soloSlot;
  // By SLOT for the same reason `show` is: tabs share their slot's registry
  // share (see PANEL_DEFS), so ]/[ between Commits and Reflog must not change
  // a height. Multiplied, never replaced — stage's shares are not uniform the
  // way lazygit's are, so a replacement would make an expanded Stash SHORTER
  // than an unexpanded Commits.
  const growOf = (id: ListPanelId) =>
    PANEL_DEFS[id].flexGrow *
    (expandSlot !== null && slotOf(id) === slotOf(expandSlot) ? expandWeight : 1);
  return (
    <box style={{ width, height: "100%", flexDirection: "column" }}>
      {/* Inside the sidebar column, not above both: the strip switches
          SIDEBARS, and a full-width bar would spend a row of the diff to say
          so. The cost is that the sidebar's chrome sits one row below the main
          pane's — deliberate, and visible in the committed mockups. */}
      <WindowStrip active={group} theme={theme} width={width} onSelect={onSelectWindow} />
      <PaneErrorBoundary label="Sidebar" theme={theme} width={width} resetKey={resetKey}>
        {group === "explorer" ? (
          explorerTab === "search" ? (
            <SearchPanel
              focused={focus === "search"}
              hotkey={panelHotkey("search")}
              tabs={explorerSlotTabs}
              onSelectTab={tabCallbacks.explorer}
              items={items.search}
              selectedIndex={selection.search}
              filterQuery={filters.search}
              filterEditing={filterEditing === "search"}
              range={null}
              onFilterInput={onFilterInput.search}
              emptyText={searchEmptyText}
              theme={theme}
              width={width}
              onFocus={panelCallbacks.search.onFocus}
              onSelect={panelCallbacks.search.onSelect}
            />
          ) : (
            <ExplorerPanel
              focused={focus === "explorer"}
              hotkey={panelHotkey("explorer")}
              // A pinned revision lens claims the title row, as the commits
              // panel's patch indicator does — the tab strip yields to it, and
              // ]/[ keeps working regardless.
              tabs={explorerTitle ? undefined : explorerSlotTabs}
              onSelectTab={tabCallbacks.explorer}
              items={items.explorer}
              selectedIndex={selection.explorer}
              filterQuery={filters.explorer}
              filterEditing={filterEditing === "explorer"}
              range={rangeOf("explorer")}
              onFilterInput={onFilterInput.explorer}
              statsByPath={explorerStats}
              countsByPath={reviewCounts}
              title={explorerTitle}
              loading={explorerLoading}
              theme={theme}
              width={width}
              onFocus={panelCallbacks.explorer.onFocus}
              onSelect={onExplorerSelect}
            />
          )
        ) : (
          <>
            {show("status") ? (
              <StatusPanel
                activity={activity}
                rebaseStop={rebaseStop}
                counts={counts}
                focused={focus === "status"}
                hotkey={panelHotkey("status")}
                status={status}
                theme={theme}
                width={width}
                grow={solo === "status"}
                onFocus={panelCallbacks.status.onFocus}
              />
            ) : null}
            {!show(filesTab) ? null : filesTab === "worktrees" ? (
              <WorktreesPanel
                focused={focus === "worktrees"}
                hotkey={panelHotkey("worktrees")}
                flexGrow={growOf("worktrees")}
                tabs={filesSlotTabs}
                onSelectTab={tabCallbacks.files}
                items={items.worktrees}
                selectedIndex={selection.worktrees}
                filterQuery={filters.worktrees}
                filterEditing={filterEditing === "worktrees"}
                range={rangeOf("worktrees")}
                onFilterInput={onFilterInput.worktrees}
                theme={theme}
                width={width}
                onFocus={panelCallbacks.worktrees.onFocus}
                onSelect={panelCallbacks.worktrees.onSelect}
              />
            ) : filesTab === "submodules" ? (
              <SubmodulesPanel
                focused={focus === "submodules"}
                hotkey={panelHotkey("submodules")}
                flexGrow={growOf("submodules")}
                tabs={filesSlotTabs}
                onSelectTab={tabCallbacks.files}
                items={items.submodules}
                selectedIndex={selection.submodules}
                filterQuery={filters.submodules}
                filterEditing={filterEditing === "submodules"}
                range={rangeOf("submodules")}
                onFilterInput={onFilterInput.submodules}
                theme={theme}
                width={width}
                onFocus={panelCallbacks.submodules.onFocus}
                onSelect={panelCallbacks.submodules.onSelect}
              />
            ) : (
              <FilesPanel
                focused={focus === "files"}
                hotkey={panelHotkey("files")}
                flexGrow={growOf("files")}
                note={filesNote}
                tabs={filesSlotTabs}
                onSelectTab={tabCallbacks.files}
                items={items.files}
                selectedIndex={selection.files}
                filterQuery={filters.files}
                filterEditing={filterEditing === "files"}
                range={rangeOf("files")}
                onFilterInput={onFilterInput.files}
                status={status}
                countsByPath={reviewCounts}
                theme={theme}
                width={width}
                onFocus={panelCallbacks.files.onFocus}
                onSelect={onFilesSelect}
              />
            )}
            {!show(branchesTab) ? null : branchesTab === "remotes" ? (
              <RemotesPanel
                focused={focus === "remotes"}
                hotkey={panelHotkey("remotes")}
                flexGrow={growOf("remotes")}
                tabs={branchSlotTabs}
                onSelectTab={tabCallbacks.branches}
                items={items.remotes}
                selectedIndex={selection.remotes}
                filterQuery={filters.remotes}
                filterEditing={filterEditing === "remotes"}
                range={rangeOf("remotes")}
                onFilterInput={onFilterInput.remotes}
                theme={theme}
                width={width}
                onFocus={panelCallbacks.remotes.onFocus}
                onSelect={onRemotesSelect}
              />
            ) : branchesTab === "tags" ? (
              <TagsPanel
                focused={focus === "tags"}
                hotkey={panelHotkey("tags")}
                flexGrow={growOf("tags")}
                tabs={branchSlotTabs}
                onSelectTab={tabCallbacks.branches}
                items={items.tags}
                selectedIndex={selection.tags}
                filterQuery={filters.tags}
                filterEditing={filterEditing === "tags"}
                range={rangeOf("tags")}
                onFilterInput={onFilterInput.tags}
                theme={theme}
                width={width}
                onFocus={panelCallbacks.tags.onFocus}
                onSelect={panelCallbacks.tags.onSelect}
              />
            ) : (
              <BranchesPanel
                focused={focus === "branches"}
                hotkey={panelHotkey("branches")}
                flexGrow={growOf("branches")}
                tabs={branchSlotTabs}
                onSelectTab={tabCallbacks.branches}
                items={items.branches}
                selectedIndex={selection.branches}
                filterQuery={filters.branches}
                filterEditing={filterEditing === "branches"}
                range={rangeOf("branches")}
                onFilterInput={onFilterInput.branches}
                worktrees={worktrees}
                prMap={prMap}
                theme={theme}
                width={width}
                onFocus={panelCallbacks.branches.onFocus}
                onSelect={panelCallbacks.branches.onSelect}
              />
            )}
            {!show(commitsTab) ? null : commitsTab === "reflog" ? (
              <ReflogPanel
                focused={focus === "reflog"}
                hotkey={panelHotkey("reflog")}
                flexGrow={growOf("reflog")}
                tabs={commitsSlotTabs}
                onSelectTab={tabCallbacks.commits}
                items={items.reflog}
                selectedIndex={selection.reflog}
                filterQuery={filters.reflog}
                filterEditing={filterEditing === "reflog"}
                range={rangeOf("reflog")}
                copiedHashes={commitsCopied}
                onFilterInput={onFilterInput.reflog}
                theme={theme}
                width={width}
                onFocus={panelCallbacks.reflog.onFocus}
                onSelect={panelCallbacks.reflog.onSelect}
              />
            ) : (
              <CommitsPanel
                focused={focus === "commits"}
                hotkey={panelHotkey("commits")}
                flexGrow={growOf("commits")}
                // The patch/diffing indicator claims the title row when active;
                // otherwise the tab strip shows (Commits · Reflog). Panel renders
                // one or the other — the indicator is the transient signal that
                // wins while it is up (the ] binding still cycles regardless).
                title={commitsTitle}
                tabs={commitsTitle ? undefined : commitsSlotTabs}
                onSelectTab={tabCallbacks.commits}
                items={items.commits}
                selectedIndex={selection.commits}
                filterQuery={filters.commits}
                filterEditing={filterEditing === "commits"}
                range={rangeOf("commits")}
                copiedHashes={commitsCopied}
                markedBaseHash={commitsMarkedBase}
                onFilterInput={onFilterInput.commits}
                graphEnabled={graphEnabled}
                theme={theme}
                width={width}
                onFocus={panelCallbacks.commits.onFocus}
                onSelect={panelCallbacks.commits.onSelect}
              />
            )}
            {show("stash") ? (
              <StashPanel
                focused={focus === "stash"}
                hotkey={panelHotkey("stash")}
                flexGrow={growOf("stash")}
                items={items.stash}
                selectedIndex={selection.stash}
                filterQuery={filters.stash}
                filterEditing={filterEditing === "stash"}
                range={rangeOf("stash")}
                onFilterInput={onFilterInput.stash}
                theme={theme}
                width={width}
                onFocus={panelCallbacks.stash.onFocus}
                onSelect={panelCallbacks.stash.onSelect}
              />
            ) : null}
          </>
        )}
      </PaneErrorBoundary>
    </box>
  );
}
