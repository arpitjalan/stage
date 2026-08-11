import { memo, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import type { ScrollBoxRenderable } from "@opentui/core";
import { fitText, fitTextEnd, measureTextWidth, padText } from "../../lib/text";
import {
  type CheckState,
  type GithubPullRequest,
  type PullRequestState,
  shouldShowPr,
} from "../../core/github";
import type { RebaseStop } from "../../core/repo";
import type {
  Branch,
  Commit,
  RepoActivity,
  StashEntry,
  StatusModel,
  Submodule,
  Tag,
  Worktree,
} from "../../core/types";
import { PANEL_DEFS, type FileRow, type ListPanelId, type PanelItems } from "../panels";
import { registerPanelViewport } from "../lib/panelViewport";
import type { RemoteRow } from "../lib/remoteRows";
import type { ReflogRow } from "../lib/reflogRows";
import { REDO_REFLOG_ACTION, UNDO_REFLOG_ACTION } from "../../core/reflog";
import { getPipeSets, mergeGraphRow, renderGraphRows } from "../lib/commitGraph";
import { graphLaneColor, type StageTheme } from "../theme";
import { Panel, PanelMessage, SelectableList } from "./Panel";

interface ListPanelProps<T> {
  focused: boolean;
  /**
   * Jump badge from the LIVE global.jump binding, computed by App: these
   * panels are memo()ized, so reading the mutable binding table in here
   * would go stale when a config reload rebinds the jump keys — App
   * re-renders on hintsVersion and hands down the fresh string.
   */
  hotkey: string | null;
  /** Tabs sharing this slot, when it has any; computed by App like `hotkey`. */
  tabs?: Array<{ title: string; active: boolean }>;
  /** Click a tab title to switch to it; absent = this slot has no tabs. */
  onSelectTab?: (index: number) => void;
  /** Title override (the commits panel appends the custom-patch indicator). */
  title?: string;
  /** A narrowing this panel is under, shown as its own row (files: ctrl+b). */
  note?: string;
  items: T[];
  selectedIndex: number;
  /** Live `/` filter state, as primitives so memoized panels compare by value. */
  filterQuery: string;
  filterEditing: boolean;
  onFilterInput: (value: string) => void;
  theme: StageTheme;
  width: number;
  onFocus: () => void;
  onSelect: (index: number) => void;
  /** Active range-select span (anchor..cursor, inclusive); null = none. */
  range?: { start: number; end: number } | null;
  /** Height share, overriding the registry's (the focused panel's expansion —
   *  Sidebar's growOf). Absent = PANEL_DEFS.flexGrow, the pre-expansion
   *  behaviour, which is what the explorer and search windows get: they render
   *  alone and fill the column whatever the number says. */
  flexGrow?: number;
}

// Row width budget: ListRow's shell spends 1 cell on the selection marker and 1
// on padding (hence each panel's textWidth = width - 2); rows keep 1 trailing
// margin cell and pay these named sections.
const ROW_MARGIN_W = 1;
const STATUS_PREFIX_W = 3; // "XY " porcelain letters + gap
const HEAD_MARKER_W = 2; // "* " current-branch marker
const GAP_W = 1; // single-cell gap between row sections
const PR_MARKER_W = 2; // "● " GitHub PR-status marker
const CHECK_MARKER_W = 2; // "✓ " CI rollup, only on PRs that ran checks

/** The GitHub-PR marker color per state (lazygit's WithPrColor mapping onto
 *  stage's chrome palette): open green, closed red, merged purple, draft gray. */
function prColor(state: PullRequestState, theme: StageTheme): string {
  switch (state) {
    case "OPEN":
      return theme.added;
    case "CLOSED":
      return theme.removed;
    case "MERGED":
      return theme.prMerged;
    case "DRAFT":
      return theme.muted;
  }
}

/** Failure is `!`, NOT the obvious `✗`: trackGlyphs spends that on a GONE
 *  upstream in this very row, and the two would sit inches apart meaning
 *  different things. */
function checkGlyph(state: CheckState, theme: StageTheme): { text: string; color: string } {
  switch (state) {
    case "SUCCESS":
      return { text: "✓ ", color: theme.added };
    case "FAILURE":
      return { text: "! ", color: theme.removed };
    case "PENDING":
      return { text: "· ", color: theme.modified };
  }
}

/** "current/total" marker shown in a focused panel's title row. */
function positionLabel(selectedIndex: number, length: number) {
  return length > 0 ? `${Math.min(selectedIndex + 1, length)}/${length}` : undefined;
}

/** Render upstream divergence as the compact "↑1 ↓2" lazygit-style marker. */
function trackGlyphs(track: Branch["track"]) {
  if (!track) {
    return "";
  }
  if (track.gone) {
    return "✗";
  }
  return [track.ahead ? `↑${track.ahead}` : "", track.behind ? `↓${track.behind}` : ""]
    .filter(Boolean)
    .join(" ");
}

/** Status color for one porcelain letter code, mirroring hunk's file badges. */
function statusCharColor(char: string, theme: StageTheme) {
  switch (char) {
    case "A":
    case "?":
      return theme.added;
    case "D":
      return theme.removed;
    case "U":
      return theme.removed;
    case ".":
      return theme.muted;
    default:
      return theme.modified;
  }
}

/** [1] Status — branch, upstream, and repo activity summary. */
function StatusPanelComponent({
  activity,
  rebaseStop,
  counts,
  focused,
  hotkey,
  status,
  theme,
  width,
  grow = false,
  onFocus,
}: {
  activity: RepoActivity;
  /** Why a rebase is parked (edit stop names the commit), or null. */
  rebaseStop: RebaseStop | null;
  /** Shell-computed statusCounts — presentation must not re-derive from core. */
  counts: { staged: number; unstaged: number; untracked: number };
  focused: boolean;
  /** See ListPanelProps.hotkey — App owns the live-binding read. */
  hotkey: string | null;
  status: StatusModel | null;
  theme: StageTheme;
  width: number;
  /** Rendered ALONE (screen mode's solo sidebar): fill the column instead of
   *  leaving the stack's leftover space blank below a 4-row panel. */
  grow?: boolean;
  onFocus: () => void;
}) {
  const textWidth = Math.max(1, width - 3);
  const branch = status?.branch;
  const ahead = branch?.ahead ?? 0;
  const behind = branch?.behind ?? 0;

  const { staged, unstaged, untracked } = counts;

  // An `edit` stop is a deliberate pause, not a conflict: name the commit and
  // use a non-error tone. `editing` keys on git's `amend` marker, absent for a
  // conflicted edit-pick in every phase, so a conflict keeps its red banner.
  const editStop = activity === "rebasing" && Boolean(rebaseStop?.editing);
  // The edit banner drops the "m for options" tail (the footer shows it while paused)
  // to keep room for the guidance that matters — amend this commit.
  const activityLabel = editStop
    ? `EDITING ${rebaseStop?.sha?.slice(0, 7) ?? "commit"} — amend, then m → continue`
    : `${activity.toUpperCase()} — m for options`;
  const activityTone = editStop ? theme.modified : theme.removed;

  return (
    <Panel
      focused={focused}
      hotkey={hotkey}
      theme={theme}
      title="Status"
      width={width}
      height={grow ? undefined : 4}
      flexGrow={grow ? 1 : undefined}
      onFocus={onFocus}
    >
      <box style={{ width: "100%", height: 1, paddingLeft: 2, flexDirection: "row" }}>
        {branch ? (
          <text>
            <span fg={theme.accent}>{fitText(branch.head, Math.max(4, textWidth - 12))}</span>
            {ahead > 0 ? <span fg={theme.added}>{` ↑${ahead}`}</span> : null}
            {behind > 0 ? <span fg={theme.removed}>{` ↓${behind}`}</span> : null}
            {!branch.upstream && !branch.detached ? (
              <span fg={theme.muted}> (no upstream)</span>
            ) : null}
          </text>
        ) : (
          <text fg={theme.muted}>loading…</text>
        )}
      </box>
      <box style={{ width: "100%", height: 1, paddingLeft: 2, flexDirection: "row" }}>
        {activity !== "normal" ? (
          <text fg={activityTone}>{fitText(activityLabel, textWidth)}</text>
        ) : (
          <text>
            <span fg={theme.added}>{`${staged} staged`}</span>
            <span fg={theme.modified}>{`  ${unstaged} changed`}</span>
            <span fg={theme.muted}>{`  ${untracked} new`}</span>
          </text>
        )}
      </box>
    </Panel>
  );
}

/**
 * Generic list panel: chrome (title, hotkey, flexGrow, empty text) comes from
 * the registry def; only the row renderer is per-panel. Every list panel is a
 * thin wrapper that owns its useCallback renderer and delegates here.
 */
function ListPanelComponent<Id extends ListPanelId>({
  id,
  title,
  note,
  emptyText,
  focused,
  hotkey,
  tabs,
  onSelectTab,
  items,
  selectedIndex,
  filterQuery,
  filterEditing,
  onFilterInput,
  theme,
  width,
  onFocus,
  onSelect,
  range,
  flexGrow,
  renderItem,
}: {
  id: Id;
  /** Overrides the registry title (the explorer's revision lens). */
  title?: string;
  /** A narrowing this panel is under, shown as its own row. Not the title:
   *  a slot with tabs drops its title row entirely, and a narrowed list that
   *  looks like a short one is the failure mode this row exists to prevent. */
  note?: string;
  /** Overrides the registry's empty text (Files shows "loading…" pre-status). */
  emptyText?: string;
  focused: boolean;
  hotkey: string | null;
  /** Tabs sharing this slot; replaces the title row. */
  tabs?: Array<{ title: string; active: boolean }>;
  /** See ListPanelProps.onSelectTab. */
  onSelectTab?: (index: number) => void;
  items: PanelItems[Id];
  selectedIndex: number;
  filterQuery: string;
  filterEditing: boolean;
  onFilterInput: (value: string) => void;
  theme: StageTheme;
  width: number;
  onFocus: () => void;
  onSelect: (index: number) => void;
  /** See ListPanelProps.range. */
  range?: { start: number; end: number } | null;
  /** See ListPanelProps.flexGrow. */
  flexGrow?: number;
  renderItem: (item: PanelItems[Id][number], selected: boolean, index: number) => ReactNode;
}) {
  const def = PANEL_DEFS[id];
  const grow = flexGrow ?? def.flexGrow;
  // Register the scrollbox so paging can ask how tall this list is (see
  // lib/panelViewport). Cleared on unmount so a grown mode's hidden panel
  // cannot answer with a stale height.
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  useEffect(() => {
    registerPanelViewport(id, scrollRef);
    return () => registerPanelViewport(id, null);
  }, [id]);
  // The effective query is TRIMMED (matching filterPanelItems), so an
  // all-whitespace query never shows an indicator for a filter doing nothing.
  const filterActive = filterEditing || filterQuery.trim() !== "";
  return (
    <Panel
      focused={focused}
      hotkey={hotkey}
      position={
        range
          ? `${range.end - range.start + 1} selected · ${positionLabel(selectedIndex, items.length)}`
          : positionLabel(selectedIndex, items.length)
      }
      tabs={tabs}
      onSelectTab={onSelectTab}
      theme={theme}
      title={title ?? def.title}
      width={width}
      flexGrow={grow}
      onFocus={onFocus}
    >
      {note ? (
        <box style={{ width: "100%", height: 1, paddingLeft: 2, flexDirection: "row" }}>
          <text fg={theme.accent}>{fitText(note, Math.max(1, width - 4))}</text>
        </box>
      ) : null}
      {filterActive ? (
        <box style={{ width: "100%", height: 1, paddingLeft: 2, flexDirection: "row" }}>
          <text fg={theme.accent}>/</text>
          {filterEditing ? (
            <input
              width={Math.max(1, width - 4)}
              value={filterQuery}
              focused={true}
              backgroundColor={theme.panelAlt}
              textColor={theme.text}
              onInput={onFilterInput}
            />
          ) : (
            <text fg={theme.muted}>{fitText(filterQuery.trim(), Math.max(1, width - 4))}</text>
          )}
        </box>
      ) : null}
      {items.length === 0 ? (
        <PanelMessage
          // An explicit override outranks the filter-active placeholder: a
          // degraded search must say WHY it is empty ("grep needs fff"), and
          // a still-loading files panel is "loading…", not "no matches".
          // A `note` narrows too, so it owes the same honesty: "working tree
          // clean" under a status filter would be a lie about the repo.
          text={filterActive || note ? (emptyText ?? "no matches") : (emptyText ?? def.emptyText)}
          theme={theme}
          width={width}
        />
      ) : (
        <SelectableList
          scrollRef={scrollRef}
          items={items}
          selectedIndex={selectedIndex}
          focused={focused}
          theme={theme}
          itemKey={PANEL_DEFS[id].itemKey as (item: PanelItems[Id][number]) => string}
          onSelect={onSelect}
          range={range}
          renderItem={renderItem}
          windowed={def.windowed ?? false}
          sizeKey={grow}
        />
      )}
    </Panel>
  );
}
const ListPanel = ListPanelComponent;

/** Shared row renderer for FileRow panels (Files, Explorer): tree indent,
 *  status codes traveling with the name (blank for clean explorer rows),
 *  per-row +/- stats with dir aggregates. */
function useFileRowRenderer(
  items: FileRow[],
  /** Per-file +/- decorations: worktree numstat for Files, the lens stats
   *  (commit touches / branch divergence) for a pinned Explorer. */
  statsByPath: ReadonlyMap<string, { additions: number; deletions: number }> | undefined,
  theme: StageTheme,
  width: number,
  /** Review comments per path (useReviewController). Rendered as an `(N)`
   *  badge left of the +/- column. Directory paths are pre-aggregated INTO
   *  this map by the controller, so a dir row is a plain lookup — never a
   *  scan of row.items, which is the per-dir-row walk fileTree's build pass
   *  was written to avoid. Zero-comment rows render nothing. */
  countsByPath: ReadonlyMap<string, number> | undefined,
) {
  const textWidth = Math.max(1, width - 2);
  const { statsTexts, statsWidth } = useMemo(() => {
    const texts = items.map((row) => {
      const stats = row.kind === "dir" ? row.stats : statsByPath?.get(row.path);
      const count = countsByPath?.get(row.path) ?? 0;
      const notes = count > 0 ? `(${count})` : "";
      if (!stats || (stats.additions === 0 && stats.deletions === 0)) {
        return { plus: "", minus: "", notes };
      }
      return {
        plus: stats.additions > 0 ? `+${stats.additions}` : "",
        minus: stats.deletions > 0 ? `-${stats.deletions}` : "",
        notes,
      };
    });
    // NOT named `width`: shadowing the panel-width prop here is a trap for
    // the next edit that needs it inside this memo. The badge is measured
    // here too — leaving it out under-reserves statsSection and the +/-
    // column goes ragged.
    const widest = Math.max(
      0,
      ...texts.map(({ plus, minus, notes }) => {
        const stats = plus || minus ? plus.length + (plus && minus ? 1 : 0) + minus.length : 0;
        return stats + (notes ? notes.length + (stats ? 1 : 0) : 0);
      }),
    );
    return { statsTexts: texts, statsWidth: widest };
  }, [items, statsByPath, countsByPath]);

  return useCallback(
    (row: FileRow, _selected: boolean, index: number) => {
      const stats = statsTexts[index] ?? { plus: "", minus: "", notes: "" };
      const statsSection = statsWidth > 0 ? statsWidth + GAP_W : 0;
      // Tree depth indents the WHOLE row — status codes travel with their
      // file, lazygit-style, instead of floating in a fixed left gutter.
      const indent = "  ".repeat(row.depth);
      const nameWidth = Math.max(
        1,
        textWidth - ROW_MARGIN_W - indent.length - STATUS_PREFIX_W - statsSection,
      );
      const statsBox =
        statsSection > 0 ? (
          <box
            style={{
              width: statsSection,
              height: 1,
              flexDirection: "row",
              justifyContent: "flex-end",
            }}
          >
            <text>
              {/* The review hue — prMerged, the same purple the arc uses. */}
              {stats.notes ? <span fg={theme.prMerged}>{stats.notes}</span> : null}
              {stats.notes && (stats.plus || stats.minus) ? <span> </span> : null}
              {stats.plus ? <span fg={theme.added}>{stats.plus}</span> : null}
              {stats.plus && stats.minus ? <span> </span> : null}
              {stats.minus ? <span fg={theme.removed}>{stats.minus}</span> : null}
            </text>
          </box>
        ) : null;
      if (row.kind === "dir") {
        // Dir rows spend the status columns on the chevron instead — the pad
        // width must include them or the stats column drifts 3 cells left.
        const dirWidth = nameWidth + STATUS_PREFIX_W;
        const name = `${row.collapsed ? "▸" : "▾"}  ${row.label}/`;
        return (
          <>
            <text>
              <span>{indent}</span>
              {/* Ignored dirs grey out (the explorer's VS Code treatment). */}
              <span fg={row.ignored ? theme.muted : theme.accent}>
                {padText(fitText(name, dirWidth), dirWidth)}
              </span>
            </text>
            {statsBox}
          </>
        );
      }
      const entry = row.item;
      // Clean rows (explorer: the whole repo is listed) show no status codes;
      // ignored rows additionally grey the name.
      const statusText =
        (entry.index === "." && entry.worktree === "." && !entry.isUntracked) || entry.isIgnored
          ? "  "
          : `${entry.index}${entry.worktree}`;
      return (
        <>
          <text>
            <span>{indent}</span>
            <span fg={statusCharColor(statusText[0]!, theme)}>{statusText[0]}</span>
            <span fg={statusCharColor(statusText[1]!, theme)}>{statusText[1]}</span>
            <span> </span>
            <span fg={entry.isIgnored ? theme.muted : theme.text}>
              {padText(fitText(row.label, nameWidth), nameWidth)}
            </span>
          </text>
          {statsBox}
        </>
      );
    },
    [statsTexts, statsWidth, textWidth, theme],
  );
}

/** [2] Files — working-tree rows (flat paths or a collapsible dir tree) with
 *  hunk-style +/- stats; dir rows show the aggregate of their descendants. */
function FilesPanelComponent({
  status,
  countsByPath,
  ...props
}: ListPanelProps<FileRow> & {
  status: StatusModel | null;
  countsByPath: ReadonlyMap<string, number> | undefined;
}) {
  // Files derives its stats INTERNALLY from status; Explorer takes them as a
  // prop. The comment counts are threaded identically to both regardless.
  const renderFileRow = useFileRowRenderer(
    props.items,
    status?.statsByPath,
    props.theme,
    props.width,
    countsByPath,
  );
  return (
    <ListPanel
      {...props}
      id="files"
      emptyText={status ? undefined : "loading…"}
      renderItem={renderFileRow}
    />
  );
}

/** [2b] Worktrees — the files slot's second tab (lazygit's files window). */
function WorktreesPanelComponent(props: ListPanelProps<Worktree>) {
  const { theme, width } = props;
  const textWidth = Math.max(1, width - 2);

  const renderWorktreeRow = useCallback(
    (worktree: Worktree) => {
      // "missing" is a problem (red); "main"/"current" are orientation (muted).
      const flags = [worktree.isCurrent ? "current" : "", worktree.isMain ? "main" : ""]
        .filter(Boolean)
        .join(" ");
      const missing = worktree.pathMissing ? "missing" : "";
      const branchLabel = worktree.branch ?? `(detached ${worktree.head.slice(0, 7)})`;
      const flagsSection =
        (flags ? measureTextWidth(flags) + GAP_W : 0) +
        (missing ? measureTextWidth(missing) + GAP_W : 0);
      const available = Math.max(1, textWidth - ROW_MARGIN_W - flagsSection);
      // The name always wins space; the branch renders in the leftovers (the
      // branches row's name/date split).
      const nameBudget = Math.max(8, Math.floor(available / 2));
      const nameWidth = Math.min(measureTextWidth(worktree.name), nameBudget);
      const branchWidth = Math.min(
        measureTextWidth(branchLabel),
        Math.max(0, available - nameWidth - GAP_W),
      );
      return (
        <text>
          <span fg={theme.text}>{padText(fitText(worktree.name, nameWidth), nameWidth)}</span>
          {branchWidth > 3 ? (
            <span fg={theme.muted}>{` ${fitText(branchLabel, branchWidth)}`}</span>
          ) : null}
          {missing ? <span fg={theme.removed}>{` ${missing}`}</span> : null}
          {flags ? <span fg={theme.muted}>{` ${flags}`}</span> : null}
        </text>
      );
    },
    [textWidth, theme],
  );

  return <ListPanel id="worktrees" {...props} renderItem={renderWorktreeRow} />;
}

/** [2c] Submodules — the files slot's third tab (lazygit's submodules window).
 *  `<name>  <badge>` where the badge marks non-clean states. */
function SubmodulesPanelComponent(props: ListPanelProps<Submodule>) {
  const { theme, width } = props;
  const textWidth = Math.max(1, width - 2);

  const renderSubmoduleRow = useCallback(
    (submodule: Submodule) => {
      // uninitialized → dim "−"; modified → accent "+"; conflict → "U" (red);
      // clean → no badge.
      const badge =
        submodule.state === "uninitialized"
          ? { text: "−", fg: theme.muted }
          : submodule.state === "modified"
            ? { text: "+", fg: theme.accent }
            : submodule.state === "conflict"
              ? { text: "U", fg: theme.removed }
              : null;
      const badgeSection = badge ? measureTextWidth(badge.text) + GAP_W : 0;
      const nameWidth = Math.max(1, textWidth - ROW_MARGIN_W - badgeSection);
      return (
        <text>
          <span fg={theme.text}>{padText(fitText(submodule.name, nameWidth), nameWidth)}</span>
          {badge ? <span fg={badge.fg}>{` ${badge.text}`}</span> : null}
        </text>
      );
    },
    [textWidth, theme],
  );

  return <ListPanel id="submodules" {...props} renderItem={renderSubmoduleRow} />;
}

/** The Explorer window — the WHOLE repo as a tree (rendered alone, full sidebar
 *  height); changed files keep their status decorations, clean files render
 *  plain. A pinned revision lens retitles the panel and swaps decorations. */
function ExplorerPanelComponent({
  statsByPath,
  countsByPath,
  title,
  loading,
  ...props
}: ListPanelProps<FileRow> & {
  statsByPath: ReadonlyMap<string, { additions: number; deletions: number }> | undefined;
  countsByPath: ReadonlyMap<string, number> | undefined;
  /** Lens title ("Explorer @ abc1234"); undefined = the registry default. */
  title?: string;
  loading?: boolean;
}) {
  const renderFileRow = useFileRowRenderer(
    props.items,
    statsByPath,
    props.theme,
    props.width,
    countsByPath,
  );
  return (
    <ListPanel
      {...props}
      id="explorer"
      title={title}
      emptyText={loading ? "loading…" : undefined}
      renderItem={renderFileRow}
    />
  );
}

/** [7] Search — live grep hits ("path:line  content"); the panel's `/`
 *  input is the query. Repeat paths dim into a file grouping. */
function SearchPanelComponent({
  emptyText,
  ...props
}: ListPanelProps<PanelItems["search"][number]> & { emptyText?: string }) {
  const { theme, width } = props;
  const textWidth = Math.max(1, width - 2);
  const items = props.items;

  const renderSearchRow = useCallback(
    (hit: PanelItems["search"][number], _selected: boolean, index: number) => {
      const firstOfFile = index === 0 || items[index - 1]?.path !== hit.path;
      const location = `${hit.path}:${hit.line}`;
      // The location yields width to content but never its LINE NUMBER:
      // long paths truncate from the LEFT (…ers/usePatchBuilder.ts:123).
      const locationBudget = Math.min(
        measureTextWidth(location),
        Math.max(14, Math.floor((textWidth - ROW_MARGIN_W) * 0.55)),
      );
      const shownLocation = fitTextEnd(location, locationBudget);
      const contentWidth = Math.max(1, textWidth - ROW_MARGIN_W - locationBudget - 2);
      // WINDOW the content around the FIRST match (the user-caught miss: a
      // deep match truncated clean off the row leaves nothing to paint) —
      // keep ~a third of the width as leading context, "…" marks the cut.
      const firstStart = hit.ranges[0]?.[0] ?? 0;
      const lead = Math.floor(contentWidth / 3);
      const windowStart = firstStart > lead ? firstStart - lead : 0;
      const windowed = windowStart > 0 ? `…${hit.content.slice(windowStart)}` : hit.content;
      // The "…" occupies one char, so ranges shift by (windowStart − 1).
      const shift = windowStart > 0 ? windowStart - 1 : 0;
      const visible = fitText(windowed, contentWidth);
      // Paint the engine's match ranges (shifted, clamped to the slice).
      const spans: ReactNode[] = [];
      let cursor = 0;
      for (const [rawStart, rawEnd] of hit.ranges) {
        const start = rawStart - shift;
        const end = rawEnd - shift;
        const from = Math.max(0, Math.min(start, visible.length));
        const to = Math.max(from, Math.min(end, visible.length));
        if (from > cursor) {
          spans.push(
            <span key={`p${cursor}`} fg={theme.text}>
              {visible.slice(cursor, from)}
            </span>,
          );
        }
        if (to > from) {
          spans.push(
            <span key={`m${from}`} fg={theme.accent}>
              {visible.slice(from, to)}
            </span>,
          );
        }
        cursor = Math.max(cursor, to);
      }
      if (cursor < visible.length) {
        spans.push(
          <span key={`t${cursor}`} fg={theme.text}>
            {visible.slice(cursor)}
          </span>,
        );
      }
      return (
        <text>
          <span fg={firstOfFile ? theme.accent : theme.muted}>{shownLocation}</span>
          <span>{"  "}</span>
          {spans}
        </text>
      );
    },
    [textWidth, theme, items],
  );

  return <ListPanel id="search" {...props} emptyText={emptyText} renderItem={renderSearchRow} />;
}

/** [3] Branches — local branches, current first-class like lazygit. */
function BranchesPanelComponent({
  worktrees,
  prMap,
  ...props
}: ListPanelProps<Branch> & {
  worktrees: Worktree[];
  prMap: Map<string, GithubPullRequest>;
}) {
  const { theme, width } = props;
  const textWidth = Math.max(1, width - 2);

  // Branch name → the OTHER worktree's display name holding it checked out.
  const heldByWorktree = useMemo(() => {
    const map = new Map<string, string>();
    for (const worktree of worktrees) {
      if (!worktree.isCurrent && worktree.branch !== undefined) {
        map.set(worktree.branch, worktree.name);
      }
    }
    return map;
  }, [worktrees]);

  const renderBranchRow = useCallback(
    (branch: Branch) => {
      // The stand-in for a detached HEAD carries the label git itself uses; the
      // core keeps `name` a bare rev so it stays usable as one.
      const label = branch.detached ? `(HEAD detached at ${branch.name})` : branch.name;
      const track = trackGlyphs(branch.track);
      const trackSection = track ? measureTextWidth(track) + GAP_W : 0;
      // GitHub PR marker (a colored ● before the name), gated like lazygit:
      // feature branches always, main/master only while open/draft.
      const pr = prMap.get(branch.name);
      const showPr = pr !== undefined && shouldShowPr(pr, branch.name);
      const prSection = showPr ? PR_MARKER_W : 0;
      // Only alongside a shown PR: a rollup with no PR beside it has nothing to
      // identify what it ran against.
      const badge = showPr && pr.checks ? checkGlyph(pr.checks, theme) : null;
      const checkSection = badge ? CHECK_MARKER_W : 0;
      // The branch name always wins space; the relative date only renders in the
      // leftover columns so short names keep their dates and long names stay legible.
      const available = Math.max(
        1,
        textWidth - ROW_MARGIN_W - HEAD_MARKER_W - prSection - checkSection - trackSection,
      );
      // The detached label refuses to reserve those 8 columns for a date: it is
      // long, and "(HEAD detached a" truncated mid-word hides the one thing the
      // row exists to say. The date still renders when it happens to fit.
      const nameBudget = branch.detached ? available : Math.max(8, available - 8);
      // lazygit's ladder (presentation/branches.go): "(worktree <name>)" when
      // the worktree name adds information AND fits beside the full branch
      // name, else the bare "(worktree)".
      const heldBy = heldByWorktree.get(branch.name);
      let marker = "";
      if (heldBy !== undefined) {
        const full = `(worktree ${heldBy})`;
        marker =
          heldBy !== branch.name &&
          measureTextWidth(label) + GAP_W + measureTextWidth(full) <= nameBudget
            ? full
            : "(worktree)";
      }
      let markerSection = marker ? measureTextWidth(marker) + GAP_W : 0;
      // nameBudget and the nameWidth floor below are independent MINIMUMS, so
      // their sum plus the marker can exceed the row. What overflows is the
      // right edge, where the divergence counts live — and a row showing "↑345"
      // with the "↓123" clipped away says the branch is not behind, which is a
      // lie. The worktree marker is the least load-bearing part, so it goes
      // first, and nameWidth is then capped by what is genuinely left.
      if (markerSection + Math.min(measureTextWidth(label), 4) > available) {
        marker = "";
        markerSection = 0;
      }
      const nameWidth = Math.min(
        measureTextWidth(label),
        Math.max(4, nameBudget - markerSection),
        Math.max(0, available - markerSection),
      );
      const dateWidth = Math.min(
        measureTextWidth(branch.date),
        Math.max(0, available - nameWidth - markerSection - GAP_W),
      );
      return (
        <text>
          <span fg={theme.accent}>{branch.isHead ? "* " : "  "}</span>
          {showPr ? <span fg={prColor(pr.state, theme)}>{"● "}</span> : null}
          {badge ? <span fg={badge.color}>{badge.text}</span> : null}
          <span fg={branch.isHead ? theme.accent : theme.text}>
            {padText(fitText(label, nameWidth), nameWidth)}
          </span>
          {marker ? <span fg={theme.muted}>{` ${marker}`}</span> : null}
          {track ? <span fg={theme.modified}>{` ${track}`}</span> : null}
          {dateWidth > 3 ? (
            <span fg={theme.muted}>{` ${fitText(branch.date, dateWidth)}`}</span>
          ) : null}
        </text>
      );
    },
    [textWidth, theme, heldByWorktree, prMap],
  );

  return <ListPanel id="branches" {...props} renderItem={renderBranchRow} />;
}

/** [3] Remotes — the branches slot's second tab: remote header rows with
 *  their tracking branches nested beneath while expanded. */
function RemotesPanelComponent(props: ListPanelProps<RemoteRow>) {
  const { theme, width } = props;
  const textWidth = Math.max(1, width - 2);

  const renderRemoteRow = useCallback(
    (row: RemoteRow) => {
      if (row.kind === "remote") {
        // "▾  name  url" — the URL is decoration and only renders in leftover
        // columns, same budget rule as a branch row's date.
        const glyph = `${row.expanded ? "▾" : "▸"}  `;
        const url = row.remote.urls[0] ?? "";
        const available = Math.max(1, textWidth - ROW_MARGIN_W - glyph.length);
        const nameWidth = Math.min(
          measureTextWidth(row.remote.name),
          url ? Math.max(8, available - 8) : available,
        );
        const urlWidth = Math.min(
          measureTextWidth(url),
          Math.max(0, available - nameWidth - GAP_W),
        );
        return (
          <text>
            <span fg={theme.muted}>{glyph}</span>
            <span fg={theme.accent}>{padText(fitText(row.remote.name, nameWidth), nameWidth)}</span>
            {urlWidth > 3 ? <span fg={theme.muted}>{` ${fitText(url, urlWidth)}`}</span> : null}
          </text>
        );
      }
      // Branch rows indent under their remote and show the short name — the
      // header already says which remote — with the date in leftover columns.
      const indent = "   ";
      const available = Math.max(1, textWidth - ROW_MARGIN_W - indent.length);
      const nameWidth = Math.min(measureTextWidth(row.branch.name), Math.max(8, available - 8));
      const dateWidth = Math.min(
        measureTextWidth(row.branch.date),
        Math.max(0, available - nameWidth - GAP_W),
      );
      return (
        <text>
          <span fg={theme.text}>
            {indent}
            {padText(fitText(row.branch.name, nameWidth), nameWidth)}
          </span>
          {dateWidth > 3 ? (
            <span fg={theme.muted}>{` ${fitText(row.branch.date, dateWidth)}`}</span>
          ) : null}
        </text>
      );
    },
    [textWidth, theme],
  );

  return <ListPanel id="remotes" {...props} renderItem={renderRemoteRow} />;
}

/** [3] Tags — the branches slot's second tab, lazygit's layout. */
function TagsPanelComponent(props: ListPanelProps<Tag>) {
  const { theme, width } = props;
  const textWidth = Math.max(1, width - 2);

  const renderTagRow = useCallback(
    (tag: Tag) => {
      // Same budget as a branch row, minus the head marker tags cannot have.
      const available = Math.max(1, textWidth - ROW_MARGIN_W);
      const nameWidth = Math.min(measureTextWidth(tag.name), Math.max(8, available - 8));
      const dateWidth = Math.min(
        measureTextWidth(tag.date),
        Math.max(0, available - nameWidth - GAP_W),
      );
      return (
        <text>
          <span fg={theme.text}>{padText(fitText(tag.name, nameWidth), nameWidth)}</span>
          {dateWidth > 3 ? (
            <span fg={theme.muted}>{` ${fitText(tag.date, dateWidth)}`}</span>
          ) : null}
        </text>
      );
    },
    [textWidth, theme],
  );

  return <ListPanel id="tags" {...props} renderItem={renderTagRow} />;
}

// The graph never squeezes a row's subject below this many cells; wider
// graphs truncate instead (deliberate divergence — lazygit lets a wide graph
// eat the whole line, which a narrow sidebar can't afford).
const MIN_SUBJECT_W = 10;

/** [4] Commits — recent history for the checked-out branch. */
/** The marked-base row's banner — the subject is replaced by it, fitted to the
 *  subject column like any subject (the exact text is design-specified). */
const REBASE_BASE_BANNER = "↑↑↑ rebase from here ↑↑↑";

function CommitsPanelComponent({
  graphEnabled,
  copiedHashes,
  markedBaseHash,
  ...props
}: ListPanelProps<Commit> & {
  graphEnabled: boolean;
  /** Shas in the cherry-pick copy buffer — their short hash renders tinted. */
  copiedHashes?: ReadonlySet<string>;
  /** The rebase-base mark's hash: its row shows the banner, and every row ABOVE
   *  it (which the rebase will move) gets a ✓ prefix. Absent → no markers. */
  markedBaseHash?: string;
}) {
  const { theme, width, items, selectedIndex, filterQuery, filterEditing } = props;
  const textWidth = Math.max(1, width - 2);

  // The mark's position in the VISIBLE list. -1 (absent, or scrolled/filtered
  // out) paints NO markers — deliberately avoiding lazygit's quirk where a
  // vanished mark ✓-marks every row (presentation/commits.go loop).
  const markIndex = markedBaseHash ? items.findIndex((c) => c.hash === markedBaseHash) : -1;

  // A graph over a narrowed list would draw edges between non-adjacent rows,
  // so it hides while a filter is live (lazygit's "never render pipes for
  // filtered commits" rule). Same filterActive derivation as ListPanel's.
  const showGraph = graphEnabled && !filterEditing && filterQuery.trim() === "";
  const pipeSets = useMemo(() => (showGraph ? getPipeSets(items) : null), [showGraph, items]);
  // NOTE: the selected-commit highlight makes graphRows (and so renderItem)
  // change identity on selection moves, re-rendering every visible row — the
  // one list that opts out of ListRow's two-row bail-out. Bounded by the
  // 300-commit log cap.
  const selectedHash = items[selectedIndex]?.hash ?? null;
  const graphRows = useMemo(
    () => (pipeSets ? renderGraphRows(pipeSets, items, selectedHash) : null),
    [pipeSets, items, selectedHash],
  );

  const renderCommitRow = useCallback(
    (commit: Commit, _selected: boolean, index: number) => {
      const hashWidth = commit.shortHash.length;
      const budget = Math.max(1, textWidth - ROW_MARGIN_W - hashWidth - GAP_W);
      const graphSpans = graphRows?.[index]
        ? mergeGraphRow(graphRows[index], Math.max(0, budget - MIN_SUBJECT_W))
        : [];
      // The rightmost graph cell is a space by construction (no lane extends
      // past it) EXCEPT when the cap above truncated the row — swap the last
      // kept cell for the gap so a truncated graph never glues onto its
      // subject and the MIN_SUBJECT_W floor holds either way.
      const lastSpan = graphSpans[graphSpans.length - 1];
      if (lastSpan && !lastSpan.text.endsWith(" ")) {
        lastSpan.text = `${lastSpan.text.slice(0, -1)} `;
      }
      const graphWidth = graphSpans.reduce((total, span) => total + span.text.length, 0);
      const subjectWidth = Math.max(1, budget - graphWidth);
      // theme.removed is the palette's warning/attention color (no yellow
      // exists) and is distinct from the copy buffer's prMerged — the mark is a
      // separate mode. The banner replaces the marked row's subject; a ✓ prefix
      // flags each row above it (the commits the rebase will move).
      const isMarked = markIndex !== -1 && index === markIndex;
      const aboveMark = markIndex !== -1 && index < markIndex;
      return (
        <text>
          <span fg={copiedHashes?.has(commit.hash) ? theme.prMerged : theme.modified}>
            {commit.shortHash}
          </span>
          <span> </span>
          {graphSpans.map((span, i) => (
            <span key={i} fg={span.highlight ? theme.text : graphLaneColor(span.author, theme)}>
              {span.text}
            </span>
          ))}
          {isMarked ? (
            <span fg={theme.removed}>
              {padText(fitText(REBASE_BASE_BANNER, subjectWidth), subjectWidth)}
            </span>
          ) : aboveMark ? (
            <>
              <span fg={theme.removed}>✓ </span>
              <span fg={theme.text}>
                {padText(fitText(commit.subject, subjectWidth - 2), Math.max(0, subjectWidth - 2))}
              </span>
            </>
          ) : (
            <span fg={theme.text}>
              {padText(fitText(commit.subject, subjectWidth), subjectWidth)}
            </span>
          )}
        </text>
      );
    },
    [textWidth, theme, graphRows, copiedHashes, markIndex],
  );

  return <ListPanel id="commits" {...props} renderItem={renderCommitRow} />;
}

/** [4b] Reflog — HEAD's reflog, the commits slot's second tab (lazygit's
 *  commits window). Short hash + reflog message; no graph, no date column.
 *  Our own [stage undo]/[stage redo] marks render muted so a glance tells
 *  them apart from real user actions. */
function ReflogPanelComponent({
  copiedHashes,
  ...props
}: ListPanelProps<ReflogRow> & {
  /** Shas in the cherry-pick copy buffer — their short hash renders tinted. */
  copiedHashes?: ReadonlySet<string>;
}) {
  const { theme, width } = props;
  const textWidth = Math.max(1, width - 2);

  const renderReflogRow = useCallback(
    (row: ReflogRow) => {
      const hashWidth = row.shortHash.length;
      const messageWidth = Math.max(1, textWidth - ROW_MARGIN_W - hashWidth - GAP_W);
      const message = fitText(row.message, messageWidth);
      const tag = message.startsWith(UNDO_REFLOG_ACTION)
        ? UNDO_REFLOG_ACTION
        : message.startsWith(REDO_REFLOG_ACTION)
          ? REDO_REFLOG_ACTION
          : null;
      return (
        <text>
          <span fg={copiedHashes?.has(row.sha) ? theme.prMerged : theme.modified}>
            {row.shortHash}
          </span>
          <span> </span>
          {tag ? (
            <>
              <span fg={theme.muted}>{tag}</span>
              <span fg={theme.text}>
                {padText(message.slice(tag.length), Math.max(0, messageWidth - tag.length))}
              </span>
            </>
          ) : (
            <span fg={theme.text}>{padText(message, messageWidth)}</span>
          )}
        </text>
      );
    },
    [textWidth, theme, copiedHashes],
  );

  return <ListPanel id="reflog" {...props} renderItem={renderReflogRow} />;
}

/** [5] Stash — stashed changesets. */
function StashPanelComponent(props: ListPanelProps<StashEntry>) {
  const { theme, width } = props;
  const textWidth = Math.max(1, width - 2);

  const renderStashRow = useCallback(
    (stash: StashEntry) => {
      const summaryWidth = Math.max(1, textWidth - ROW_MARGIN_W);
      return (
        <text fg={theme.text}>{padText(fitText(stash.summary, summaryWidth), summaryWidth)}</text>
      );
    },
    [textWidth, theme],
  );

  return <ListPanel id="stash" {...props} renderItem={renderStashRow} />;
}

export const StatusPanel = memo(StatusPanelComponent);

export const FilesPanel = memo(FilesPanelComponent);
export const WorktreesPanel = memo(WorktreesPanelComponent);
export const SubmodulesPanel = memo(SubmodulesPanelComponent);

export const ExplorerPanel = memo(ExplorerPanelComponent);

export const SearchPanel = memo(SearchPanelComponent);

export const BranchesPanel = memo(BranchesPanelComponent);
export const RemotesPanel = memo(RemotesPanelComponent);
export const TagsPanel = memo(TagsPanelComponent);

export const CommitsPanel = memo(CommitsPanelComponent);
export const ReflogPanel = memo(ReflogPanelComponent);

export const StashPanel = memo(StashPanelComponent);
