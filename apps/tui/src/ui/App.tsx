import nodePath from "node:path";
import type { KeyEvent, MouseEvent, ScrollBoxRenderable, ThemeMode } from "@opentui/core";
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { BRANCH_SORTS, branchCommitHashes, loadBranches, type BranchSort } from "../core/branches";
import type { UpdateAvailable } from "../updateCheck";
import {
  getEntries as getCmdlogEntries,
  getVersion as getCmdlogVersion,
  logAction,
  logCommand,
  subscribe as subscribeCmdlog,
} from "../core/cmdlog";

// Stable no-op subscription for the hidden command-log strip (a fresh
// identity per render would make useSyncExternalStore resubscribe endlessly).
const subscribeNothing = () => () => {};
import { loadTags } from "../core/tags";
import { REMOTE_BRANCH_SORTS, loadRemotes, type RemoteBranchSort } from "../core/remotes";
import { loadCommits } from "../core/commits";
import { GitError, isGitAbortError, runGit } from "../core/gitRunner";
import {
  abortOperation,
  canContinueOperation,
  canSkipOperation,
  continueOperation,
  drainMutations,
  skipOperation,
  subscribeStalledWrite,
  type StalledWrite,
} from "../core/mutations";
import { importLazygitConfig } from "../importLazygit";
import {
  markNotesSeen,
  markOnboardingAnswered,
  markWelcomeSeen,
  onboardingAnswered,
} from "../onboarding";
import { fetchReleaseNotes, notesBetween } from "../changelog";
import { VERSION } from "../version";
import type { CompiledCommand } from "./customCommands";
import { runShellCommandInTerminal } from "./lib/shellCommand";
import { panelViewportRows } from "./lib/panelViewport";
import type { IdentityScope } from "../core/identity";
import { readRebaseStop, readRepoActivity, type RebaseStop } from "../core/repo";
import { forgetShellCommand, readState, recordShellCommand, saveState } from "../core/state";
import { loadStashes } from "../core/stash";
import { loadReflog, type ReflogEntry } from "../core/reflog";
import { loadWorktrees, worktreeForBranch } from "../core/worktrees";
import { loadSubmodules } from "../core/submodules";
import {
  EMPTY_TREE_HASH,
  diffIgnoresWhitespace,
  difftoolCommand,
  hasDiffTool,
  hasParent,
  setIgnoreWhitespace,
  setRenameThreshold,
  type DifftoolTarget,
} from "../core/diffs";
import { findFixupBase } from "../core/fixup";
import { loadStatus, sortStatusEntries, statusCounts } from "../core/status";
import type {
  Branch,
  Commit,
  Remote,
  RepoActivity,
  RepoInfo,
  StashEntry,
  StatusModel,
  Submodule,
  Tag,
  Worktree,
} from "../core/types";
import {
  DEFAULT_AUTO_FETCH_INTERVAL,
  DEFAULT_DIFF_CONTEXT,
  DEFAULT_EXPANDED_PANEL_WEIGHT,
  DEFAULT_RENAME_THRESHOLD,
  DEFAULT_SCROLL_SPEED,
  DEFAULT_SIDEBAR_WIDTH,
  DIFF_CONTEXT_MAX,
  RENAME_THRESHOLD_MAX,
  RENAME_THRESHOLD_MIN,
  SCREEN_MODES,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  type DiffLayoutMode,
  type PullMode,
  type ScreenMode,
  type SidebarSide,
  loadConfig,
  saveKeyOverrides,
} from "../core/config";
import { type RefreshCause, watchRepo } from "../core/watcher";
import { activeSearchClient, destroySearchClients, getSearchClient } from "../search/fffClient";
import { destroyLspClients } from "../lsp/lspClient";
import { clampIndex } from "../lib/list";
import { fitTextEnd } from "../lib/text";
import { copyToClipboard } from "./lib/clipboard";
import { makeRepoSwitch } from "./lib/repoSwitch";
import type { PatchRow } from "./lib/patchLayout";
import { listIgnoredEntries, listRepoFiles } from "../core/blob";
import { fffFilterEntries } from "./lib/fffFilter";
import { allDirPaths, buildFileTreeRows, flatFileRows, parentDirRow } from "./lib/fileTree";
import {
  FILE_STATUS_FILTERS,
  matchesStatusFilter,
  type FileStatusFilter,
} from "./lib/fileStatusFilter";
import { buildRemoteRows, defaultRemoteExpansion, remoteBranchFullName } from "./lib/remoteRows";
import { buildReflogRows, reflogRowAsCommit } from "./lib/reflogRows";
import {
  filterPanelItems,
  INITIAL_SELECTION,
  LIST_PANEL_ORDER,
  NO_FILTERS,
  NO_RANGE_ANCHORS,
  PANEL_DEFS,
  restoreRangeAnchors,
  restoreSelection,
  type PanelFilters,
  type PanelItems,
  type ListPanelId,
  type PanelSelection,
  type RangeAnchors,
  type WindowId,
} from "./panels";
import { PaneErrorBoundary } from "./components/ErrorBoundary";
import { usePatchBuilder } from "./controllers/usePatchBuilder";
import { CommandLogPane } from "./components/CommandLogPane";
import { PatchBuildPane } from "./components/PatchBuildPane";
import { Footer } from "./components/Footer";
import { LogPane } from "./components/LogPane";
import { MainPane } from "./components/MainPane";
import { ReferencesPane } from "./components/ReferencesPane";
import { RebasePlanPane } from "./components/RebasePlanPane";
import { ResolvePane } from "./components/ResolvePane";
import { StagingPane } from "./components/StagingPane";
import { ModalHost } from "./components/ModalHost";
import { Sidebar } from "./components/Sidebar";
import type { ActiveModal, ControllerContext } from "./controllers/context";
import {
  buildFileViewContent,
  buildMainContent,
  cacheMainContent,
  diffTerminalsForPanel,
  mainContentCacheKey,
  readMainContentCache,
  type MainContent,
  type RefHit,
} from "./controllers/mainContent";
import { useDiffingMode } from "./controllers/useDiffingMode";
import { usePathFilter } from "./controllers/usePathFilter";
import { useAutoFetch } from "./controllers/useAutoFetch";
import { useUpdateCheck } from "./controllers/useUpdateCheck";
import { usePrStatus } from "./controllers/usePrStatus";
import { useAbout } from "./controllers/useAbout";
import { useBranchActions, useStashActions } from "./controllers/useBranchActions";
import { useRemoteActions } from "./controllers/useRemoteActions";
import { useUndoActions } from "./controllers/useUndoActions";
import { useTagActions } from "./controllers/useTagActions";
import { useWorktreeActions } from "./controllers/useWorktreeActions";
import { useRecentRepos } from "./controllers/useRecentRepos";
import { useSubmoduleActions } from "./controllers/useSubmoduleActions";
import { useCommitController } from "./controllers/useCommitController";
import { useCustomCommands } from "./controllers/useCustomCommands";
import { useExplorerController } from "./controllers/useExplorerController";
import { useFileActions } from "./controllers/useFileActions";
import { useHistoryActions } from "./controllers/useHistoryActions";
import { useCherryPickBuffer } from "./controllers/useCherryPickBuffer";
import { useRebaseMark } from "./controllers/useRebaseMark";
import { useIdentityController } from "./controllers/useIdentityController";
import { filterThemeIds, IDENTITY_SCOPES, useSettings } from "./controllers/useSettings";
import { useSettingsModal } from "./controllers/useSettingsModal";
import { useSignerUnlock } from "./controllers/useSignerUnlock";
import { useRebasePlanController } from "./controllers/useRebasePlanController";
import { useSearchController } from "./controllers/useSearchController";
import { useResolveController } from "./controllers/useResolveController";
import { useMainSelect } from "./controllers/useMainSelect";
import { useReviewController } from "./controllers/useReviewController";
import { useMainSearch } from "./controllers/useMainSearch";
import { useCodeNav } from "./controllers/useCodeNav";
import { useSelectionCopy } from "./controllers/useSelectionCopy";
import { mainSelectContentWidth, mainSelectionCopyText } from "./lib/mainSelectView";
import { beginPaneResize, descendsFrom, endPaneResize } from "./lib/mouseDrag";
import { sidebarFractionAt } from "./lib/sidebarResize";
import { useStagingController } from "./controllers/useStagingController";
import {
  fileWithinHighlightBudget,
  prefetchHighlightedDiff,
  reclaimHighlighterMemory,
} from "../hunkdiff/ui/diff/useHighlightedDiff";
import { resolveHighlightSides } from "../hunkdiff/opentui/highlightSides";
import { toInternalDiffFile, type InlineNotesByFile } from "../hunkdiff/opentui";
import { notesByFile, renderedReviewFiles } from "./lib/reviewText";
import { createThemePreviewSession } from "./lib/themePreviewSession";
import {
  KEY_BINDINGS,
  bindingDisplay,
  bindingDisplayById,
  contextChain,
  footerHints,
  isConfirmNoKey,
  isConfirmYesKey,
  isEnterKey,
  isEscapeKey,
  isHelpKey,
  isQuitKey,
  isStallAbortKey,
  isStallUnlockKey,
  isUnlockSignerKey,
  matchesBindingId,
  matchesKey,
  matchKeySpec,
  panelJumpTarget,
  setKeyOverrides,
  ALL_PANELS,
  PANEL_ORDER,
  PANEL_TABS,
  slotOf,
  type FocusArea,
  type PanelId,
} from "./keys";
import {
  isThemeSelection,
  resolveDiffTheme,
  withTransparentSurfaces,
  type AutoThemePair,
  type StageTheme,
} from "./theme";

const MIN_TERMINAL_WIDTH = 70;
const MIN_TERMINAL_HEIGHT = 14;
/** Sidebar floor: below this, panel chrome (badges, filter rows) breaks up. */
const SIDEBAR_MIN_COLUMNS = 30;
/** Above this many columns of diff area, render side-by-side like hunk's auto mode. */
const SPLIT_LAYOUT_MIN_WIDTH = 100;
// What each sort actually does, in the menu's muted column — lazygit shows the
// git flag itself, which is the honest description for two of the three.
const BRANCH_SORT_HINTS: Record<string, string> = {
  recency: "last checked out first",
  alphabetical: "--sort=refname",
  date: "--sort=-committerdate",
};
const NOTICE_TIMEOUT_MS = 3000;

/**
 * The branch-log cursor, tagged with the log it was set in (title) and the
 * commit it sits on (hash). Both resolve at read time — no reset effect:
 * another log reads as 0, and a same-log reload re-finds the commit so
 * prepended rows can't silently shift the cherry-pick target.
 */
interface LogCursor {
  title: string | null;
  hash: string | null;
  index: number;
}

const NO_LOG_CURSOR: LogCursor = { title: null, hash: null, index: 0 };

/** The row this cursor means in the given content (0 for any other log). */
function resolveLogCursor(cursor: LogCursor, content: MainContent): number {
  if (content.kind !== "log" || cursor.title !== content.title) {
    return 0;
  }
  const byHash = cursor.hash
    ? content.commits.findIndex((commit) => commit.hash === cursor.hash)
    : -1;
  // The tagged commit can vanish (rebase, drop): fall back to the clamped row.
  return byHash >= 0 ? byHash : clampIndex(cursor.index, content.commits.length);
}

/**
 * The references list's cursor, anchored by (title, path, line) so it survives
 * a refresh — resolveRefCursor re-finds the hit by path+line, else clamps the
 * index. `index` addresses the HIT list (file-header rows are excluded from
 * that space). Mirrors LogCursor exactly.
 */
interface RefCursor {
  title: string | null;
  path: string | null;
  line: number | null;
  index: number;
}

const NO_REF_CURSOR: RefCursor = { title: null, path: null, line: null, index: 0 };

/** The hit-index this cursor means in the given content (0 for any other list). */
function resolveRefCursor(cursor: RefCursor, content: MainContent): number {
  if (content.kind !== "references" || cursor.title !== content.title) {
    return 0;
  }
  const byAnchor =
    cursor.path !== null && cursor.line !== null
      ? content.hits.findIndex((hit) => hit.path === cursor.path && hit.line === cursor.line)
      : -1;
  return byAnchor >= 0 ? byAnchor : clampIndex(cursor.index, content.hits.length);
}

/**
 * The commits-panel title override, composing the cherry-pick copy count with
 * the custom-patch/diffing indicator (both transient signals that claim the
 * title row from the Commits · Reflog tab strip). The patch/diff indicator
 * leads — its sha/label tail must never be the part fitText truncates (the
 * move-prompt principle) — and the copied count yields entirely while the
 * range badge shares the row: at sidebar width both fit only as "Commits · 2.",
 * which reads as noise, and the sha tint keeps showing membership until the
 * range resolves. Undefined when nothing is active — the tab strip shows.
 */
function commitsPanelTitle(opts: {
  copiedCount: number;
  rangeBadgeVisible: boolean;
  patchShort?: string;
  diffLabel?: string;
  pathFilterLabel?: string;
  markedBaseShort?: string;
}): string | undefined {
  const parts: string[] = [];
  if (opts.patchShort !== undefined) {
    parts.push(`patch @ ${opts.patchShort}`);
  } else if (opts.diffLabel !== undefined) {
    parts.push(`diff @ ${opts.diffLabel}`);
  } else if (opts.pathFilterLabel !== undefined) {
    parts.push(`-- ${opts.pathFilterLabel}`);
  }
  if (opts.copiedCount > 0 && !opts.rangeBadgeVisible) {
    parts.push(`${opts.copiedCount} copied`);
  }
  // The mark's ↑ echoes the row banner (rebase UP from here) so the mode reads
  // the same whether the marked row is on screen or scrolled out.
  if (opts.markedBaseShort !== undefined) {
    parts.push(`↑ ${opts.markedBaseShort}`);
  }
  return parts.length > 0 ? `Commits · ${parts.join(" · ")}` : undefined;
}

/**
 * The app shell. Domain logic lives in src/ui/controllers/*; this component
 * owns state (data, selection, focus, the single modal slot, main-pane
 * content), the keyboard dispatch, and layout. See CLAUDE.md.
 */
export function App({
  repo,
  theme: initialTheme,
  initialThemeSelection,
  initialThemeAuto = {},
  initialDiffLayout = "auto",
  initialWrap = true,
  initialSidebarWidth = DEFAULT_SIDEBAR_WIDTH,
  initialSidebarSide = "left",
  initialExpandFocusedPanel = false,
  initialExpandedPanelWeight = DEFAULT_EXPANDED_PANEL_WEIGHT,
  initialScreenMode = "normal",
  initialDiffContext = DEFAULT_DIFF_CONTEXT,
  initialRenameThreshold = DEFAULT_RENAME_THRESHOLD,
  initialScrollSpeed = DEFAULT_SCROLL_SPEED,
  initialConfirmOnQuit = false,
  initialTransparentBackground = false,
  initialFileTree = false,
  initialCommandLog = false,
  initialCommitGraph = true,
  initialAutoFetch = true,
  initialDisableForcePushing = false,
  initialAutoFetchInterval = DEFAULT_AUTO_FETCH_INTERVAL,
  initialUpdateCheck = true,
  checkUpdate,
  initialPullMode = "auto",
  initialBranchSort = "date",
  initialRemoteBranchSort = "date",
  initialCodeNav = true,
  initialWorktreeDefaultPath,
  initialServices,
  initialExplorerIgnored = true,
  onSwitchRepo,
  onEnterRepo,
  onPopRepo,
  repoStackDepth = 0,
  keyOverrides: initialKeyOverrides = {},
  initialCustomCommands = [],
  initialNotice = null,
  initialKeyConflict = null,
  initialLazygitConfig = null,
  initialNotesSince,
  initialWelcome = false,
  onQuit,
}: {
  repo: RepoInfo;
  /** Resolved startup theme; the settings modal can switch it live. */
  theme: StageTheme;
  /** The picked selection when it isn't the resolved id — i.e. "auto". */
  initialThemeSelection?: string;
  /** Config themeLight/themeDark targets for the auto selection. */
  initialThemeAuto?: AutoThemePair;
  initialDiffLayout?: DiffLayoutMode;
  initialWrap?: boolean;
  /** Sidebar width as a fraction of the terminal width. */
  initialSidebarWidth?: number;
  /** Which side of the terminal the sidebar sits on (config `sidebarSide`). */
  initialSidebarSide?: SidebarSide;
  /** Grow the focused panel's share of the sidebar (config `expandFocusedPanel`). */
  initialExpandFocusedPanel?: boolean;
  /** The multiplier that growth applies (config `expandedPanelWeight`). */
  initialExpandedPanelWeight?: number;
  /** Screen mode to start in (config `screenMode`). */
  initialScreenMode?: ScreenMode;
  /** Context lines around view-diff hunks. */
  initialDiffContext?: number;
  /** Rename-detection similarity threshold, percent (the )/( nudge, settings row). */
  initialRenameThreshold?: number;
  /** Rows one j/k scrolls the main diff pane. */
  initialScrollSpeed?: number;
  /** Ask before quitting on q (ctrl+c always quits immediately). */
  initialConfirmOnQuit?: boolean;
  /** Stop painting neutral surfaces (terminal transparency shows through). */
  initialTransparentBackground?: boolean;
  /** Files panel as a collapsible directory tree instead of flat paths. */
  initialFileTree?: boolean;
  /** Show the command-log strip at startup (@ toggles it for the session). */
  initialCommandLog?: boolean;
  /** Graph lanes in the commits panel (the settings row toggles it live). */
  initialCommitGraph?: boolean;
  /** Background fetch on (the settings row toggles it live). */
  initialAutoFetch?: boolean;
  initialDisableForcePushing?: boolean;
  /** Seconds between background fetches (config-file only; the config-editor
   *  reload applies changes live — it seeds useSettings state). */
  initialAutoFetchInterval?: number;
  /** Launch-time release check (the settings "Update check" row toggles it). */
  initialUpdateCheck?: boolean;
  /** Seam for the tests: the real checker talks to github.com and is throttled
   *  by a state file in the user's config dir, neither of which belongs in a
   *  test run. Defaults to the real one. */
  checkUpdate?: () => Promise<UpdateAvailable | null>;
  /** How pull integrates upstream work; "auto" defers to git's own config. */
  initialPullMode?: PullMode;
  initialBranchSort?: BranchSort;
  initialRemoteBranchSort?: RemoteBranchSort;
  /** Code navigation master switch (the settings "Code nav" row toggles live). */
  initialCodeNav?: boolean;
  /** Default parent dir offered for new worktrees (config-file only). */
  initialWorktreeDefaultPath?: string;
  /** Custom forge hosts for the browser/PR verbs (config-file only). */
  initialServices?: Record<string, string>;
  /** Gitignored entries (greyed) in the explorer; settings row toggles live. */
  initialExplorerIgnored?: boolean;
  /** Session's switch: re-points the whole App at another worktree — or, for
   *  the recent-repos picker, another repository — (remount). Returns an error
   *  message instead of switching when the target is bad; `notice` overrides
   *  the worktree wording of the new session's initial notice. */
  onSwitchRepo?: (path: string, label: string, notice?: string) => Promise<string | null>;
  /** Session's descent into a submodule: pushes the current root and re-points
   *  the App (remount). Returns an error message instead of entering on failure. */
  onEnterRepo?: (path: string, label: string) => Promise<string | null>;
  /** Session's pop back to the superproject (the top-level esc fallback). */
  onPopRepo?: () => Promise<string | null>;
  /** How many superprojects deep this session is (>0 enables the esc pop). */
  repoStackDepth?: number;
  /** Validated key overrides from config.json (the recorder edits them live). */
  keyOverrides?: Record<string, string>;
  /** Compiled custom commands from config.json (recompiled on reload). */
  initialCustomCommands?: CompiledCommand[];
  /** A notice to show at startup (e.g. custom-command config errors). */
  initialNotice?: string | null;
  /** A config keybinding COLLISION found at boot: the app started on defaults
   *  (setKeyOverrides is all-or-nothing) and offers to fix it. Typos exit in
   *  main.tsx instead — nothing in here could fix those. */
  initialKeyConflict?: { victim: string; burier: string; overrideId: string } | null;
  /** A lazygit config found on first run: OFFER to import it, never do it
   *  unasked. Null once onboarding has been answered (state.json). */
  initialLazygitConfig?: string | null;
  /** First run of a welcome this build has not shown yet (onboarding.ts).
   *  Independent of the lazygit offer above — both can be true, welcome first. */
  /** The version this user was last told about, when this build is newer
   *  (onboarding.ts). Undefined for a new user and for an up-to-date one. */
  initialNotesSince?: string;
  initialWelcome?: boolean;
  onQuit: () => void;
}) {
  const terminal = useTerminalDimensions();
  const renderer = useRenderer();
  const mainScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const stagingScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const resolveScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const planScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const helpScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const changelogScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const cmdlogScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const patchScrollRef = useRef<ScrollBoxRenderable | null>(null);

  // ── data ────────────────────────────────────────────────────────────────────

  const [status, setStatus] = useState<StatusModel | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [remotes, setRemotes] = useState<Remote[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  // Which tab each tabbed slot is showing; unset = the slot's own first tab.
  const [activeTabs, setActiveTabs] = useState<Partial<Record<PanelId, PanelId>>>({});
  const [commits, setCommits] = useState<Commit[]>([]);
  const [reflogEntries, setReflogEntries] = useState<ReflogEntry[]>([]);
  const [stashes, setStashes] = useState<StashEntry[]>([]);
  // State+ref lockstep: handlers (checkout/delete/ff guards) read the ref so a
  // batched keypress can't act on a stale snapshot; the state drives the
  // branches-panel worktree markers.
  const [worktrees, setWorktrees] = useState<Worktree[]>([]);
  const worktreesRef = useRef<Worktree[]>([]);
  const [submodules, setSubmodules] = useState<Submodule[]>([]);
  const [repoPaths, setRepoPaths] = useState<string[]>([]);
  // The explorer's ignored layer: top entries from git (--directory collapses
  // fully-ignored dirs), plus lazily-read children of EXPANDED ignored dirs.
  const [ignoredListing, setIgnoredListing] = useState<{ dirs: string[]; files: string[] }>({
    dirs: [],
    files: [],
  });
  const [activity, setActivity] = useState<RepoActivity>("normal");
  const [rebaseStop, setRebaseStop] = useState<RebaseStop | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  // The class of the LATEST bump, read by the loader effect when it fires.
  // A ref (not state) so the effect keyed on refreshToken reads the value set
  // by the SAME bump without a second dependency; it is always written before
  // the refreshToken setState that schedules the effect. Defaults "full" so the
  // initial mount (and any bump-less repo remount) loads all 10 loaders.
  const refreshCauseRef = useRef<RefreshCause>("full");
  // A separate monotonic counter for the fff reindex: it advances ONLY when a
  // refresh carried a working-tree file write (worktreeTouched), so a
  // commit/stage/fetch (index- or ref-only) never triggers a ~0.5s native
  // rescan while a checkout/reset/merge always does. refreshToken still bumps on
  // every refresh — phase 1's content cache keys off it.
  const [reindexToken, setReindexToken] = useState(0);
  // With no live watcher there is no worktreeTouched signal at all — the gate
  // would freeze the fff index forever. Degraded mode falls back to the old
  // every-bump reindex, trading redundant rescans for correctness.
  const watchDegradedRef = useRef(false);
  const bumpRefresh = useCallback(
    (signal?: { cause?: RefreshCause; worktreeTouched?: boolean }) => {
      // UNION, never last-write-wins: two bumps can land in one React batch
      // (one loader-effect run). A "worktree" bump must not downgrade a
      // pending "full" — the effect consumes the ref and resets it to the
      // "worktree" floor, so "full" here sticks until a run has served it.
      if ((signal?.cause ?? "full") === "full") {
        refreshCauseRef.current = "full";
      }
      if (signal?.worktreeTouched || watchDegradedRef.current) {
        setReindexToken((token) => token + 1);
      }
      setRefreshToken((token) => token + 1);
    },
    [],
  );

  const [focus, setFocus] = useState<FocusArea>("files");
  // Read beside `focus` in the geometry block: together they decide which area
  // grows and which one is hidden.
  const [screenMode, setScreenMode] = useState<ScreenMode>(initialScreenMode);
  // A cross-side select range cannot exist in split (the model addresses
  // (row, side)), so an INCIDENTAL width change — +/_ or a resize — must not
  // destroy one: auto layout holds the resolution the range was built under
  // until it collapses or the mode exits. Written by an effect far below, not
  // read from the select controller directly: that controller CONSUMES the
  // geometry resolved here, so reading it here would close the cycle.
  const [pinnedAutoLayout, setPinnedAutoLayout] = useState<"split" | "stack" | null>(null);
  // The command-log strip's focus is a MODE (isolated key context), not a
  // FocusArea: the sidebar/main focus survives underneath, so esc returns
  // exactly where the user was.
  const [cmdlogFocused, setCmdlogFocused] = useState(false);
  const [contentSource, setContentSource] = useState<PanelId>("files");
  const [selection, setSelectionState] = useState<PanelSelection>(INITIAL_SELECTION);
  // State+ref lockstep (the applyModal idiom): the range-select anchor reads
  // the CURSOR at keypress time, and batched keystrokes ("jv" from key
  // repeat) must anchor at where the previous handler moved it, not this
  // render's snapshot. Every selection write goes through setSelection.
  const selectionRef = useRef(selection);
  const setSelection = (updater: (current: PanelSelection) => PanelSelection) => {
    selectionRef.current = updater(selectionRef.current);
    setSelectionState(selectionRef.current);
  };
  // Range-select anchors (lazygit's v / shift+j). Same lockstep, same reason:
  // a batched "vd" must see the anchor v just set. Ranges are DERIVED from
  // anchor+cursor, so plain j/k extends an active range with no extra state.
  const [rangeAnchors, setRangeAnchorsState] = useState<RangeAnchors>(NO_RANGE_ANCHORS);
  const rangeAnchorsRef = useRef(rangeAnchors);
  const setRangeAnchors = (updater: (current: RangeAnchors) => RangeAnchors) => {
    rangeAnchorsRef.current = updater(rangeAnchorsRef.current);
    setRangeAnchorsState(rangeAnchorsRef.current);
  };

  const [mainContent, setMainContent] = useState<MainContent>({
    kind: "empty",
    title: "stage",
    message: "loading repository…",
  });
  // The full-diff escape hatch (main.fullDiff / the `M` key): when a view is
  // cut at the display budget, rebuild THAT view with the circuit-breaker
  // ceiling. View-scoped — a dedicated effect (below) resets it on any
  // selection/source change, so it applies to the view the user asked to
  // expand, never globally. Never cached (a full build is rare and huge).
  const [fullBudget, setFullBudget] = useState(false);
  // Code navigation (LSP go-to-definition) jump chain. `lspJump` masks the
  // panel-derived content with an inplace worktree file view of the jumped-to
  // path (the search-palette landing shape); `jumpStack` holds the FROM
  // positions ctrl+o walks back through. Both cleared when the user navigates
  // away (the invalidation effect); a refresh legitimately rebuilds the jump
  // view through the cache key.
  const [lspJump, setLspJump] = useState<{ path: string; line: number } | null>(null);
  const lspJumpRef = useRef(lspJump);
  lspJumpRef.current = lspJump;
  const [jumpStack, setJumpStack] = useState<
    Array<{ path: string; line: number; character: number }>
  >([]);
  const jumpStackRef = useRef(jumpStack);
  jumpStackRef.current = jumpStack;
  // Vim's forward half of the jump list (tab / ctrl+i). The invariant, with
  // `current` = where the cursor is right now:
  //   ctrl+o : forward.push(current); goto jumpStack.pop()
  //   tab    : jumpStack.push(current); goto forward.pop()
  // so A→B→C→D then ctrl+o then tab returns to D with [A,B,C] intact. Any NEW
  // jump (a g/s landing) clears it, and it is cleared everywhere the back stack
  // is — a stale forward entry that tab could resurrect is worse than none.
  const forwardStackRef = useRef<Array<{ path: string; line: number; character: number }>>([]);
  // One-shot focus override: when ctrl+o pops back to the origin, the panel
  // content re-derives WITHOUT the FROM line baked in — the content effect
  // spreads this focusLine onto the served/rebuilt content (never caching the
  // spread copy) so the reader lands where they left.
  const pendingFocusRef = useRef<{ line: number; character: number } | null>(null);
  // Cursor inside the branch-log main view (cherry-pick target). See
  // LogCursor: reads resolve against the current content, so there is no
  // reset effect to keep in sync. The ref mirrors the state (settings-cycle
  // idiom) so handlers batched into one tick read what the previous handler
  // set, not this render's value.
  const [logCursorState, setLogCursorState] = useState(NO_LOG_CURSOR);
  const logCursorRef = useRef(logCursorState);

  // References results (r on an identifier). Produced imperatively by useCodeNav
  // (never a panel selection, never cached): the content effect short-circuits
  // to build the references view when this is set. `from` is the launch position
  // captured while the identifier cursor was still LIVE (A1) — references.pick
  // routes it through applyDefinition. State + ref (the lspJump idiom): the
  // effect depends on the state; handlers read the ref within one tick.
  const [refsView, setRefsView] = useState<{
    symbol: string;
    hits: RefHit[];
    from: { path: string; line: number; character: number };
  } | null>(null);
  const refsViewRef = useRef(refsView);
  refsViewRef.current = refsView;
  // The references list's cursor (RefCursor); the ref mirrors the state so
  // handlers batched into one tick read what the previous one set.
  const [refCursorState, setRefCursorState] = useState(NO_REF_CURSOR);
  const refCursorRef = useRef(refCursorState);

  const [activeModal, setActiveModalState] = useState<ActiveModal | null>(null);
  // State+ref lockstep (the settings-cycle idiom): keystrokes batched into
  // one tick (key repeat, paste, fast typing over a slow PTY) must gate and
  // branch on what the PREVIOUS handler set, not this render's snapshot —
  // e.g. `/rose` typed into the theme filter arrives as one chunk, and every
  // letter after the `/` must already see filterEditing=true. All modal
  // writes go through applyModal so the ref can never drift.
  const activeModalRef = useRef<ActiveModal | null>(null);
  const applyModal = (updater: (current: ActiveModal | null) => ActiveModal | null) => {
    const next = updater(activeModalRef.current);
    activeModalRef.current = next;
    setActiveModalState(next);
  };
  const [notice, setNotice] = useState<string | null>(initialNotice);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [customCommands, setCustomCommands] = useState<CompiledCommand[]>(initialCustomCommands);

  useEffect(() => {
    // A seeded startup notice (e.g. a custom-command config error) bypasses
    // showNotice's timer — arm it here so it doesn't pin the footer forever.
    if (initialNotice) {
      noticeTimerRef.current = setTimeout(() => setNotice(null), NOTICE_TIMEOUT_MS);
    }
    // A boot-time collision is not a notice that can time out: the app is
    // running on DEFAULTS until it is resolved, so it opens the modal.
    // Guarded on the SESSION, not the mount: Session remounts <App> per repo
    // (key={repo.root}) while these props were computed once at launch, so
    // without this a repo switch re-asks questions already answered.
    if (initialKeyConflict) {
      openKeyConflictModal();
    } else if (onboardingAnswered()) {
      // Answered earlier in this process — nothing to ask.
    } else if (initialNotesSince !== undefined) {
      // BEHIND, not new: the welcome's branch is for someone who has never
      // been shown anything (onboarding.ts). Fetched rather than blocking the
      // launch on it — the modal opens when the notes land, or never, which is
      // the same non-event a failed update check is.
      void (async () => {
        const all = await fetchReleaseNotes();
        if (all === null) {
          // No notes to show, but the anchor still moves: otherwise every
          // launch re-fetches for a version whose notes are not published.
          void markNotesSeen();
          return;
        }
        const crossed = notesBetween(all, initialNotesSince, VERSION);
        if (crossed.length === 0) {
          void markNotesSeen();
          return;
        }
        openModal({ kind: "changelog", notes: crossed, onDismiss: dismissChangelog });
      })();
    } else if (initialWelcome) {
      // Welcome FIRST, then the import offer if there is one: a lazygit user
      // is still new to stage, and answering "import my keymap" teaches them
      // nothing about the app. dismissWelcome hands over to the offer.
      openModal({ kind: "welcome", onDismiss: dismissWelcome });
    } else if (initialLazygitConfig) {
      // Only when there is no conflict to fix first: two boot modals would
      // stack, and the keymap one is the blocking problem.
      openLazygitImportModal();
    }
    return () => {
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current);
      }
    };
  }, [initialNotice, initialKeyConflict, initialLazygitConfig, initialWelcome, initialNotesSince]);

  const showNotice = (text: string) => {
    setNotice(text);
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = setTimeout(() => setNotice(null), NOTICE_TIMEOUT_MS);
  };

  const clearNotice = () => {
    setNotice(null);
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  };

  const reportError = (error: unknown) => {
    // A cancellation is not a failure: the aborted read's caller already stays
    // quiet, and an aborted WRITE's notice is the one the abort itself showed.
    if (isGitAbortError(error)) {
      return;
    }
    // A failing pull/fetch front-loads transfer noise ("From <url>…") before
    // the real failure line — prefer git's own fatal:/error: line over line 1.
    // Deliberately GLOBAL (every GitError notice): safe because runGit pins
    // LC_ALL=C, so the prefixes are stable; trade-off accepted for remote:
    // auth lines, whose fatal: tail still names the URL and status.
    const gitFailureLine = (text: string) => {
      const lines = text.split("\n");
      return (
        lines.find((line) => line.startsWith("fatal:") || line.startsWith("error:")) ?? lines[0]!
      );
    };
    const message =
      error instanceof GitError
        ? gitFailureLine(error.message)
        : error instanceof Error
          ? error.message
          : String(error);
    showNotice(`✗ ${message}`);
  };

  // Which binding ids carry config overrides: state, not the prop, because a
  // config-in-$EDITOR reload or the recorder can change it mid-session.
  // hintsVersion bumps alongside — KEY_BINDINGS is module state outside
  // React, so memoized hint derivations need an explicit recompute signal.
  // The LIVE override map (state+ref lockstep: recorder actions batched into
  // one tick must build on the previous write). Object.keys feeds the keys
  // tab; the whole map is what setKeyOverrides re-validates on every change.
  // (hintsVersion below is the render-world signal that the module-level
  // binding table was rebuilt.)
  const [keyOverrides, setKeyOverridesState] =
    useState<Record<string, string>>(initialKeyOverrides);
  const keyOverridesRef = useRef(keyOverrides);
  const applyKeyOverridesState = (next: Record<string, string>) => {
    keyOverridesRef.current = next;
    setKeyOverridesState(next);
  };
  const [hintsVersion, setHintsVersion] = useState(0);

  // The terminal's light/dark mode, mirrored from the renderer for the "auto"
  // theme selection. State+ref lockstep: handlers resolve against the ref,
  // while the STATE makes the mode render-reactive — the theme-tab preview
  // of the auto row derives from it, and without a state write a live mode
  // flip while previewing (committed theme concrete → no theme.set) would
  // leave the painted preview stale until an unrelated keypress.
  const [themeMode, setThemeMode] = useState(renderer.themeMode);
  const themeModeRef = useRef(themeMode);
  const getThemeMode = useCallback(() => themeModeRef.current, []);

  // Live-cyclable preferences (state+ref pairs, settings rows, cycle dispatch)
  // live in the controller; the shell reads the values for layout and hands
  // the refs to consumers that need same-tick reads (staging controller).
  const settings = useSettings(
    {
      theme: initialTheme,
      // A typo'd --theme/config id resolved to a fallback: the SELECTION must
      // be the fallback too, or the theme tab's checkmark points at nothing.
      themeSelection:
        initialThemeSelection && isThemeSelection(initialThemeSelection)
          ? initialThemeSelection
          : initialTheme.id,
      themeAuto: initialThemeAuto,
      diffLayout: initialDiffLayout,
      wrap: initialWrap,
      sidebarWidth: initialSidebarWidth,
      sidebarSide: initialSidebarSide,
      expandFocusedPanel: initialExpandFocusedPanel,
      expandedPanelWeight: initialExpandedPanelWeight,
      diffContext: initialDiffContext,
      renameThreshold: initialRenameThreshold,
      scrollSpeed: initialScrollSpeed,
      confirmOnQuit: initialConfirmOnQuit,
      transparentBackground: initialTransparentBackground,
      fileTree: initialFileTree,
      commandLog: initialCommandLog,
      commitGraph: initialCommitGraph,
      autoFetch: initialAutoFetch,
      disableForcePushing: initialDisableForcePushing,
      autoFetchInterval: initialAutoFetchInterval,
      updateCheck: initialUpdateCheck,
      pullMode: initialPullMode,
      branchSort: initialBranchSort,
      remoteBranchSort: initialRemoteBranchSort,
      codeNav: initialCodeNav,
      worktreeDefaultPath: initialWorktreeDefaultPath,
      services: initialServices,
      explorerIgnored: initialExplorerIgnored,
    },
    Object.keys(keyOverrides),
    reportError,
    getThemeMode,
  );
  const onThemeModeChange = settings.onThemeModeChange;
  useEffect(() => {
    // The renderer answers its OSC 11 query (and re-queries on terminal
    // color-scheme change notifications) after mount; while the committed
    // selection is "auto", each answer re-resolves the theme live.
    const handleThemeMode = (mode: ThemeMode | null) => {
      themeModeRef.current = mode;
      setThemeMode(mode);
      onThemeModeChange();
    };
    renderer.on("theme_mode", handleThemeMode);
    // An answer that landed between the ref init and this subscription would
    // otherwise be missed entirely (the event already fired).
    if (renderer.themeMode !== themeModeRef.current) {
      handleThemeMode(renderer.themeMode);
    }
    return () => {
      renderer.off("theme_mode", handleThemeMode);
    };
  }, [renderer, onThemeModeChange]);
  // The theme-tab preview is DERIVED from the modal cursor, never stored:
  // closing the modal (or leaving the tab) falls back to the committed theme
  // by construction, and batched keystrokes cannot desync cursor and theme.
  let previewThemeId: string | undefined;
  if (activeModal?.kind === "settings" && activeModal.tab === "theme") {
    const ids = filterThemeIds(activeModal.filter);
    previewThemeId = ids[clampIndex(activeModal.selectedIndex, ids.length)];
  }
  // Theme resolution caches per id, so the memos below keep firing only on
  // actual theme changes.
  const baseTheme = previewThemeId
    ? settings.previewTheme(previewThemeId, themeMode)
    : settings.theme.value;
  // The DISPLAYED theme: the transparency toggle is a view over the resolved
  // theme, never baked into it — the cached theme objects stay pristine and
  // the toggle applies live without re-resolving.
  const theme = useMemo(
    () => (settings.transparentBackground.value ? withTransparentSurfaces(baseTheme) : baseTheme),
    [baseTheme, settings.transparentBackground.value],
  );
  // Same id, same transparency, for the vendored diff renderer.
  const diffTheme = useMemo(
    () => resolveDiffTheme(baseTheme.id, settings.transparentBackground.value),
    [baseTheme.id, settings.transparentBackground.value],
  );
  const diffLayoutMode = settings.diffLayout.value;
  // Pane geometry, resolved ONCE and early: the diff layout is not only what
  // the render paints with, it is an input to the select cursor's row map, the
  // search's match ORDER and code nav's column mapping — three controllers
  // created below that each need the value the pane will actually use. Three
  // copies of this width formula used to sit in their dep bags, agreeing only
  // by inspection.
  // The floor keeps panel chrome (badges, filter rows) intact on small
  // terminals; the configured fraction otherwise wins — no upper cap, the
  // setting would silently lie on wide terminals.
  const normalSidebarWidth = Math.max(
    SIDEBAR_MIN_COLUMNS,
    Math.floor(terminal.width * settings.sidebarWidth.value),
  );
  // `focus === "main"` covers every main-pane MODE too (staging, resolve, plan,
  // patch, select all set it on entry). With main focused, half and full are
  // deliberately identical — that is lazygit's behavior, probed on 0.58.1.
  const mainFocused = focus === "main";
  const sidebarVisible = screenMode === "normal" || !mainFocused;
  const mainVisible = screenMode !== "full" || mainFocused;
  const sidebarWidth = !sidebarVisible
    ? 0
    : !mainVisible
      ? terminal.width
      : screenMode === "half"
        ? Math.max(SIDEBAR_MIN_COLUMNS, Math.floor(terminal.width / 2))
        : normalSidebarWidth;
  // A HIDDEN main pane keeps its normal width rather than zero: the content
  // model (wrap, row windowing, split eligibility, the select cursor's row map)
  // is built from this whether or not the pane renders, and a zero width makes
  // every one of those layouts degenerate.
  const mainWidth = !mainVisible
    ? terminal.width - normalSidebarWidth - 1
    : terminal.width - sidebarWidth - (sidebarVisible ? 1 : 0);
  const autoLayout = mainWidth - 2 >= SPLIT_LAYOUT_MIN_WIDTH ? "split" : "stack";
  // An explicit split/stack never reads the pin: choosing a layout by hand is a
  // DECISION, and it wins over a live selection (which the select controller
  // then closes with its own notice). Only the incidental case defers.
  const diffLayout = diffLayoutMode === "auto" ? (pinnedAutoLayout ?? autoLayout) : diffLayoutMode;
  const sidebarSide = settings.sidebarSide.value;
  const wrapLines = settings.wrap.value;
  const diffContext = settings.diffContext.value;
  const scrollSpeed = settings.scrollSpeed.value;
  const confirmOnQuit = settings.confirmOnQuit.value;

  // The divider drag, tracked HERE rather than on the divider box: a
  // one-column target loses the pointer on the first cell of motion, and
  // OpenTUI then captures whatever pane the pointer moved onto. Its events
  // still bubble to the root box, which is what these handlers hang off; the
  // panes' own click handlers ask paneResizing() whether the release was
  // theirs (mouseDrag.ts).
  // The column the press landed on, or null between gestures; a drag that
  // never left that column is a CLICK, and must not write a width.
  const sidebarResizeFrom = useRef<number | null>(null);
  const applySidebarResize = (x: number) => {
    const next = sidebarFractionAt(x, {
      terminalWidth: terminal.width,
      side: sidebarSide,
      minColumns: SIDEBAR_MIN_COLUMNS,
      minFraction: SIDEBAR_WIDTH_MIN,
      maxFraction: SIDEBAR_WIDTH_MAX,
    });
    if (next === null) {
      return false; // a terminal too narrow to hold both bounds
    }
    if (next !== settings.sidebarWidth.ref.current) {
      settings.sidebarWidth.set(next);
    }
    return true;
  };
  const startSidebarResize = (event: MouseEvent) => {
    if (screenMode !== "normal") {
      return; // half/full size the sidebar themselves — a drag would move nothing
    }
    // Keeps the root box's stale-gesture reset (below) off this fresh one.
    event.stopPropagation();
    sidebarResizeFrom.current = event.x;
    beginPaneResize();
  };
  const dragSidebarResize = (event: MouseEvent) => {
    if (sidebarResizeFrom.current !== null) {
      applySidebarResize(event.x);
    }
  };
  /** Release: the last column wins and the width reaches config.json. Runs on
   *  the FIRST of the two mouse-ups the gesture produces (the captured pane's,
   *  then the row's) — clearing the ref makes the second a no-op. */
  const endSidebarResize = (event: MouseEvent) => {
    const from = sidebarResizeFrom.current;
    if (from === null) {
      return;
    }
    sidebarResizeFrom.current = null;
    endPaneResize();
    if (event.x === from) {
      return; // a click on the gap: no width was chosen, so none is stored
    }
    if (applySidebarResize(event.x)) {
      settings.persistSidebarWidth();
    }
  };

  // renameThreshold is MODULE state in core/diffs (read at spawn time, like
  // whitespace — not a reactive loader arg the way diffContext is), so every
  // value change must be pushed to the module AND force a reload: the )/( nudge,
  // the settings-row cycle, and a config-editor reload all funnel through here.
  // The mount pass only seeds the module — the first data load already carries
  // the initial value, so it skips the redundant refresh.
  const renameThresholdApplied = useRef(false);
  useEffect(() => {
    setRenameThreshold(settings.renameThreshold.value);
    if (renameThresholdApplied.current) {
      bumpRefresh();
    }
    renameThresholdApplied.current = true;
  }, [settings.renameThreshold.value, bumpRefresh]);

  // The branch orders are loader ARGS read through refs at spawn time, so a
  // change made anywhere but the `s` menus — the settings rows, a config-editor
  // reload — would sit invisible until some unrelated refresh happened to fire.
  // Same shape as renameThreshold above: the mount pass only seeds.
  const branchSortApplied = useRef(false);
  useEffect(() => {
    if (branchSortApplied.current) {
      bumpRefresh();
    }
    branchSortApplied.current = true;
  }, [settings.branchSort.value, settings.remoteBranchSort.value, bumpRefresh]);

  // ── highlighter memory reclaim after a theme-picker crawl ────────────────
  // Every previewed theme and scrolled-past language stays resident FOREVER in
  // @pierre's shared Shiki highlighter (grammars + themes + wasm engine). A
  // ~65-theme settings crawl leaves all of them loaded. When such a crawl
  // closes we dispose the highlighter and flush the result cache, then re-warm
  // the active theme for the currently visible files so the next paint serves
  // fresh spans. A mounted diff never degrades to plain text across this — its
  // committed spans live in React state (see reclaimHighlighterMemory).
  const mainContentRef = useRef(mainContent);
  mainContentRef.current = mainContent;
  /**
   * The inline review cards the main pane is currently rendering, routed by
   * HunkDiffFile.id. Cards are ROWS, so every geometry consumer (select mode,
   * code nav, in-view search, the mouse-copy map) must measure with them or it
   * addresses a render that never happened.
   *
   * A REF, filled below once reviewCtl exists: the mouse-copy resolver is
   * created above the controller and would otherwise read it in TDZ. The
   * getters below all run on an event, long after render.
   */
  const reviewNotesRef = useRef<InlineNotesByFile | undefined>(undefined);
  const reviewNotes = () => reviewNotesRef.current;
  const themePreviewSessionRef = useRef(createThemePreviewSession());
  const settingsWasOpenRef = useRef(false);
  const settingsModalOpen = activeModal?.kind === "settings";

  const reclaimVisibleHighlights = useCallback(async () => {
    try {
      const content = mainContentRef.current;
      // The COMMITTED theme — the preview is gone the moment the picker closes.
      const activeDiffTheme = resolveDiffTheme(
        settings.theme.ref.current.id,
        settings.transparentBackground.ref.current,
      );
      await reclaimHighlighterMemory();
      const fileViewStyle = content.kind === "diff" ? content.fileView : undefined;
      const files =
        content.kind === "diff"
          ? content.sections.flatMap((section) => section.files)
          : content.kind === "commit"
            ? content.files
            : [];
      // Prewarm BUDGET: warm what the reader is plausibly looking at, not the
      // whole view. Unbounded, a 250-file tree view re-highlighted everything
      // after the dispose and COST more heap than the reclaim freed (probed:
      // +75MB RSS). Files render top-down, so the first rows-worth covers the
      // viewport; anything past it lazy-highlights on scroll, same as a cache
      // miss.
      let prewarmRowsLeft = 5000;
      for (const file of files) {
        if (prewarmRowsLeft <= 0) {
          break;
        }
        // Match the mounted body's cache key exactly (HunkDiffBody): same
        // internal file, same theme object, same highlight sides — otherwise
        // the prewarm warms a key nothing reads.
        const sides = resolveHighlightSides(fileViewStyle, file.stats?.deletions);
        const internal = toInternalDiffFile(file);
        if (!fileWithinHighlightBudget(internal, sides)) {
          continue;
        }
        prewarmRowsLeft -=
          (internal.metadata.deletionLines?.length ?? 0) +
          (internal.metadata.additionLines?.length ?? 0);
        void prefetchHighlightedDiff({ file: internal, theme: activeDiffTheme, sides });
      }
    } catch {
      // Best-effort memory reclaim — a dispose/prewarm failure must never
      // crash the UI or surface as an unhandled rejection.
    }
  }, [settings.theme.ref, settings.transparentBackground.ref]);

  // Accumulate the DISTINCT themes previewed while the picker is open. The
  // preview is a render derivation (previewThemeId), so noting it here captures
  // every path that moves the theme cursor — j/k, wheel, click, filter refine.
  useEffect(() => {
    if (settingsModalOpen && previewThemeId) {
      themePreviewSessionRef.current.note(previewThemeId);
    }
  }, [settingsModalOpen, previewThemeId]);

  // Open resets the session; close (apply OR cancel) reclaims iff the crawl
  // previewed more than a couple of themes (≤2 stays hot and cheap).
  useEffect(() => {
    if (settingsModalOpen === settingsWasOpenRef.current) {
      return;
    }
    settingsWasOpenRef.current = settingsModalOpen;
    if (settingsModalOpen) {
      themePreviewSessionRef.current = createThemePreviewSession();
      // Seed the initially-displayed theme: the note effect above ran BEFORE
      // this reset on the opening render, so its note landed in the discarded
      // session — without the seed, "committed + 2 previews" under-counts by
      // one (review-caught off-by-one).
      if (previewThemeId) {
        themePreviewSessionRef.current.note(previewThemeId);
      }
      return;
    }
    if (themePreviewSessionRef.current.shouldReclaim()) {
      void reclaimVisibleHighlights();
    }
    // previewThemeId: read only on the open edge (the guard above no-ops other
    // runs); listed so the seed reads the render it fired on.
  }, [settingsModalOpen, reclaimVisibleHighlights, previewThemeId]);

  const files = useMemo(() => sortStatusEntries(status?.entries ?? []), [status]);

  useEffect(() => {
    let cancelled = false;
    // A "worktree" burst (a file save under the tree) can only have changed
    // status/files/ignored — the panels whose inputs live in the working tree.
    // Branches/remotes/tags/commits/stashes/worktrees are all .git-derived, so
    // a pure worktree event cannot move them; skipping their loaders is the
    // per-save win. A .gitignore edit IS a worktree event that changes the
    // ignored listing and status scope, so listIgnoredEntries stays in this
    // set. Anything else (a .git signal, a mutation, manual r, auto-fetch, the
    // initial mount) is "full" and reloads all 10 — the conservative default,
    // so an externally-created branch/tag/stash never appears late.
    const cause = refreshCauseRef.current;
    // Consume-and-reset to the floor: the union in bumpRefresh only ever
    // upgrades, so without this reset one "full" would make every later
    // worktree save reload all 10 loaders forever. `served` guards the other
    // direction — a full run cancelled mid-flight never delivered its data, so
    // the cleanup re-arms the ref and the successor runs full again.
    refreshCauseRef.current = "worktree";
    let served = false;
    void (async () => {
      try {
        if (cause === "worktree") {
          const [nextStatus, nextRepoPaths, nextIgnored] = await Promise.all([
            loadStatus(repo.root),
            listRepoFiles(repo.root),
            listIgnoredEntries(repo.root),
          ]);
          if (cancelled) {
            return;
          }
          setStatus(nextStatus);
          setRepoPaths(nextRepoPaths);
          setIgnoredListing(nextIgnored);
        } else {
          const [
            nextStatus,
            nextBranches,
            nextRemotes,
            nextTags,
            nextCommits,
            nextStashes,
            nextRepoPaths,
            nextWorktrees,
            nextIgnored,
            nextReflog,
            nextSubmodules,
          ] = await Promise.all([
            loadStatus(repo.root),
            // Refs, not values: the batch runs on a timer/debounce, so a sort
            // picked between two refreshes must apply to THIS load.
            loadBranches(repo.root, settings.branchSort.ref.current),
            loadRemotes(repo.root, settings.remoteBranchSort.ref.current),
            loadTags(repo.root),
            // Only this batch call is path-scoped; the mainContent.ts ref
            // previews stay unfiltered. enter/exit bump the refresh (cause
            // "full"), so the filter change re-runs this branch.
            loadCommits(repo.root, undefined, undefined, undefined, pathFilterCtl.asLogFilter()),
            loadStashes(repo.root),
            listRepoFiles(repo.root),
            loadWorktrees(repo.root),
            listIgnoredEntries(repo.root),
            // .git-derived like commits, so the "worktree" burst class skips it.
            loadReflog(repo.root),
            // .gitmodules + submodule status; skipped by the cheap burst like
            // worktrees (a working-tree save can't add or remove a submodule).
            loadSubmodules(repo.root),
          ]);
          if (cancelled) {
            return;
          }
          setStatus(nextStatus);
          setBranches(nextBranches);
          setRemotes(nextRemotes);
          setTags(nextTags);
          setCommits(nextCommits);
          setStashes(nextStashes);
          setRepoPaths(nextRepoPaths);
          worktreesRef.current = nextWorktrees;
          setWorktrees(nextWorktrees);
          setIgnoredListing(nextIgnored);
          setReflogEntries(nextReflog);
          setSubmodules(nextSubmodules);
        }
        // Rebase/merge state lives under .git, so a "worktree" burst can't have
        // changed it — but these are cheap synchronous marker-file reads, and a
        // conflict flow's continue/abort must never see stale activity, so they
        // run in BOTH classes rather than being gated on cause.
        const nextActivity = readRepoActivity(repo.gitDir);
        setActivity(nextActivity);
        setRebaseStop(nextActivity === "rebasing" ? readRebaseStop(repo.gitDir) : null);
        setLoadError(null);
        served = true;
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message.split("\n")[0]! : String(error));
        }
      }
    })();
    return () => {
      cancelled = true;
      if (cause === "full" && !served) {
        refreshCauseRef.current = "full";
      }
    };
  }, [repo.root, repo.gitDir, refreshToken]);

  // A failed fs.watch (inotify limits on big trees) downgrades to manual
  // refresh; the message stays in the footer because the condition persists.
  const [watchWarning, setWatchWarning] = useState<string | null>(null);
  // The ignored channel's RELEVANCE gate (render-time mirror, the modeOpenRef
  // idiom — the watcher subscription is long-lived and must read live state).
  // An ignored path matters only when the explorer is showing the layer AND
  // (it sits directly inside an expanded ignored dir, or it is a new
  // top-level entry, or it is the file currently on screen). Everything else
  // — the node_modules storm case — drops without any React work.
  const ignoredGateRef = useRef<{
    on: boolean;
    childDirs: ReadonlySet<string>;
    viewed: string | undefined;
  }>({ on: false, childDirs: new Set(), viewed: undefined });
  const [explorerVersion, setExplorerVersion] = useState(0);
  const onIgnoredPaths = useCallback((paths: string[]) => {
    const gate = ignoredGateRef.current;
    if (!gate.on) {
      return;
    }
    const relevant = paths.some((relative) => {
      if (gate.viewed !== undefined && relative === gate.viewed) {
        return true;
      }
      const slash = relative.lastIndexOf("/");
      if (slash === -1) {
        return true; // the top-level ignored entry set changed
      }
      return gate.childDirs.has(relative.slice(0, slash));
    });
    if (relevant) {
      setExplorerVersion((version) => version + 1);
    }
  }, []);
  useEffect(() => {
    return watchRepo(
      repo.root,
      repo.gitDir,
      repo.commonDir,
      bumpRefresh,
      (message) => {
        // Flip the reindex fallback BEFORE surfacing the warning: from here on
        // no burst will ever carry worktreeTouched (see bumpRefresh).
        watchDegradedRef.current = true;
        // The key comes from the table, never the string (see watcher.ts).
        setWatchWarning(`${message} — ${bindingDisplayById("global.refresh")} refreshes`);
      },
      onIgnoredPaths,
    );
  }, [repo.root, repo.gitDir, repo.commonDir, bumpRefresh, onIgnoredPaths]);
  // The search engine's freshness rides the SAME debounced signal as the data
  // loaders (fff's own watcher stays off — the one-watcher rule): reindex is a
  // no-op until a search feature has lazily created the client. useSearchController
  // owns that reindex (keyed on refreshToken) so it can re-derive active hits
  // once the rescan lands. The ignored channel needs no hook — fff's walker
  // excludes gitignored paths, matching the search features' scope. Cleanup
  // tears the client down on repo switch (the Session remount) so a stale index
  // never answers for the next repo.
  useEffect(() => {
    return () => destroySearchClients(repo.root);
  }, [repo.root]);
  // Language servers (code navigation) tear down on repo switch too — a server
  // spawned against the old worktree must not linger. Fire-and-forget: the
  // shutdown/exit grace runs async, but the Session remount does not wait.
  useEffect(() => {
    return () => {
      void destroyLspClients(repo.root);
    };
  }, [repo.root]);
  // The ignored channel's own refresh: re-list the layer (the children walk
  // cascades off the listing state); never the full seven-load batch.
  useEffect(() => {
    if (explorerVersion === 0) {
      return;
    }
    let cancelled = false;
    void listIgnoredEntries(repo.root).then((next) => {
      if (!cancelled) {
        setIgnoredListing(next);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [explorerVersion, repo.root]);

  // Quiet background fetch (comment + guards live with the hook).
  useAutoFetch(repo.root, settings.autoFetch.value, settings.autoFetchInterval.value, bumpRefresh);
  useUpdateCheck(settings.updateCheck.value, showNotice, checkUpdate);

  // GitHub PR status markers (comment + guards live with the hook). Keyed on the
  // branch/remote data so the async initial load triggers the first fetch.
  const prMap = usePrStatus({
    root: repo.root,
    branches,
    remotes,
    services: settings.services.value,
  });

  // Settings about tab diagnostics. The token probe is deferred to the first
  // about-tab open (comment + guards live with the hook).
  const aboutRows = useAbout({
    root: repo.root,
    remotes,
    services: settings.services.value,
    onAboutTab: activeModal?.kind === "settings" && activeModal.tab === "about",
  });

  // `/` filters: one live query per panel, narrowing as the user types. All
  // selection machinery below operates on the NARROWED lists, so every action
  // (stage, checkout, drop…) targets exactly what the user sees. A watcher
  // refresh recomputes visibleItems with the same query, so filters survive it.
  const [panelFilters, setPanelFilters] = useState<PanelFilters>(NO_FILTERS);
  const [filterEditing, setFilterEditing] = useState<ListPanelId | null>(null);
  // The revision lens: the explorer pinned to a commit or branch tree.
  // base undefined = a commit lens (decorate what the commit touched);
  // base "HEAD" = a branch lens (decorate divergence from the checkout).
  // (Declared this early because the search controller's fff-served flag
  // and the fileRows memo both precede the explorer block below.)
  const [explorerRev, setExplorerRev] = useState<{
    rev: string;
    label: string;
    base?: string;
  } | null>(null);
  // fff domain: grep hits, engine warm-up, and the fff-served filter flags.
  const search = useSearchController(repo.root, {
    searchQuery: panelFilters.search,
    explorerQuery: panelFilters.explorer,
    filesQuery: panelFilters.files,
    filterEditing,
    explorerLensActive: explorerRev !== null,
    reindexToken,
  });

  // Files-panel tree view: which dirs are folded (session state, like
  // lazygit); rows are DERIVED fresh from entries + this set every render, so
  // a status refresh can never desync the tree. An active `/` filter flattens
  // the rows — dir rows never meet a query.
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  // The `v` cycle: compact diff → gutter-hints file view → changes-in-place
  // file view. A sticky MODE (session-only), so j/k browses files once
  // cycled; dir rows keep their aggregate diff throughout.
  const [filesViewMode, setFilesViewMode] = useState<"diff" | "hints" | "inplace">("diff");
  // lazygit's <c-b>: narrow the panel to one status class. Unlike the tree
  // fold this is REAL narrowing — it must reach filesFiltered() below, or
  // "toggle all" would act on files the user cannot see.
  const [filesStatusFilter, setFilesStatusFilter] = useState<FileStatusFilter>("all");
  /** Collapse folds the row's path; expand clears EVERY path the row
   *  represents (a compressed row may be folded via a stale prefix from an
   *  earlier tree shape — deleting only the final path would leave the fold
   *  stuck on). */
  const toggleDirCollapse = useCallback(
    (dir: { path: string; collapsed: boolean; chain: string[] }) => {
      setCollapsedDirs((current) => {
        const next = new Set(current);
        if (dir.collapsed) {
          for (const prefix of dir.chain) {
            next.delete(prefix);
          }
        } else {
          next.add(dir.path);
        }
        return next;
      });
    },
    [],
  );
  const fileRows = useMemo(() => {
    // The status filter narrows the CORPUS, so it composes with `/` and with
    // the tree the same way a smaller dirty tree would.
    const narrowed =
      filesStatusFilter === "all"
        ? files
        : files.filter((entry) => matchesStatusFilter(entry, filesStatusFilter));
    const needle = panelFilters.files.trim();
    if (needle !== "") {
      // fff matcher ∩ porcelain corpus + substring floor — see fffFilterEntries.
      const client = activeSearchClient(repo.root);
      if (client) {
        return flatFileRows(fffFilterEntries(client, needle, narrowed));
        // search.scanVersion (deps): fuller index once the warm-up lands.
      }
      return flatFileRows(narrowed); // degrade: generic substring downstream
    }
    return settings.fileTree.value
      ? buildFileTreeRows(narrowed, {
          collapsedDirs,
          statsOf: (entry) => status?.statsByPath.get(entry.path),
        })
      : flatFileRows(narrowed);
  }, [
    files,
    filesStatusFilter,
    settings.fileTree.value,
    panelFilters.files,
    collapsedDirs,
    status,
    repo.root,
    search.scanVersion,
  ]);

  // Explorer listing domain (tree rows, ignored layer, lens listing) — the
  // lens STATE stays here (opening it moves focus; the search controller
  // reads it), everything derived lives in the controller.
  const explorerCtl = useExplorerController({
    root: repo.root,
    refreshToken,
    explorerRev,
    onLensGone: (label) => {
      setExplorerRev(null);
      showNotice(`${label} no longer exists — explorer back to worktree`);
    },
    showIgnored: settings.explorerIgnored.value,
    ignoredListing,
    files,
    repoPaths,
    statusStats: status?.statsByPath,
    filterQuery: panelFilters.explorer,
    scanVersion: search.scanVersion,
  });

  // Explorer default is the gutter-hints file view (read-only VS Code);
  // v cycles hints → in-place → compact diff.
  const [explorerViewMode, setExplorerViewMode] = useState<"hints" | "inplace" | "diff">("hints");
  const openRevLens = (lens: { rev: string; label: string; base?: string }) => {
    setExplorerRev(lens);
    setExplorerViewMode("hints"); // predictable landing, whatever v did before
    focusPanel("explorer");
  };

  // Remotes tab: which remote headers are open. null = the auto default (a
  // lone remote opens itself); the first toggle materializes the set, so the
  // user's collapse survives refreshes instead of re-deriving against them.
  const [remotesExpanded, setRemotesExpanded] = useState<ReadonlySet<string> | null>(null);
  const remotesDefaultExpansion = useMemo(() => defaultRemoteExpansion(remotes), [remotes]);
  // Ref, not a dependency: toggles resolve the base set inside the functional
  // update, so two toggles batched into one tick chain instead of clobbering.
  const remotesDefaultRef = useRef(remotesDefaultExpansion);
  remotesDefaultRef.current = remotesDefaultExpansion;
  const toggleRemoteExpand = useCallback((name: string) => {
    setRemotesExpanded((current) => {
      const next = new Set(current ?? remotesDefaultRef.current);
      if (next.has(name)) {
        next.delete(name);
      } else {
        next.add(name);
      }
      return next;
    });
  }, []);
  const remoteRows = useMemo(
    () =>
      buildRemoteRows(remotes, remotesExpanded ?? remotesDefaultExpansion, {
        // An active filter must reach every branch row, whatever is folded.
        flatten: panelFilters.remotes.trim() !== "",
      }),
    [remotes, remotesExpanded, remotesDefaultExpansion, panelFilters.remotes],
  );

  const reflogRows = useMemo(() => buildReflogRows(reflogEntries), [reflogEntries]);
  const panelItems: PanelItems = useMemo(
    () => ({
      files: fileRows,
      worktrees,
      submodules,
      branches,
      remotes: remoteRows,
      tags,
      commits,
      reflog: reflogRows,
      stash: stashes,
      explorer: explorerCtl.rows,
      search: search.searchHits,
    }),
    [
      fileRows,
      worktrees,
      submodules,
      branches,
      remoteRows,
      tags,
      commits,
      reflogRows,
      stashes,
      explorerCtl.rows,
      search.searchHits,
    ],
  );
  const { explorerFffServed, filesFffServed } = search;
  const visibleItems = useMemo(
    () =>
      filterPanelItems(
        panelItems,
        // fff-served rows ARE the hits already — substring-narrowing them
        // again (against a typo'd query) would empty the list.
        {
          ...panelFilters,
          // The search panel's rows ARE the query's results — never narrow.
          search: "",
          ...(explorerFffServed ? { explorer: "" } : {}),
          ...(filesFffServed ? { files: "" } : {}),
        },
      ),
    [panelItems, panelFilters, explorerFffServed, filesFffServed],
  );
  // Render-time mirror (the modeOpenRef idiom): async handlers that resume
  // after awaits (find-fixup-base's blame spawns) must read the LIVE lists,
  // not their keypress closure's snapshot.
  const panelItemsRef = useRef(panelItems);
  panelItemsRef.current = panelItems;

  // After a refresh reshuffles a list, keep the same item selected (identity
  // keys live in the panel registry); restoreSelection returns `current` when
  // nothing moved so React can bail out. The previous lists are snapshotted
  // inside this same effect — a separate every-render snapshot effect would run
  // first on the render where the lists changed and capture post-change data,
  // silently retargeting the selection (and destructive keys).
  const previousItemsRef = useRef(visibleItems);
  useEffect(() => {
    const previous = previousItemsRef.current;
    previousItemsRef.current = visibleItems;
    setSelection((current) => restoreSelection(current, previous, visibleItems));
    // The anchor must follow its ITEM exactly like the cursor does, or the
    // two endpoints drift apart on refresh and a destructive range verb acts
    // on rows the user never highlighted (see restoreRangeAnchors).
    setRangeAnchors((current) => restoreRangeAnchors(current, previous, visibleItems));
  }, [visibleItems]);
  // Find-file semantics: while fff serves the explorer filter, the TOP hit
  // is the answer — reset the cursor per query change instead of letting
  // the identity-restore above chase the previous selection through
  // reshuffled rankings (review-noted drift; defined AFTER the restore
  // effect so this one wins on a shared commit).
  useEffect(() => {
    if (explorerFffServed) {
      setSelection((current) => (current.explorer === 0 ? current : { ...current, explorer: 0 }));
    }
  }, [explorerFffServed, panelFilters.explorer]);
  useEffect(() => {
    if (filesFffServed) {
      setSelection((current) => (current.files === 0 ? current : { ...current, files: 0 }));
    }
  }, [filesFffServed, panelFilters.files]);
  useEffect(() => {
    if (panelFilters.search.trim() !== "") {
      setSelection((current) => (current.search === 0 ? current : { ...current, search: 0 }));
    }
  }, [panelFilters.search]);

  const selectedSearchHit = visibleItems.search[selection.search];
  const selectedFileRow = visibleItems.files[selection.files];
  const selectedFile = selectedFileRow?.kind === "file" ? selectedFileRow.item : undefined;
  const selectedDir = selectedFileRow?.kind === "dir" ? selectedFileRow : undefined;
  const selectedExplorerRow = visibleItems.explorer[selection.explorer];
  const selectedExplorerFile =
    selectedExplorerRow?.kind === "file" ? selectedExplorerRow.item : undefined;
  const selectedExplorerDir = selectedExplorerRow?.kind === "dir" ? selectedExplorerRow : undefined;
  // ── range select ────────────────────────────────────────────────────────────
  // The span is DERIVED per render from anchor+cursor (both clamped to the
  // visible list), so refreshes can shrink it but never crash it, and sticky
  // extension needs no movement plumbing.
  const rangeOf = (panel: ListPanelId): { start: number; end: number } | null => {
    const anchor = rangeAnchors[panel];
    const length = visibleItems[panel].length;
    if (anchor === null || length === 0) {
      return null;
    }
    const a = clampIndex(anchor, length);
    const cursor = clampIndex(selection[panel], length);
    return { start: Math.min(a, cursor), end: Math.max(a, cursor) };
  };
  /** The selected span's items (panel order), or null when no range is active.
   *  Reads the REFS so a batched "v d" sees the anchor v just set. */
  const rangeItems = <P extends ListPanelId>(panel: P): PanelItems[P] | null => {
    const anchor = rangeAnchorsRef.current[panel];
    const items = visibleItems[panel];
    if (anchor === null || items.length === 0) {
      return null;
    }
    const a = clampIndex(anchor, items.length);
    const cursor = clampIndex(selectionRef.current[panel], items.length);
    return items.slice(Math.min(a, cursor), Math.max(a, cursor) + 1) as PanelItems[P];
  };
  const clearRange = (panel: ListPanelId) => {
    if (rangeAnchorsRef.current[panel] !== null) {
      setRangeAnchors((current) => ({ ...current, [panel]: null }));
    }
  };
  const toggleRangeAnchor = (panel: ListPanelId) => {
    // Registry-gated: only panels with range-aware verbs may anchor — a
    // highlighted span nothing consumes would advertise a lie.
    if (!PANEL_DEFS[panel].rangeSelect) {
      showNotice("no range actions in this panel");
      return;
    }
    if (visibleItems[panel].length === 0) {
      return;
    }
    setRangeAnchors((current) => ({
      ...current,
      [panel]: current[panel] === null ? selectionRef.current[panel] : null,
    }));
  };
  // `*` (commits panel): range-select the commits on top of the base branch
  // (lazygit's selectCommitsOfCurrentBranch). Selection machinery on shell-owned
  // state, not a git write — a read, so it bypasses the mutation queue. A
  // hash-MEMBERSHIP prefix walk, not a count: it stays correct under a `/` path
  // filter and merge-interleaved log order.
  const selectBranchCommits = async () => {
    const result = await branchCommitHashes(repo.root);
    if (result === null) {
      showNotice("no base branch detected");
      return;
    }
    const commits = visibleItems.commits;
    let n = 0;
    while (n < commits.length && result.hashes.has(commits[n]!.hash)) {
      n += 1;
    }
    if (n === 0) {
      showNotice(`no commits on top of ${result.base}`);
      return;
    }
    setRangeAnchors((current) => ({ ...current, commits: n - 1 }));
    setSelection((current) => ({ ...current, commits: 0 }));
  };

  const selectedBranch = visibleItems.branches[selection.branches];
  const selectedRemoteRow = visibleItems.remotes[selection.remotes];
  const selectedWorktree = visibleItems.worktrees[selection.worktrees];
  const selectedSubmodule = visibleItems.submodules[selection.submodules];
  const selectedTag = visibleItems.tags[selection.tags];
  const selectedCommit = visibleItems.commits[selection.commits];
  const selectedReflogEntry = visibleItems.reflog[selection.reflog];
  const selectedStash = visibleItems.stash[selection.stash];
  // One pass for the shell and the StatusPanel (which takes these as props —
  // components never re-derive from core).
  const counts = useMemo(() => statusCounts(status?.entries ?? []), [status]);
  const stagedCount = counts.staged;

  // ── controller context ──────────────────────────────────────────────────────

  // Bumped on every openModal and used as the stateful modals' React key:
  // chained same-kind modals (add-remote's name → URL, a prompt chain's two
  // inputs) otherwise REUSE the mounted component, whose useState(initial)
  // never re-runs — the second modal opens holding the first one's text.
  // applyModal-only updates (settings transitions) deliberately keep the seq.
  const modalSeqRef = useRef(0);
  const openModal = (modal: ActiveModal) => {
    modalSeqRef.current += 1;
    applyModal(() => modal);
  };
  const closeModal = () => applyModal(() => null);

  // The stalled-write watchdog (core/mutations). A write blocked on a locked
  // signing agent stops the whole serialized queue, so it has to say so and
  // offer the abort.
  //
  // The stall is a FACT that lasts until the write settles, not a one-shot
  // modal, for two reasons. It must never TAKE the single modal slot from a
  // modal that owns something — the commit editor's typed text lives in the
  // component, so evicting it destroys the message the "never dismiss on
  // failure" guarantee exists to keep, and a picker's onCancel is teardown
  // (useReviewController's send guard), not decoration. And dismissing it must
  // not be one-way: the watchdog fires once per write, so a modal that only
  // ever closes would take the ONLY route to the abort with it and leave the
  // queue silently wedged — the very failure this exists to end.
  const stalledWriteRef = useRef<StalledWrite | null>(null);
  // "keep waiting" (esc/q/backdrop): the fact survives, but a freed slot must
  // not pop the modal straight back up. Asking for another git action clears it.
  const stallDismissedRef = useRef(false);
  // The signer unlock, reachable from the stall modal. Held in a ref because
  // its controller needs `ctx`, which is built below this block — while
  // runAction, above it, already re-offers the stall.
  const unlockSignerRef = useRef<(options?: { confirmAbandon?: boolean }) => void>(() => {});

  /** Kill the write the queue is stuck on and forget the fact, returning its
   *  label and a promise for the kill LANDING. The kill reaches the blocked
   *  signer too (killWithDescendants), so the agent is left free for whatever
   *  the user does next — but only once it has actually exited, which is why
   *  `settled` exists (the unlock awaits it before spawning its own gpg). */
  const abortStalledWrite = () => {
    const stall = stalledWriteRef.current;
    if (!stall) {
      return null;
    }
    const settled = stall.abort();
    stalledWriteRef.current = null;
    if (activeModalRef.current?.kind === "stalled") {
      closeModal();
    }
    // An interrupted merge/rebase leaves its marker file: the refresh hands
    // that to readRepoActivity, which already owns the paused state and its
    // continue/abort verbs.
    bumpRefresh();
    return { label: stall.label, settled };
  };

  /** Show the pending stall if there is one and nothing else owns the slot. */
  const showStalledWrite = () => {
    const stall = stalledWriteRef.current;
    if (!stall || stallDismissedRef.current || activeModalRef.current !== null) {
      return false;
    }
    openModal({
      kind: "stalled",
      label: stall.label,
      onAbort: () => {
        showNotice(`aborted ${abortStalledWrite()?.label ?? stall.label}`);
      },
      // The unlock ends this write on its way past (the modal says so): the
      // signer cannot prompt while the blocked gpg still holds the agent's
      // pinentry. The controller reports both halves in one notice.
      onUnlock: () => unlockSignerRef.current(),
      onKeepWaiting: () => {
        stallDismissedRef.current = true;
        closeModal();
        showNotice(`still ${stall.label} — queued behind it; the next action offers the abort`);
      },
    });
    return true;
  };

  // The null notification is the write settling on its own — the modal must go
  // away by itself then, or it strands the user on a prompt for something that
  // already finished.
  useEffect(
    () =>
      subscribeStalledWrite((stall) => {
        stalledWriteRef.current = stall;
        stallDismissedRef.current = false;
        if (!stall) {
          if (activeModalRef.current?.kind === "stalled") {
            closeModal();
          }
          return;
        }
        if (!showStalledWrite()) {
          // Another modal owns the slot: say it where nothing is destroyed, and
          // let the slot's release (or the next action) offer the abort.
          showNotice(`${stall.label} is taking a while — other git actions stay queued`);
        }
      }),
    // Subscribed once for the session: the handler reaches state only through
    // refs and setters, so it cannot go stale.
    [],
  );

  // The deferred stall: whatever held the slot is gone, so the abort can be
  // offered at last. A dismissed stall stays dismissed (showStalledWrite).
  useEffect(() => {
    if (activeModal === null) {
      showStalledWrite();
    }
  }, [activeModal]);

  /** Dismiss a menu: clear the slot FIRST, then let the opener restore whatever
   *  the picker evicted (the review list behind the send picker). The reverse
   *  order would reopen that modal and then immediately null it again. */
  const dismissMenu = (modal: Extract<ActiveModal, { kind: "menu" }>) => {
    closeModal();
    modal.onCancel?.();
  };

  /**
   * Shared interceptor: a conflicted operation is a state, not an error. The
   * .git marker files are the definitive signal — git's stderr wording is
   * localized and version-dependent, so it is never pattern-matched here.
   */
  /**
   * The done-message override for a rebase action that PARKED at an `edit`
   * step (git exits 0 there, so "rebased" would lie). Only ever called on the
   * SUCCESS path (a conflicting edit throws), so an `edit` done-line here is a
   * clean amend stop — no index check needed. Read fresh from .git, not state.
   */
  const rebaseStopNotice = (): string | null => {
    if (readRepoActivity(repo.gitDir) !== "rebasing") {
      return null;
    }
    const stop = readRebaseStop(repo.gitDir);
    return stop.editing
      ? `stopped to edit ${stop.sha?.slice(0, 7) ?? "commit"} — amend the commit, then m → continue`
      : null;
  };

  const conflictInterceptor = (error: unknown) => {
    if (error instanceof GitError && readRepoActivity(repo.gitDir) !== "normal") {
      showNotice("conflict — resolve files, then m for continue/abort");
      return true;
    }
    return false;
  };

  const runActionSeqRef = useRef(0);
  const runAction = async (
    progress: string,
    done: string,
    action: () => Promise<unknown>,
    onError?: (error: unknown) => boolean,
    // Called ONLY on success to override the done message from post-action
    // state — an `edit`-stopped rebase exits 0, so "rebased" would be a lie.
    // A conflict throws instead, so this never fires (and never masks the
    // conflict notice); routing through `notify` keeps the seq guard.
    resolveDone?: () => string | null,
  ) => {
    // Overlapping actions (queue-serialized on the git side) must not have an
    // earlier completion overwrite a later action's progress notice.
    const seq = (runActionSeqRef.current += 1);
    const notify = (text: string) => {
      if (runActionSeqRef.current === seq) {
        showNotice(text);
      }
    };
    // Asking for another git action while a write is stalled is the moment the
    // queue's silence would bite: this one goes behind the blocked write and
    // does nothing, so re-offer the abort the user may have waved away.
    if (stalledWriteRef.current) {
      stallDismissedRef.current = false;
      showStalledWrite();
    }
    // The command log's action line (lazygit's yellow grouping row): the same
    // label the notice shows, so the log and the notice tell one story.
    logAction(progress);
    notify(`${progress}…`);
    try {
      const result = await action();
      // git rebase --autostash exits 0 even when reapplying the stash conflicts;
      // the tree is left with UU files, so a plain success notice would lie.
      if (isAutostashConflictResult(result)) {
        // Git also leaves the autostash in the stash list as a safety copy;
        // without saying so, the stray "autostash" stash entry looks like a leak.
        notify(
          "⚠ done, but restoring your uncommitted changes conflicted — fix the UU files (original kept in stash)",
        );
      } else {
        notify(resolveDone?.() ?? done);
      }
    } catch (error) {
      if (!onError?.(error)) {
        reportError(error);
      }
    }
    bumpRefresh();
  };

  const ctx: ControllerContext = {
    repo,
    showNotice,
    clearNotice,
    reportError,
    bumpRefresh,
    runAction,
    conflictInterceptor,
    rebaseStopNotice,
    confirm: (title, message, action) => openModal({ kind: "confirm", title, message, action }),
    openModal,
    closeModal,
  };

  // ── controllers ─────────────────────────────────────────────────────────────

  // Reopen settings on the about tab with the cursor on the edited scope's row.
  // The identity form REPLACED the settings modal, so this reopen makes
  // onAboutTab go false→true — re-firing useAbout's fresh identity read.
  const reopenSettingsAbout = (scope: IdentityScope) =>
    openModal({
      kind: "settings",
      tab: "about",
      selectedIndex: Math.max(0, IDENTITY_SCOPES.indexOf(scope)),
      filter: "",
      filterEditing: false,
      recording: false,
    });
  const identityCtl = useIdentityController(ctx, reopenSettingsAbout);

  // Unlocking the signing agent by handing the terminal to gpg's own pinentry
  // (ctrl+g in the commit editor, `u` on the stall modal).
  const signerUnlock = useSignerUnlock(ctx, {
    abortStalledWrite,
    stalledWriteLabel: () => stalledWriteRef.current?.label ?? null,
  });
  // Never a bare floating promise: an unhandled rejection here is a hard crash
  // (main.tsx's handler), and this one runs from a keypress.
  unlockSignerRef.current = (options) => void signerUnlock.unlockSigner(options).catch(reportError);

  // The settings modal's whole behavior (transitions, recorder, config-editor
  // session, its keyboard gate) — see useSettingsModal.
  const settingsModal = useSettingsModal(ctx, settings, {
    applyModal,
    activeModal: () => activeModalRef.current,
    overrides: () => keyOverridesRef.current,
    applyOverridesState: applyKeyOverridesState,
    bumpHints: () => setHintsVersion((version) => version + 1),
    themeMode: () => themeModeRef.current,
    onCommandLogHidden: () => setCmdlogFocused(false),
    onScreenMode: setScreenMode,
    setCustomCommands,
    openIdentityForm: identityCtl.openIdentityForm,
  });

  const staging = useStagingController(ctx, {
    onEnter: () => setFocus("main"),
    onExit: () => setFocus("files"),
    viewportHeight: () => Math.max(1, stagingScrollRef.current?.viewport.height ?? 20),
    paneWidth: () => mainWidth,
    wrap: () => settings.wrap.ref.current,
    diffTheme: () =>
      resolveDiffTheme(settings.theme.ref.current.id, settings.transparentBackground.ref.current),
  });

  // Mouse drag-select → clipboard: one listener on the renderer's native
  // selection (finishSelection fires per drag-end). Mouse-only — no binding
  // rows, no context, and it works over every view (selection is read-only).
  // refreshToken clears a kept highlight when data refreshes under it.
  // File-view selections re-render CLEAN (gutter-free, column-exact) through
  // the same geometry the select-mode cursor addresses; anything else falls
  // back to the painted cells.
  useSelectionCopy(renderer, showNotice, refreshToken, (selection) => {
    const box = mainScrollRef.current;
    if (!box) {
      return null;
    }
    // The selection is OURS when its renderables live in the main pane's
    // scrollbox. Confinement (selectionClimb) keeps PANE-origin selections
    // inside their pane; footer/modal-origin drags are not confined (no
    // scrollbox ancestor) — this ancestry walk is what rejects those.
    // Coordinates cannot make the call: auto-scroll content-tracks the
    // anchor, which then sits above/below the pane rect (PTY-caught: every
    // auto-scrolled drag fell back to the painted gutters).
    if (!descendsFrom(selection.selectedRenderables[0], box)) {
      return null;
    }
    const content = mainContentRef.current;
    if (content.kind === "log") {
      return null; // LogPane content: painted (no diff rows to re-render)
    }
    const theme_ = resolveDiffTheme(
      settings.theme.ref.current.id,
      settings.transparentBackground.ref.current,
    );
    const wrap_ = settings.wrap.ref.current;
    const contentWidth = mainSelectContentWidth(mainWidth);
    return mainSelectionCopyText(
      content,
      diffLayout,
      // width: rows paint at contentWidth, not the scrollbox's full width —
      // a press in the right margin is not the content's to interpret.
      { x: box.x, y: box.y, width: contentWidth, height: box.height, scrollTop: box.scrollTop },
      selection.anchor,
      selection.focus,
      contentWidth,
      wrap_,
      theme_,
      reviewNotes(),
    );
  });

  /**
   * Whether the CURRENT main view describes the worktree — i.e. whether
   * opening the file on disk at a commented line still means the same thing.
   * review.pick refuses anything else: buildJumpView reads the worktree at
   * `.`/`.`, so a comment made on a stash or a historical commit would
   * silently open today's file at a line that may say something different.
   */
  const reviewOrigin = (fileId: string): "worktree" | "index" | "other" => {
    // Per FILE, because one view mixes blobs: the working-tree overview renders
    // a path in BOTH sections, and the staged copy is HEAD→index, so its
    // new-side numbers are index-side. patchToDiffFiles stamps that into the
    // id's sourceId, which is the only place the distinction survives.
    if (fileId.startsWith("worktree:staged:")) {
      return "index";
    }
    if (lspJumpRef.current) {
      return "worktree"; // the jump view IS an inplace worktree file view
    }
    if (diffCtl.diffing) {
      return "other";
    }
    if (contentSource === "explorer") {
      return explorerRev ? "other" : "worktree";
    }
    return contentSource === "status" || contentSource === "files" || contentSource === "search"
      ? "worktree"
      : "other";
  };

  // The reviewer's comment list (#) and the comment verbs. No git: the arc's
  // only output is the clipboard, so the controller owns pure state and the
  // shell only renders the mask and routes the jump.
  const reviewCtl = useReviewController(ctx, {
    onOpen: () => setFocus("main"),
    activeModal: () => activeModalRef.current,
    // Declared below; read lazily, and a comment can only be saved after a
    // render. The range band lives on select mode's anchor, so it has to
    // outlive the composer or a multi-line comment paints only its last row.
    onCommentSaved: () => mainSelectCtl.clearAnchor(),
    // review.pick reuses the code-nav jump mask (an inplace worktree file view
    // scrolled to the line) but does NOT push the jump stack: a list view has
    // no meaningful "from" to walk back to.
    onJump: (comment) => {
      // jumpLine, never start: a deletion comment's start is an OLD-side number
      // (pickComment refuses when there is no new-side line to offer).
      const jump = { path: comment.path, line: comment.jumpLine ?? comment.start };
      lspJumpRef.current = jump;
      setLspJump(jump);
    },
  });
  // The cards MainPane derives, mirrored for the controllers below (and for
  // the mouse-copy resolver above). Same inputs, same routing rule, so the
  // measured geometry and the rendered one are the same geometry.
  reviewNotesRef.current = useMemo(() => {
    if (reviewCtl.comments.length === 0) {
      return undefined;
    }
    const byFileId = notesByFile(
      reviewCtl.comments,
      renderedReviewFiles(mainContent),
      reviewCtl.draftNote,
    );
    return byFileId.size === 0 ? undefined : byFileId;
  }, [reviewCtl.comments, mainContent]);

  // Select mode: the read view's line cursor + yank (v in a file view).
  // Reuses staging's deps shape; scroll state comes from the same scrollbox
  // the mode's cursor follows.
  const mainSelectCtl = useMainSelect(ctx, {
    content: mainContent,
    scrollTop: () => mainScrollRef.current?.scrollTop ?? 0,
    viewportHeight: () => Math.max(1, mainScrollRef.current?.viewport.height ?? 20),
    paneWidth: () => mainWidth,
    wrap: () => settings.wrap.ref.current,
    diffTheme: () =>
      resolveDiffTheme(settings.theme.ref.current.id, settings.transparentBackground.ref.current),
    diffLayout,
    origin: reviewOrigin,
    onComment: (draft) => reviewCtl.beginComment(draft),
    notes: reviewNotes,
  });

  // The pin declared at the top: a range spanning both sides has no
  // representation in split, so hold the layout it was built under. Same-side
  // ranges survive the flip and are deliberately NOT pinned — pinning them
  // would cost the wider view for nothing.
  const selectSpansSides =
    mainSelectCtl.select?.anchor != null &&
    mainSelectCtl.select.anchorLine != null &&
    mainSelectCtl.select.cursorLine != null &&
    mainSelectCtl.select.anchorLine.side !== mainSelectCtl.select.cursorLine.side;
  useEffect(() => {
    setPinnedAutoLayout((current) => (selectSpansSides ? (current ?? diffLayout) : null));
  }, [selectSpansSides, diffLayout]);

  // In-view content search (/ n N): reads MainContent, drives the scroll +
  // highlight through the shared ui/lib/mainSearch geometry (no git).
  const mainSearchCtl = useMainSearch(ctx, {
    content: mainContent,
    diffLayout,
    scrollTop: () => mainScrollRef.current?.scrollTop ?? 0,
    paneWidth: () => mainWidth,
    wrap: () => settings.wrap.ref.current,
    diffTheme: () =>
      resolveDiffTheme(settings.theme.ref.current.id, settings.transparentBackground.ref.current),
    notes: reviewNotes,
  });

  // Code navigation (LSP go-to-definition) over a worktree file view. No new
  // mode — the file view IS the nav surface (w/W/g live in the `main` context)
  // — so the controller only owns the identifier cursor and the LSP request;
  // the shell owns the jump stack + landing (applyDefinition below).
  const codeNavRef = useRef<ReturnType<typeof useCodeNav> | null>(null);
  // The repo-relative path of the file the code-nav cursor operates on: the
  // jump view's path while a chain is active, else the focused panel's file.
  // The panel-derived (unmasked) file path — the ORIGIN of any jump chain. A
  // stack entry landing back on it clears lspJump so the content re-derives
  // from the unchanged selection instead of being masked by a jump view.
  const panelFilePath = (): string | null => {
    if (contentSource === "files") {
      return selectedFile?.path ?? null;
    }
    if (contentSource === "explorer") {
      return explorerRev ? null : (selectedExplorerFile?.path ?? null);
    }
    if (contentSource === "search") {
      return selectedSearchHit?.path ?? null;
    }
    return null;
  };
  const codeNavPath = (): string | null => lspJumpRef.current?.path ?? panelFilePath();
  // Ineligible under a rev lens (the server reads disk, not the pinned rev) or
  // on a conflicted file (the conflict lens synthesizes marker-laden content);
  // selectTargetOf handles the "must be a file view" half.
  const codeNavEligible = (): boolean => {
    if (lspJumpRef.current) {
      return true;
    }
    if (explorerRev) {
      return false;
    }
    if (contentSource === "files" && selectedFile?.isUnmerged) {
      return false;
    }
    if (contentSource === "explorer" && selectedExplorerFile?.isUnmerged) {
      return false;
    }
    // The layout is NOT part of this question any more: useCodeNav measures the
    // resolved layout and the click mapping is pane-local, so a split-rendered
    // compact diff is as navigable as a stack one.
    return true;
  };
  // Apply a resolved definition: push the FROM onto the jump stack, then either
  // move the cursor (same file) or mask the pane with the jump view (cross
  // file). A target outside the repo root is refused (readWorktreeFile is
  // root-relative); node_modules INSIDE the root is fine.
  const applyDefinition = (
    from: { path: string; line: number; character: number },
    to: { absPath: string; line: number; character: number },
  ) => {
    const rel = nodePath.relative(repo.root, to.absPath);
    if (rel === "" || rel.startsWith("..") || nodePath.isAbsolute(rel)) {
      showNotice("definition outside repository");
      return;
    }
    const relPath = rel.split(nodePath.sep).join("/");
    const nextStack = [...jumpStackRef.current, from];
    jumpStackRef.current = nextStack;
    setJumpStack(nextStack);
    // The vim rule: a NEW jump invalidates everything ahead of you.
    forwardStackRef.current = [];
    if (relPath === from.path) {
      // Same file: do NOT set lspJump (it would flip a hints origin to inplace
      // and rebuild for nothing) — move the cursor; scroll-follow does the rest.
      codeNavRef.current?.placeCursor(relPath, to.line, to.character);
      showNotice(`jumped to line ${to.line}`);
    } else {
      const jump = { path: relPath, line: to.line };
      lspJumpRef.current = jump;
      setLspJump(jump);
      codeNavRef.current?.placeCursor(relPath, to.line, to.character);
      showNotice(`jumped to ${relPath}:${to.line}`);
    }
  };
  // Where the reader is RIGHT NOW, for the stack the other direction pushes
  // onto. The position comes from the controller's live ref, never render state
  // (keys batch into one tick).
  const currentJumpPosition = (): { path: string; line: number; character: number } | null => {
    const here = codeNavPath();
    return here === null ? null : (codeNavRef.current?.currentPosition(here) ?? null);
  };
  // Land on a jump-list entry: mask the pane with its file view when it is
  // somewhere other than the panel-derived origin, else drop the mask and let
  // the origin content re-derive, restoring the line through the one-shot focus
  // override. Shared by ctrl+o and tab so the two cannot drift.
  const gotoJumpEntry = (entry: { path: string; line: number; character: number }) => {
    if (entry.path === panelFilePath()) {
      pendingFocusRef.current = { line: entry.line, character: entry.character };
      lspJumpRef.current = null;
      setLspJump(null);
    } else {
      const jump = { path: entry.path, line: entry.line };
      lspJumpRef.current = jump;
      setLspJump(jump);
    }
    codeNavRef.current?.placeCursor(entry.path, entry.line, entry.character);
  };

  // Clear the references mask + its cursor (esc, a pick, or navigating away).
  const clearReferences = () => {
    refsViewRef.current = null;
    setRefsView(null);
    refCursorRef.current = NO_REF_CURSOR;
    setRefCursorState(NO_REF_CURSOR);
  };
  // The controller found references: mask the pane with the results list and
  // put the cursor on hit 0 (NO_REF_CURSOR resolves to it). r fires from a
  // focused file view, so focus is already main.
  const onReferences = (
    symbol: string,
    hits: RefHit[],
    from: { path: string; line: number; character: number },
  ) => {
    const view = { symbol, hits, from };
    refsViewRef.current = view;
    setRefsView(view);
    refCursorRef.current = NO_REF_CURSOR;
    setRefCursorState(NO_REF_CURSOR);
  };
  // references.pick (enter): drop the mask, then route the selected hit through
  // applyDefinition (the NEW-JUMP primitive — pushes the FROM, clears the
  // forward stack, A2) using the FROM captured at r-press (A1). ctrl+o then
  // returns from a picked reference exactly like any jump.
  const pickReference = () => {
    if (mainContent.kind !== "references") {
      return;
    }
    const hit = mainContent.hits[resolveRefCursor(refCursorRef.current, mainContent)];
    const view = refsViewRef.current;
    if (!hit || !view) {
      return;
    }
    clearReferences();
    applyDefinition(view.from, {
      absPath: nodePath.resolve(repo.root, hit.path),
      line: hit.line,
      character: hit.character,
    });
  };

  const codeNav = useCodeNav(ctx, {
    content: mainContent,
    scrollTop: () => mainScrollRef.current?.scrollTop ?? 0,
    viewportHeight: () => Math.max(1, mainScrollRef.current?.viewport.height ?? 20),
    paneWidth: () => mainWidth,
    wrap: () => settings.wrap.ref.current,
    diffTheme: () =>
      resolveDiffTheme(settings.theme.ref.current.id, settings.transparentBackground.ref.current),
    diffLayout: () => diffLayout,
    notes: reviewNotes,
    eligible: codeNavEligible,
    viewedPath: codeNavPath,
    codeNavEnabled: () => settings.codeNav.ref.current,
    modalOpen: () => activeModalRef.current !== null,
    refreshSignal: () => refreshToken,
    onDefinition: applyDefinition,
    onReferences,
  });
  codeNavRef.current = codeNav;

  const resolveCtl = useResolveController(ctx, {
    onEnter: () => setFocus("main"),
    onExit: () => setFocus("files"),
    modalOpen: () => activeModalRef.current !== null,
  });

  const planCtl = useRebasePlanController(ctx, {
    onEnter: () => setFocus("main"),
    onExit: () => setFocus("commits"),
  });

  const commitCtl = useCommitController(ctx, {
    stagedCount: () => stagedCount,
    hasCommits: () => commits.length > 0,
    onCommitted: staging.reloadIfOpen,
    runInTerminal: (command, options) => runExternal(command, options),
  });

  /**
   * lazygit's <c-t>: open the focused panel's selection in `git difftool`.
   *
   * Target shapes are lazygit's, per context (diff.go + its controllers): a
   * files row is a PATH, compared against the index when it has no unstaged
   * changes; a commit is its whole tree against its parent; a ref is its whole
   * tree against the working copy. Diffing mode replaces the left side either
   * way and can reverse the ends.
   */
  const openDifftool = async () => {
    try {
      await runDifftool();
    } catch (error) {
      // Dispatched as `void openDifftool()`, and main.tsx turns an unhandled
      // rejection into a crash — a vanished repo root (ENOENT from the spawn)
      // or a malformed git config (128 from hasDiffTool) must be a notice.
      reportError(error);
    }
  };

  const runDifftool = async () => {
    const marked = diffCtl.diffing;
    const source = focus === "main" ? contentSource : focus;
    let target: DifftoolTarget | null = null;
    if (source === "files") {
      const row = selectedFileRow;
      if (row) {
        const entries = row.kind === "file" ? [row.item] : row.items;
        // git has nothing to hand a difftool for these, and says so by exiting
        // 0 in silence — on a terminal we suspended and repainted, which reads
        // as a dead key. Refuse with the reason instead.
        if (entries.length > 0 && entries.every((entry) => entry.isUntracked)) {
          showNotice("untracked — no committed side to diff against");
          return;
        }
        if (entries.some((entry) => entry.isUnmerged)) {
          showNotice("conflicted — resolve it first (difftool has no single side)");
          return;
        }
        // --cached only when nothing is unstaged: otherwise the worktree
        // comparison is the one the user is looking at (lazygit's rule, and
        // a dir row answers for every file folded under it). A MARKED ref
        // replaces the left side, so it cannot ride along with --cached —
        // git would silently answer "marked ref vs the index", which is
        // neither what the mark means nor what the main pane is showing.
        // (lazygit ships that combination; we do not.)
        const staged =
          !marked &&
          entries.length > 0 &&
          entries.every((entry) => entry.worktree === "." && !entry.isUntracked);
        target = { path: row.path, directory: row.kind === "dir", staged };
      }
    } else {
      const terminal = focusedDiffTerminals()[0];
      if (terminal) {
        // A commit's own diff is against its parent; a REF's is against the
        // working copy, so it has no left side unless diffing mode marks one.
        // A ROOT commit has no parent — `<sha>^` is `fatal: bad revision`, and
        // that message lands on a terminal we immediately repaint — so it
        // diffs against the EMPTY TREE, which is what "everything this commit
        // added" means.
        const isCommit = source === "commits" || source === "reflog";
        const parentOf = isCommit
          ? (await hasParent(repo.root, terminal.ref))
            ? `${terminal.ref}^`
            : EMPTY_TREE_HASH
          : "";
        target = { path: ".", directory: true, from: parentOf, to: terminal.ref };
      }
    }
    if (!target) {
      showNotice("nothing to open a difftool on here");
      return;
    }
    if (!(await hasDiffTool(repo.root))) {
      showNotice("✗ no difftool — set diff.tool (or merge.tool) in git config");
      return;
    }
    const command = difftoolCommand(
      marked ? { ...target, from: marked.ref, reverse: marked.reverse } : target,
    );
    if (command === null) {
      // A ref git would read as an option (see difftoolCommand): refusing is
      // the only safe answer — difftool's options launch programs.
      showNotice("✗ refusing a ref that starts with a dash");
      return;
    }
    await runExternal(command, { suspend: true, label: "difftool" });
  };

  /**
   * Run an external file verb (editor, OS opener) — outside the queue like a
   * custom command (drained first), logged to the command log. suspend=true
   * hands the terminal over and blocks (terminal editors); false fires a
   * detached background process (GUI editors, `open`).
   */
  const runExternal = async (command: string, options: { suspend: boolean; label?: string }) => {
    // What the exit-code notice calls the child. "editor" is the historical
    // default (this path was the $EDITOR verb); difftool passes its own, so a
    // failing difftool is not reported as an editor.
    const label = options.label ?? "editor";
    await drainMutations();
    logCommand(command);
    if (!options.suspend) {
      try {
        const child = Bun.spawn(["/bin/sh", "-c", command], {
          cwd: repo.root,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        // /bin/sh always spawns, so the REAL failure mode is the child: a
        // missing GUI editor / opener exits 127 and would otherwise be a
        // silent no-op with no notice at all.
        void child.exited.then((code) => {
          if (code !== 0) {
            showNotice(`✗ command exited ${code}`);
          }
        });
      } catch (error) {
        reportError(error);
      }
      return;
    }
    try {
      renderer.suspend();
    } catch {
      // Not suspendable (tests/pipes): the command still gets the terminal.
    }
    let result: ReturnType<typeof runShellCommandInTerminal>;
    try {
      result = runShellCommandInTerminal(repo.root, command);
    } finally {
      try {
        renderer.resume();
      } catch {
        // Nothing to resume when suspend was a no-op.
      }
    }
    if (!result.ok) {
      showNotice(`✗ ${result.error}`);
    } else if (result.exitCode !== 0 && result.exitCode !== null) {
      // :cq / a failed editor: say so, in the config-editor session's idiom.
      showNotice(`✗ ${label} exited ${result.exitCode}`);
    }
    bumpRefresh();
  };

  const fileActions = useFileActions(ctx, {
    selectedEntry: () => selectedFile,
    selectedDirEntries: () => selectedDir?.items,
    files: () => files,
    // Entries the user can SEE: file rows, plus everything folded under a
    // COLLAPSED dir row (collapse is presentation, not narrowing; expanded
    // dirs contribute nothing — their descendants are already file rows).
    visibleFiles: () =>
      visibleItems.files.flatMap((row) =>
        row.kind === "file" ? [row.item] : row.collapsed ? row.items : [],
      ),
    // Either narrowing counts: under a status filter "toggle all" must mean
    // the visible files, never the whole-repo stageAll/unstageAll shortcut.
    filesFiltered: () => panelFilters.files !== "" || filesStatusFilter !== "all",
    activity: () => activity,
    selectedRangeRows: () => rangeItems("files"),
    clearRange: () => clearRange("files"),
    runExternal,
  });

  // The worktree (other than this one) holding a branch checked out — read
  // from the ref so batched keypresses can't act on a stale snapshot. Shared
  // by every checkout-shaped guard (branches panel, remotes shortcut, `-`).
  const otherWorktreeFor = useCallback((branchName: string) => {
    const worktree = worktreeForBranch(branchName, worktreesRef.current);
    return worktree && !worktree.isCurrent ? worktree : undefined;
  }, []);

  // What the focused panel offers as a diff ref — shared by the diffing menu
  // (W) and the difftool verb (ctrl+t), which must never disagree about what
  // "the selection" means.
  const focusedDiffTerminals = () =>
    diffTerminalsForPanel(focus === "main" ? contentSource : focus, {
      files: [],
      statusLoaded: true,
      selectedBranch,
      selectedRemoteRow,
      selectedTag,
      selectedCommit,
      selectedReflogEntry,
      selectedStash,
    });

  // Diffing mode (W): state + menu only; rendering rides the content effect.
  const diffCtl = useDiffingMode(ctx, { terminals: focusedDiffTerminals });

  // Path-filter mode (ctrl+s): scopes the commits log to a pathspec. State +
  // the batch refresh (which reads asLogFilter) do the query; esc peels it.
  const pathFilterCtl = usePathFilter(ctx, {
    repoPaths: () => repoPaths,
  });

  const branchActions = useBranchActions(ctx, {
    selectedBranch: () => selectedBranch,
    selectedRangeBranches: () => rangeItems("branches"),
    clearRange: () => clearRange("branches"),
    status: () => status,
    activity: () => activity,
    // Lazy: patchCtl is declared below (hook order keeps its handlers near
    // the other main-slot modes); the guard only reads it at keypress time.
    patchActive: () => patchCtl.isActive(),
    otherWorktree: otherWorktreeFor,
    // Lazy (the patchCtl idiom): worktreeActions is declared below; the
    // confirm's action only fires at keypress time.
    switchToWorktree: (worktree) => worktreeActions.switchToWorktree(worktree),
    branches: () => branches,
    remotes: () => remotes,
    tags: () => tags,
    services: () => settings.services.ref.current,
    pullMode: () => settings.pullMode.ref.current,
    disableForcePushing: () => settings.disableForcePushing.ref.current,
    runExternal,
    prMap: () => prMap,
    // Cross-domain: the rebase menu's interactive item hands its range to the
    // plan editor (planCtl, declared above), same shell-wiring idiom as
    // staging.commit / files.editHunks.
    enterPlanWithRange: (range) => planCtl.enterPlanWithRange(range),
    // The rebase-base mark (rebaseMark declared below; lazy like patchActive):
    // getters read at keypress time so the r menu sees the current mark, and
    // reset() clears it after a clean marked rebase.
    rebaseMark: {
      hash: () => rebaseMark.hash,
      shortHash: () => rebaseMark.shortHash,
      reset: () => rebaseMark.reset(),
    },
  });

  const stashActions = useStashActions(ctx, {
    selectedStash: () => selectedStash,
    selectedRangeStashes: () => rangeItems("stash"),
    clearRange: () => clearRange("stash"),
    selectTop: () => setSelection((current) => ({ ...current, stash: 0 })),
  });

  const remoteActions = useRemoteActions(ctx, {
    selectedRow: () => selectedRemoteRow,
    branches: () => branches,
    activity: () => activity,
    otherWorktree: otherWorktreeFor,
    toggleExpand: toggleRemoteExpand,
  });

  const worktreeActions = useWorktreeActions(ctx, {
    selectedWorktree: () => selectedWorktree,
    worktrees: () => worktreesRef.current,
    branches: () => branches,
    remotes: () => remotes,
    status: () => status,
    defaultPath: () => settings.worktreeDefaultPath.ref.current,
    runExternal,
    patchActive: () => patchCtl.isActive(),
    switchRepo: onSwitchRepo,
  });

  const recentRepos = useRecentRepos(ctx, {
    patchActive: () => patchCtl.isActive(),
    switchRepo: onSwitchRepo,
    // The key Enter shadows on the Status panel — handed over so an empty
    // corpus falls through to it instead of eating the press.
    focusDiff: () => setFocus("main"),
  });

  const submoduleActions = useSubmoduleActions(ctx, {
    selectedSubmodule: () => selectedSubmodule,
    patchActive: () => patchCtl.isActive(),
    enterRepo: onEnterRepo,
  });

  const tagActions = useTagActions(ctx, {
    selectedTag: () => selectedTag,
    remotes: () => remotes,
    activity: () => activity,
  });

  const patchCtl = usePatchBuilder(ctx, {
    onEnterMode: () => setFocus("main"),
    onExitMode: () => setFocus("commits"),
    diffTheme: () =>
      resolveDiffTheme(settings.theme.ref.current.id, settings.transparentBackground.ref.current),
    commits: () => commits,
    activity: () => activity,
    // TRACKED changes only: untracked files never block a rebase, and
    // counting them hid every verb behind a stray scratch file.
    treeClean: () => files.every((entry) => entry.isUntracked),
  });

  const customCmds = useCustomCommands(ctx, {
    activeModal: () => activeModalRef.current,
    selectedCommit: () => selectedCommit,
    selectedBranch: () => selectedBranch,
    selectedFile: (context) => {
      const file = context === "explorer" ? selectedExplorerFile : selectedFile;
      return (
        file && {
          path: file.path,
          origPath: file.origPath,
          // lazygit's ShortStatus is the two porcelain letters, index first.
          status: `${file.index}${file.worktree}`,
        }
      );
    },
    selectedStash: () => selectedStash,
    selectedRemote: () =>
      selectedRemoteRow?.kind === "remote"
        ? { remote: selectedRemoteRow.remote.name }
        : selectedRemoteRow && {
            remote: selectedRemoteRow.branch.remote,
            branch: selectedRemoteRow.branch.name,
          },
    selectedTag: () => selectedTag?.name,
    selectedWorktree: () => selectedWorktree,
    selectedSubmodule: () => selectedSubmodule,
    // "(unknown)" is the parser's placeholder for an unresolved branch — treat
    // it (and a detached HEAD) as "no current branch", never interpolate it.
    currentBranch: () =>
      status && !status.branch.detached && status.branch.head !== "(unknown)"
        ? status.branch.head
        : undefined,
  });

  // The `:` corpus, read AHEAD of the key rather than on it: openModal has to
  // run in the SAME tick as the keypress, or every key still in that stdin
  // chunk (a paste, key repeat, a fast `:q`) dispatches to the global map
  // while activeModalRef is still null.
  const shellHistoryRef = useRef<string[]>([]);
  const reloadShellHistory = async () => {
    shellHistoryRef.current = (await readState()).shellHistory ?? [];
  };
  // Mount only: every later change to the list is made here, and re-read here.
  useEffect(() => {
    void reloadShellHistory();
  }, []);

  const undoActions = useUndoActions(ctx, {
    activity: () => activity,
    patchActive: () => patchCtl.isActive(),
  });

  const historyActions = useHistoryActions(ctx, {
    selectedCommit: () => selectedCommit,
    // The reflog entry adapted to the Commit shape checkout/reset take.
    selectedReflogCommit: () => selectedReflogEntry && reflogRowAsCommit(selectedReflogEntry),
    selectedRangeCommits: () => rangeItems("commits"),
    clearRange: () => clearRange("commits"),
    activity: () => activity,
    status: () => status,
    stagedCount: () => stagedCount,
    openRewordModal: commitCtl.openRewordModal,
    patchActive: patchCtl.isActive,
    pathFilterActive: pathFilterCtl.active,
    commitsFilterActive: () => panelFilters.commits.trim() !== "",
    // Panel row 0 IS HEAD (the panel lists HEAD's log); the ref dodges a
    // stale closure after the modal's async waits.
    isHeadCommit: (sha) => panelItemsRef.current.commits[0]?.hash === sha,
    remotes: () => remotes,
    services: () => settings.services.ref.current,
    runExternal,
    // Move gives both swapped commits new shas, so identity restore can't
    // follow; clamp current.commits + delta against the live list length (a
    // move is gated on BOTH the path filter and the `/`-substring filter, so
    // panelItems.commits == visibleItems.commits here — the clamp is valid).
    nudgeCommitCursor: (delta) =>
      setSelection((current) => ({
        ...current,
        commits: clampIndex(current.commits + delta, panelItemsRef.current.commits.length),
      })),
  });

  // The cherry-pick copy buffer (C copy · V paste · ctrl+r reset): buffer state
  // lives in the hook; the shell wires the per-context copy keys (the log.pick
  // idiom) and reads copiedHashes/count for the tint and title count.
  const cherryBuffer = useCherryPickBuffer(ctx, {
    activity: () => activity,
    patchActive: patchCtl.isActive,
    currentBranch: () => status?.branch.head ?? "HEAD",
  });

  // The rebase-base mark (B): one commit marked as the exclusive base of a
  // branch rebase. State lives in the hook; the shell wires B, feeds hash into
  // the commits-row banner + title, and hands getters to the branches r menu.
  const rebaseMark = useRebaseMark(ctx);

  // A history rewrite (or branch switch) orphans the custom patch: its sha
  // is no longer an ancestor of HEAD. Plumbing check, never log scraping;
  // guarded actions make this rare, but external tools can always rewrite.
  // Checkout is DELIBERATELY not guarded (blocking navigation over a pending
  // patch would be hostile): switching away drops the patch with this
  // effect's notice instead.
  const patchBuilderSha = patchCtl.builder?.sha;
  const dropIfStaleRef = useRef(patchCtl.dropIfStale);
  dropIfStaleRef.current = patchCtl.dropIfStale;
  useEffect(() => {
    // NEVER during a paused operation: a verb's own conflict pause has
    // already amended the source sha out of HEAD's ancestry — dropping here
    // would destroy the builder at exactly the moment the conflict contract
    // (patchBuild.ts) promises to keep it. The check resumes once the rebase
    // finishes or aborts.
    if (!patchBuilderSha || activity !== "normal") {
      return;
    }
    let cancelled = false;
    void (async () => {
      const ancestor = await runGit(["merge-base", "--is-ancestor", patchBuilderSha, "HEAD"], {
        cwd: repo.root,
        acceptExitCodes: [0, 1, 128],
      });
      if (!cancelled && ancestor.exitCode !== 0) {
        dropIfStaleRef.current(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshToken, patchBuilderSha, activity, repo.root]);

  // ── main pane content ───────────────────────────────────────────────────────

  const contentRequestRef = useRef(0);
  // Leading-edge debounce state: when the last BUILD is older than the quiet
  // window, a fresh selection builds immediately (a deliberate keypress must
  // never feel delayed); inside a scroll burst, only the last selection builds.
  const lastBuildAtRef = useRef(0);
  const buildAbortRef = useRef<AbortController | null>(null);
  const CONTENT_LEADING_QUIET_MS = 100;
  const CONTENT_TRAILING_MS = 50;
  useEffect(() => {
    const requestId = (contentRequestRef.current += 1);
    // While the staging editor covers the main pane, rebuilding its content is
    // wasted git spawns; reload once on exit (staging.staging is a dependency).
    // Ditto while a filter input is narrowing live: the selection shifts per
    // keystroke, and a git spawn per typed character is jank — rebuild once
    // when editing ends (filterEditing is a dependency).
    if (staging.staging || filterEditing !== null) {
      return;
    }
    // References results are computed by the controller (not a panel selection)
    // and are NEVER cached (unlike the lspJump view, which IS): build the view
    // here, before the cache path, and short-circuit. refsView is in this
    // effect's deps (so setting it re-runs) and in the invalidation guard (A3).
    const refs = refsView;
    if (refs) {
      setMainContent({
        kind: "references",
        title: `references to ${refs.symbol}`,
        symbol: refs.symbol,
        hits: refs.hits,
      });
      return;
    }
    const inputs = {
      files,
      statusLoaded: status !== null,
      diffContext,
      selectedFile,
      filesViewMode,
      selectedDir: selectedDir && { path: selectedDir.path, entries: selectedDir.items },
      selectedExplorerFile,
      selectedSearchHit,
      searchQuery: panelFilters.search.trim(),
      selectedExplorerDir: selectedExplorerDir && {
        path: selectedExplorerDir.path,
        entries: selectedExplorerDir.items,
      },
      explorerViewMode,
      explorerRev: explorerRev ?? undefined,
      selectedBranch,
      selectedRemoteRow,
      selectedTag,
      selectedWorktree,
      selectedSubmodule,
      selectedCommit,
      selectedReflogEntry,
      selectedStash,
      diffing: diffCtl.diffing ?? undefined,
      fullBudget,
    };
    // The cache key folds in refreshToken for every view except immutable commit
    // patches (see mainContentCacheKey) — so any save/mutation invalidates and a
    // re-edited-but-same-status file can never serve a stale diff.
    // repo.root is part of freshness: the cache is module-global and SURVIVES
    // the Session remount that a worktree switch performs — two worktrees'
    // identically-named dirty files must never collide on a key (the commit
    // fast path skips freshness safely: patches are content-addressed).
    // A code-nav jump masks the panel-derived content with an inplace worktree
    // file view of the jumped-to path (scrolled to the target line). Its cache
    // key folds in `freshness` so a refresh legitimately rebuilds it through
    // the cache, matching every non-commit view.
    const jump = lspJump;
    const freshness = `${repo.root}#${refreshToken}.${explorerVersion}`;
    const cacheKey = jump
      ? `lspjump:${jump.path}:${jump.line}:${freshness}`
      : mainContentCacheKey(contentSource, inputs, freshness);
    const buildJumpView = async (
      target: { path: string; line: number },
      signal?: AbortSignal,
    ): Promise<MainContent> => {
      const content = await buildFileViewContent(
        repo.root,
        { path: target.path, index: ".", worktree: ".", isUntracked: false, isUnmerged: false },
        "inplace",
        signal,
      );
      return content.kind === "diff" ? { ...content, focusLine: target.line } : content;
    };
    // The one-shot focus override (ctrl+o back to the origin): spread the FROM
    // line onto the served/rebuilt content, WITHOUT writing the spread copy
    // back into the LRU cache — the panel-derived origin keeps its own key.
    const applyFocusOverride = (content: MainContent): MainContent => {
      const pending = pendingFocusRef.current;
      if (pending && content.kind === "diff") {
        pendingFocusRef.current = null;
        return { ...content, focusLine: pending.line, focusQuery: undefined };
      }
      return content;
    };
    // The full-budget build BYPASSES the cache in BOTH directions: it is never
    // served a budgeted entry (the key doesn't encode the budget), and its own
    // huge result is never stored (it's rare, and caching a 100k-row build
    // would defeat the RSS reduction the lower default budget buys). The
    // budgeted entry for this key stays intact, so the reset serves it instantly.
    const cached = fullBudget ? undefined : readMainContentCache(cacheKey);
    if (cached) {
      // A cache hit is free (no spawn): serve it instantly, never debounced —
      // scrolling back to a visited row must feel immediate.
      setMainContent(applyFocusOverride(cached));
      return;
    }

    const startBuild = () => {
      lastBuildAtRef.current = Date.now();
      const controller = new AbortController();
      buildAbortRef.current = controller;
      void (async () => {
        try {
          const content = jump
            ? await buildJumpView(jump, controller.signal)
            : await buildMainContent(repo.root, contentSource, inputs, controller.signal);
          if (contentRequestRef.current === requestId) {
            if (!fullBudget) {
              cacheMainContent(cacheKey, content);
            }
            setMainContent(applyFocusOverride(content));
          }
        } catch (error) {
          // A superseded/cleanup abort rejects quietly — the staleness guard
          // already blocks its setState, this drops the notice too.
          if (isGitAbortError(error)) {
            return;
          }
          if (contentRequestRef.current === requestId) {
            setMainContent({
              kind: "empty",
              title: "Error",
              message: error instanceof Error ? error.message.split("\n")[0]! : String(error),
            });
          }
        } finally {
          if (buildAbortRef.current === controller) {
            buildAbortRef.current = null;
          }
        }
      })();
    };

    // Leading edge when quiet, trailing debounce mid-burst.
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (Date.now() - lastBuildAtRef.current >= CONTENT_LEADING_QUIET_MS) {
      startBuild();
    } else {
      timer = setTimeout(startBuild, CONTENT_TRAILING_MS);
    }

    return () => {
      // Superseded selection or unmount: cancel a pending trailing build and
      // kill the in-flight one's git spawns (feature B; belt with the guard).
      if (timer) {
        clearTimeout(timer);
      }
      buildAbortRef.current?.abort();
      buildAbortRef.current = null;
    };
  }, [
    contentSource,
    repo.root,
    refreshToken,
    staging.staging,
    filterEditing,
    files,
    diffContext,
    status === null,
    selectedFile?.path,
    selectedFile?.index,
    selectedFile?.worktree,
    filesViewMode,
    selectedDir?.path,
    selectedSearchHit?.path,
    selectedSearchHit?.line,
    panelFilters.search,
    selectedExplorerFile?.path,
    selectedExplorerFile?.index,
    selectedExplorerFile?.worktree,
    selectedExplorerDir?.path,
    explorerViewMode,
    explorerRev?.rev,
    explorerRev?.base,
    selectedBranch?.name,
    // The registry's identity key: one dep that changes exactly when the
    // selected row means a different remote or branch.
    selectedRemoteRow && PANEL_DEFS.remotes.itemKey(selectedRemoteRow),
    // Was missing before the remotes arc: with a single tag it never showed,
    // but j/k between two tags left the previous tag's log on screen.
    selectedTag?.name,
    // Path is the identity; pathMissing/branch changes repaint via refreshToken.
    selectedWorktree?.path,
    selectedWorktree?.branch,
    // Name is the identity; state/sha changes (an update populated it) repaint
    // via refreshToken.
    selectedSubmodule?.name,
    selectedSubmodule?.state,
    selectedCommit?.hash,
    // The reflog row's occurrence key: identity for the commit-diff main pane.
    selectedReflogEntry?.key,
    selectedStash?.ref,
    diffCtl.diffing?.ref,
    diffCtl.diffing?.reverse,
    // The full-diff hatch: flipping it true rebuilds the current view at the
    // circuit-breaker ceiling; the reset effect flips it false on any
    // selection/source change, which rebuilds budgeted.
    fullBudget,
    // The ignored channel: an open ignored file's content re-reads when its
    // path was in a relevant burst (the gate bumps this).
    explorerVersion,
    // A code-nav jump masks the panel content with the jumped-to file view;
    // clearing it (esc / ctrl+o to the origin) rebuilds the panel content.
    lspJump,
    // References results mask the pane with their own list (built above,
    // uncached); clearing refsView rebuilds the panel content.
    refsView,
    // The review mask and its contents: the array identity changes on every
    // add/edit/delete, which is what re-renders the list under the mask. Fed in
    // ONLY while the mask is open — a comment left with `c` from select mode
  ]);

  // The full-diff hatch is view-scoped: drop back to the budgeted build on any
  // selection or source change (NOT on a mere refresh — the same view the user
  // expanded stays expanded across an edit). Deps mirror the content effect's
  // SELECTION identity, minus the refresh/build-gating ones and fullBudget
  // itself (including it would reset the moment the handler set it). The
  // content effect's AbortController tears down the in-flight full build when
  // this reset re-renders, so navigating away wastes no giant spawn.
  useEffect(() => {
    setFullBudget(false);
  }, [
    contentSource,
    selectedFile?.path,
    selectedFile?.index,
    selectedFile?.worktree,
    filesViewMode,
    selectedDir?.path,
    selectedSearchHit?.path,
    selectedSearchHit?.line,
    panelFilters.search,
    selectedExplorerFile?.path,
    selectedExplorerFile?.index,
    selectedExplorerFile?.worktree,
    selectedExplorerDir?.path,
    explorerViewMode,
    explorerRev?.rev,
    explorerRev?.base,
    selectedBranch?.name,
    selectedRemoteRow && PANEL_DEFS.remotes.itemKey(selectedRemoteRow),
    selectedTag?.name,
    selectedWorktree?.path,
    selectedWorktree?.branch,
    selectedCommit?.hash,
    selectedReflogEntry?.key,
    selectedStash?.ref,
    diffCtl.diffing?.ref,
    diffCtl.diffing?.reverse,
  ]);

  // A code-nav jump chain clears when the user navigates away — any
  // contentSource / panel-selection change, INCLUDING view-mode cycling (v),
  // which is in the clear set so those keys never look dead behind the jump
  // mask. Refresh signals (refreshToken, explorerVersion) are deliberately NOT
  // deps: a refresh legitimately rebuilds the jump view through the cache key.
  // The origin file's STATUS chars (index/worktree) are excluded for the same
  // reason — a background stage/unstage of the origin file (external `git add`,
  // a formatter) is a refresh, not a navigation, and must not yank the user out
  // of an active chain; the cache key rebuilds the masked view correctly.
  useEffect(() => {
    if (
      lspJumpRef.current !== null ||
      jumpStackRef.current.length > 0 ||
      // A full unwind leaves both of those empty while the FORWARD stack still
      // holds entries; without this a later tab would resurrect a jump into a
      // view the user has already navigated away from.
      forwardStackRef.current.length > 0 ||
      // An open references list is also a navigation mask (A3): navigating away
      // drops it so the panel content re-derives.
      refsViewRef.current !== null
    ) {
      lspJumpRef.current = null;
      setLspJump(null);
      jumpStackRef.current = [];
      setJumpStack([]);
      forwardStackRef.current = [];
      refsViewRef.current = null;
      setRefsView(null);
      refCursorRef.current = NO_REF_CURSOR;
      setRefCursorState(NO_REF_CURSOR);
    }
  }, [
    contentSource,
    selectedFile?.path,
    filesViewMode,
    selectedDir?.path,
    selectedSearchHit?.path,
    selectedSearchHit?.line,
    panelFilters.search,
    selectedExplorerFile?.path,
    selectedExplorerDir?.path,
    explorerViewMode,
    explorerRev?.rev,
    explorerRev?.base,
    selectedBranch?.name,
    selectedRemoteRow && PANEL_DEFS.remotes.itemKey(selectedRemoteRow),
    selectedTag?.name,
    selectedWorktree?.path,
    selectedWorktree?.branch,
    selectedCommit?.hash,
    selectedReflogEntry?.key,
    selectedStash?.ref,
    diffCtl.diffing?.ref,
    diffCtl.diffing?.reverse,
  ]);

  // ── focus / navigation ──────────────────────────────────────────────────────

  const focusPanel = useCallback((panel: PanelId) => {
    setFocus(panel);
    setContentSource(panel);
    // A mouse click on a panel while reading the command log: the pointer's
    // focus wins, or the keyboard (still cmdlog-isolated) would desync from
    // what looks focused.
    setCmdlogFocused(false);
    // Moving focus (keys or mouse) closes an open filter input, keeping its
    // query — the "apply" semantics, so no half-edited input lingers offscreen.
    setFilterEditing(null);
    // Leaving the log forgets its cursor: every path out of the log view runs
    // through here (log.back included), so any re-entry — keyboard enter or a
    // mouse click on the pane — starts at the top.
    logCursorRef.current = NO_LOG_CURSOR;
    setLogCursorState(NO_LOG_CURSOR);
  }, []);

  const focusMain = useCallback(() => {
    setFocus("main");
    setCmdlogFocused(false); // same pointer-wins rule as focusPanel
  }, []);

  // ── windows (git · explorer) ────────────────────────────────────────────────
  // Main-pane focus keeps the window its CONTENT came from, the rule the
  // rendered sidebar already follows. Resolved through the SLOT: the search
  // panel is the explorer slot's second tab, so it belongs to that window.
  const windowFocus: PanelId = focus === "main" ? contentSource : focus;
  const activeWindow: WindowId = slotOf(windowFocus) === "explorer" ? "explorer" : "git";
  // Where the git window resumes. A render-time mirror, safe because it is only
  // READ later (a keypress or a click), never during this render.
  const lastGitPanelRef = useRef<PanelId>("files");
  if (activeWindow === "git") {
    lastGitPanelRef.current = windowFocus;
  }

  /** The tab a slot is currently showing (the slot itself when it has none). */
  const activeTabOf = useCallback((slot: PanelId) => activeTabs[slot] ?? slot, [activeTabs]);

  // Jump digits and Tab address SLOTS; focus lands on whichever tab is up, the
  // way lazygit's window keys do. Direct focus (a click, a tab switch) goes
  // through focusPanel instead and must stay exact.
  const focusSlot = useCallback(
    (slot: PanelId) => focusPanel(activeTabOf(slot)),
    [focusPanel, activeTabOf],
  );

  // Through the SLOT: focus and a slot's active tab can legitimately disagree
  // (see Sidebar), and resuming the raw id would restore that disagreement.
  const showGitWindow = useCallback(() => focusSlot(slotOf(lastGitPanelRef.current)), [focusSlot]);

  /**
   * Cycle the focused slot's tabs, following lazygit's [ / ]. Only dispatched
   * from a tabbed slot's own context, so focus is always that panel.
   */
  const cycleTab = useCallback(
    (direction: 1 | -1) => {
      const slot = slotOf(focus as PanelId);
      const tabs = PANEL_TABS[slot];
      if (!tabs) {
        return;
      }
      const active = activeTabOf(slot);
      const index = tabs.findIndex((tab) => tab === active);
      const next = tabs[(index + direction + tabs.length) % tabs.length]!;
      setActiveTabs((current) => ({ ...current, [slot]: next }));
      focusPanel(next);
    },
    [focus, activeTabOf, focusPanel],
  );

  /**
   * Tab-strip clicks, the pointer's ]/[ — one memoized callback per tabbed
   * slot, since the panels are memo()ized and a fresh closure would defeat it.
   */
  const tabCallbacks = useMemo(() => {
    const make = (slot: PanelId) => (index: number) => {
      if (modeOpenRef.current) {
        return;
      }
      const tab = PANEL_TABS[slot]?.[index];
      if (tab === undefined) {
        return;
      }
      setActiveTabs((current) => ({ ...current, [slot]: tab }));
      focusPanel(tab);
    };
    return Object.fromEntries(
      (Object.keys(PANEL_TABS) as PanelId[]).map((slot) => [slot, make(slot)]),
    ) as Record<PanelId, (index: number) => void>;
  }, [focusPanel]);

  // The keyboard treats staging as an isolated mode; mouse handlers must too,
  // or a stray click mid-hunk-edit desyncs focus/contentSource under the editor.
  // Plain render-time mirror, not an effect: the ref only needs the latest
  // committed value when a (render-stable) mouse callback later fires. Both
  // main-pane MODES (staging editor, conflict resolve) isolate the mouse the
  // same way they isolate the keyboard.
  const modeOpenRef = useRef(false);
  modeOpenRef.current =
    staging.staging !== null ||
    resolveCtl.resolve !== null ||
    planCtl.plan !== null ||
    patchCtl.picker !== null ||
    patchCtl.edit !== null ||
    mainSelectCtl.select !== null;

  // Clicking the strip focuses it — same mode guard as the panel callbacks,
  // and stable so the memoized pane keeps identity across shell re-renders.
  const cmdlogMouseFocus = useCallback(() => {
    if (!modeOpenRef.current) {
      setCmdlogFocused(true);
    }
  }, []);

  // External edits to a conflicted file mid-resolve (the user's $EDITOR, a
  // pick of ours) must re-parse the blocks the cursor operates on; every
  // data refresh is the signal. Ref mirror: reloadIfOpen's identity changes
  // per render, and the effect must fire per REFRESH, not per render.
  const resolveReloadRef = useRef(resolveCtl.reloadIfOpen);
  resolveReloadRef.current = resolveCtl.reloadIfOpen;
  useEffect(() => {
    void resolveReloadRef.current();
  }, [refreshToken]);

  // Stable per-panel callbacks: the memoized side panels only skip re-renders
  // while their props (including these handlers) keep identity across renders.
  const panelCallbacks = useMemo(() => {
    const make = (panel: PanelId) => ({
      onFocus: () => {
        if (!modeOpenRef.current) {
          focusPanel(panel);
        }
      },
      onSelect: (index: number) => {
        if (modeOpenRef.current) {
          return;
        }
        focusPanel(panel);
        if (panel !== "status") {
          setSelection((current) => ({ ...current, [panel]: index }));
        }
      },
    });
    // ALL_PANELS, not PANEL_ORDER: a tabbed panel still renders and still needs
    // its callbacks, it just has no jump digit of its own.
    return Object.fromEntries(ALL_PANELS.map((panel) => [panel, make(panel)])) as Record<
      PanelId,
      ReturnType<typeof make>
    >;
  }, [focusPanel]);

  const explorerRowClick = useCallback(
    (index: number) => {
      if (modeOpenRef.current) {
        return;
      }
      focusPanel("explorer");
      const row = visibleItems.explorer[index];
      if (row?.kind === "dir") {
        explorerCtl.toggleDir(row);
      }
      setSelection((current) => ({ ...current, explorer: index }));
    },
    [focusPanel, visibleItems.explorer, explorerCtl.toggleDir],
  );

  // Files rows need their own click handler: a click on a DIRECTORY row also
  // expands/collapses it (the VS Code gesture). Identity changes with the
  // rows, which is free — a rows change re-renders the panel anyway.
  const filesRowClick = useCallback(
    (index: number) => {
      if (modeOpenRef.current) {
        return;
      }
      focusPanel("files");
      const row = visibleItems.files[index];
      if (row?.kind === "dir") {
        toggleDirCollapse(row);
      }
      setSelection((current) => ({ ...current, files: index }));
    },
    [focusPanel, visibleItems.files, toggleDirCollapse],
  );

  // Remotes rows: a click on a REMOTE header row also expands/collapses it —
  // the same gesture as a files-panel directory row.
  const remotesRowClick = useCallback(
    (index: number) => {
      if (modeOpenRef.current) {
        return;
      }
      focusPanel("remotes");
      const row = visibleItems.remotes[index];
      if (row?.kind === "remote") {
        toggleRemoteExpand(row.remote.name);
      }
      setSelection((current) => ({ ...current, remotes: index }));
    },
    [focusPanel, visibleItems.remotes, toggleRemoteExpand],
  );

  // Per-panel filter onInput handlers, created once: filter state reaches the
  // memoized panels as primitives, so an unchanged panel never re-renders.
  const filterInputHandlers = useMemo(
    () =>
      Object.fromEntries(
        LIST_PANEL_ORDER.map((panel) => [
          panel,
          (value: string) => setPanelFilters((current) => ({ ...current, [panel]: value })),
        ]),
      ) as Record<ListPanelId, (value: string) => void>,
    [],
  );

  // Tab cycles SLOTS, not tabs — a tabbed panel resolves to the slot it renders
  // in, or its index would be -1 and every cycle from it would land on panel 0.
  // Landing goes through focusSlot for the mirror-image reason: focusing a slot
  // id while it displays a different tab would leave that tab's list on screen
  // under the OTHER tab's key context.
  const cyclePanel = (direction: 1 | -1) => {
    const current: PanelId = focus === "main" ? contentSource : focus;
    const index = PANEL_ORDER.indexOf(slotOf(current));
    // The explorer and search windows hold ONE panel and are not in
    // PANEL_ORDER: cycling there is a no-op, never a silent hop back into the
    // git stack.
    if (index < 0) {
      return;
    }
    const next = PANEL_ORDER[(index + direction + PANEL_ORDER.length) % PANEL_ORDER.length]!;
    focusSlot(next);
  };

  const moveSelection = (panel: PanelId, move: number | "first" | "last") => {
    if (panel === "status") {
      return;
    }
    const key: ListPanelId = panel;
    const length = visibleItems[key].length;
    if (length === 0) {
      return;
    }
    setSelection((current) => {
      const target = move === "first" ? 0 : move === "last" ? length - 1 : current[key] + move;
      return { ...current, [key]: clampIndex(target, length) };
    });
  };

  const continueCurrentOperation = () => {
    if (activity === "normal") {
      return;
    }
    if (!canContinueOperation(activity)) {
      showNotice(`${activity} has no continue step — m → abort`);
      return;
    }
    void runAction(
      `continuing ${activity}`,
      `${activity} continued`,
      () => continueOperation(repo.root, activity),
      conflictInterceptor,
      // Continuing past one `edit` can park at the next (exit 0): name it.
      rebaseStopNotice,
    );
  };

  const skipCurrentOperation = () => {
    if (activity === "normal") {
      return;
    }
    if (!canSkipOperation(activity)) {
      showNotice(`${activity} has no skip step`);
      return;
    }
    // At an `edit` stop `rebase --skip` is a reset --hard, not a skip: the
    // commit is already applied, so git keeps it and silently discards any
    // amend-in-progress. Skip is a conflict escape only — refuse here.
    if (activity === "rebasing" && rebaseStop?.editing) {
      showNotice("stopped to edit, not a conflict — amend, then m → continue");
      return;
    }
    ctx.confirm("Skip this commit?", "Drop the paused commit's changes and continue.", () =>
      runAction(
        `skipping ${activity} commit`,
        "commit skipped",
        () => skipOperation(repo.root, activity),
        conflictInterceptor,
        // Skipping past one stop can park at the next `edit` (exit 0).
        rebaseStopNotice,
      ),
    );
  };

  const abortCurrentOperation = () => {
    if (activity === "normal") {
      return;
    }
    ctx.confirm(
      `Abort ${activity.replace("-", " ")}?`,
      "Return the repository to its pre-operation state.",
      () =>
        runAction(`aborting ${activity}`, `aborted ${activity}`, () =>
          abortOperation(repo.root, activity),
        ),
    );
  };

  /**
   * First-run offer: import this lazygit config, or keep stage's defaults.
   *
   * Either answer — including esc — marks onboarding done, so the question is
   * asked exactly once. Nothing is written until "import" is chosen.
   */
  const openLazygitImportModal = () => {
    const source = initialLazygitConfig;
    if (!source) {
      return;
    }
    const finish = () => {
      // Session-scoped too: the boot prop that carried this offer stays set for
      // the life of the process, so a repo switch would re-offer an import the
      // user just answered — and accepting twice rewrites the config twice.
      markOnboardingAnswered();
      void saveState({ onboarded: true });
    };
    const declined = "skipped the lazygit import — stage --import runs it later";
    const actions: Array<{ label: string; key: string; run: () => void }> = [
      {
        label: "import its keybindings and settings",
        key: "i",
        run: () => {
          closeModal();
          void (async () => {
            const report = await importLazygitConfig({ source });
            finish();
            // Apply without a restart: the keymap through setKeyOverrides, the
            // rest through the same path a config reload uses.
            const next = await loadConfig();
            const errors = setKeyOverrides(next.keys ?? {});
            settings.applyLoadedConfig(next);
            setHintsVersion((version) => version + 1);
            showNotice(
              errors.length > 0
                ? `✗ ${errors[0]}`
                : report.imported.length === 0
                  ? `nothing to import — that config is all lazygit's defaults (${report.skipped.length} left alone)`
                  : `imported ${report.imported.length} from lazygit, ${report.skipped.length} left alone — ${bindingDisplayById("global.settings")} to review`,
            );
          })();
        },
      },
      {
        label: "skip — keep stage's defaults",
        key: "s",
        run: () => {
          closeModal();
          finish();
          showNotice(declined);
        },
      },
    ];
    // The path goes in the TITLE, tail-first: a menu description shares its row
    // with the label, leaving ~9 columns — enough to show a path's useless head
    // and nothing that identifies the file.
    const home = process.env["HOME"];
    const shown = home && source.startsWith(home) ? `~${source.slice(home.length)}` : source;
    openModal({
      kind: "menu",
      title: `lazygit config: ${fitTextEnd(shown, 36)}`,
      selectedIndex: 0,
      items: actions.map(({ label, key }) => ({ label, key })),
      onPick: (index) => actions[index]?.run(),
      // Dismissing IS an answer: not asked again, and said out loud.
      onCancel: () => {
        finish();
        showNotice(declined);
      },
    });
  };

  /**
   * Close the welcome and hand over to the lazygit offer if one is pending.
   *
   * Runs for EVERY dismissal — any key, esc, or a backdrop click — because the
   * welcome is shown once whether or not it was read, and the offer behind it
   * must not be lost to whichever way the user got past this.
   */
  /** Close the notes and move the anchor, so this build's notes are shown
   *  once. Runs for every dismissal, key or backdrop, like the welcome's. */
  const dismissChangelog = () => {
    closeModal();
    void markNotesSeen();
  };

  const dismissWelcome = () => {
    closeModal();
    markOnboardingAnswered();
    void markWelcomeSeen();
    if (initialLazygitConfig) {
      openLazygitImportModal();
    }
  };

  /** Explains a boot-time keybinding collision and offers the two fixes. */
  const openKeyConflictModal = () => {
    const conflict = initialKeyConflict;
    if (!conflict) {
      return;
    }
    const actions: Array<{ label: string; key: string; run: () => void }> = [
      {
        label: `rebind ${conflict.victim} to a free key`,
        key: "r",
        run: () => {
          closeModal();
          // The keys tab, filtered to the buried row: enter records, and that
          // path re-validates and persists on its own.
          openModal({
            kind: "settings",
            tab: "keys",
            selectedIndex: 0,
            filter: conflict.victim,
            filterEditing: false,
            recording: false,
          });
        },
      },
      {
        label: `drop the "${conflict.overrideId}" override`,
        key: "d",
        run: () => {
          closeModal();
          void (async () => {
            await saveKeyOverrides({ [conflict.overrideId]: null });
            // The whole section was rolled back at boot, so re-apply what
            // survives — otherwise the other overrides wait for a restart.
            const config = await loadConfig();
            const errors = setKeyOverrides(config.keys ?? {});
            setHintsVersion((version) => version + 1);
            showNotice(
              errors.length > 0
                ? `✗ ${errors[0]}`
                : `dropped ${conflict.overrideId} — keybindings applied`,
            );
          })();
        },
      },
    ];
    openModal({
      kind: "menu",
      title: `${conflict.victim} is unreachable`,
      selectedIndex: 0,
      items: actions.map(({ label, key }) => ({
        label,
        key,
        description: key === "r" ? `"${conflict.burier}" claims its key` : undefined,
      })),
      onPick: (index) => actions[index]?.run(),
      // Dismissing is allowed — the app is already running on defaults — but it
      // must not be silent, or the config looks applied when it is not.
      onCancel: () =>
        showNotice(
          `keybindings are at defaults — ${bindingDisplayById("global.settings")} → keys tab to fix`,
        ),
    });
  };

  // ── keyboard dispatch ───────────────────────────────────────────────────────

  const mainIsLog = mainContent.kind === "log";
  const mainIsReferences = mainContent.kind === "references";
  const inConflict = activity !== "normal";

  /** This render's cursor row; LogPane highlights it, log.pick targets it. */
  const logCursor = resolveLogCursor(logCursorState, mainContent);
  /** This render's references hit-index; ReferencesPane highlights it. */
  const refCursor = resolveRefCursor(refCursorState, mainContent);

  // Ref-mirrored like the log cursor: two moves in one tick each advance from
  // the previous one's result, not this render's snapshot.
  const moveRefCursor = (move: number | "first" | "last") => {
    if (mainContent.kind !== "references") {
      return;
    }
    const { title, hits } = mainContent;
    const current = resolveRefCursor(refCursorRef.current, mainContent);
    const target = move === "first" ? 0 : move === "last" ? hits.length - 1 : current + move;
    const index = clampIndex(target, hits.length);
    const hit = hits[index];
    const next: RefCursor = {
      title,
      path: hit?.path ?? null,
      line: hit?.line ?? null,
      index,
    };
    refCursorRef.current = next;
    setRefCursorState(next);
  };

  // Computed from the ref, not this render's state: two moves landing in one
  // tick (key repeat, pasted input) must each advance from the previous one —
  // same rule as the settings cycle refs.
  const moveLogCursor = (move: number | "first" | "last") => {
    if (mainContent.kind !== "log") {
      return;
    }
    const { title, commits } = mainContent;
    const current = resolveLogCursor(logCursorRef.current, mainContent);
    const target = move === "first" ? 0 : move === "last" ? commits.length - 1 : current + move;
    const index = clampIndex(target, commits.length);
    const next: LogCursor = { title, hash: commits[index]?.hash ?? null, index };
    logCursorRef.current = next;
    setLogCursorState(next);
  };

  const mainScrollBy = (rows: number) => mainScrollRef.current?.scrollBy(rows);
  const cycleScreenMode = (direction: 1 | -1) => {
    setScreenMode((current) => {
      const index = SCREEN_MODES.indexOf(current);
      return SCREEN_MODES[(index + direction + SCREEN_MODES.length) % SCREEN_MODES.length]!;
    });
  };
  // Full mode UNMOUNTS the main pane, and scroll position lives on the
  // renderable, so a round trip would drop the reader back at row 1. The
  // cleanup closes over the BOX, not the ref: React nulls the ref during the
  // unmount commit, and the renderable outlives it with its scrollTop intact.
  const hiddenMainScrollTop = useRef(0);
  useEffect(() => {
    const box = mainScrollRef.current;
    if (!mainVisible || !box) {
      return;
    }
    return () => {
      hiddenMainScrollTop.current = box.scrollTop;
    };
  }, [mainVisible]);
  useEffect(() => {
    const target = hiddenMainScrollTop.current;
    if (!mainVisible || target <= 0) {
      return;
    }
    // MainPane's own mount effect scrolls a target-less view to 0 and runs
    // FIRST (child effects precede the parent's), so this lands after it. The
    // retries are its idiom too: scrollTo clamps against a scroll range that
    // yoga has not computed yet on the mount frame.
    const restore = () => mainScrollRef.current?.scrollTo(target);
    restore();
    const retries = [setTimeout(restore, 0), setTimeout(restore, 60)];
    return () => {
      for (const timer of retries) {
        clearTimeout(timer);
      }
    };
  }, [mainVisible]);
  const cmdlogScrollBy = (rows: number) => cmdlogScrollRef.current?.scrollBy(rows);
  const cmdlogPage = () => Math.max(1, (cmdlogScrollRef.current?.viewport.height ?? 8) - 1);
  /** }/{: bounded live diff-context change, announced like lazygit's toast.
   *  Deliberately capped at DIFF_CONTEXT_MAX (the settings row's own bound);
   *  lazygit grows unbounded, but past ~12 lines the full-file `v` view is
   *  the better tool. */
  const nudgeDiffContext = (delta: 1 | -1) => {
    const next = Math.max(0, Math.min(DIFF_CONTEXT_MAX, settings.diffContext.ref.current + delta));
    if (next === settings.diffContext.ref.current) {
      return;
    }
    settings.diffContext.set(next);
    showNotice(`diff context: ${next} line${next === 1 ? "" : "s"}`);
  };
  /** )/(: bounded live rename-similarity change (lazygit's toast). Clamped
   *  5–100 (silent no-op at the bounds); session-only — the settings row is the
   *  persistent path (same split as }/{  and the command log's @). The value
   *  change flows to core/diffs and a reload through the effect above. */
  const nudgeRenameThreshold = (delta: 5 | -5) => {
    const next = Math.max(
      RENAME_THRESHOLD_MIN,
      Math.min(RENAME_THRESHOLD_MAX, settings.renameThreshold.ref.current + delta),
    );
    if (next === settings.renameThreshold.ref.current) {
      return;
    }
    settings.renameThreshold.set(next);
    showNotice(`rename similarity: ${next}%`);
  };
  const mainPage = () => Math.max(1, (mainScrollRef.current?.viewport.height ?? 21) - 1);

  // The esc-fallback pop back to a superproject: fires ONLY when nothing else
  // consumed esc (it is the last branch of list.clearFilter). The guards are
  // the shared re-root prelude's — nothing about popping is special.
  const beginPop = makeRepoSwitch({ showNotice, patchActive: patchCtl.isActive });
  const popRepoBack = () => {
    if (repoStackDepth <= 0 || !onPopRepo) {
      return;
    }
    beginPop(onPopRepo);
  };

  // The explorer window on its Search tab.
  const openSearchWindow = () => {
    getSearchClient(repo.root); // lazy engine bring-up; null = honest absence
    setActiveTabs((current) => ({ ...current, explorer: "search" }));
    focusPanel("search");
    clearRange("search");
    // Only an EMPTY query opens the input: re-entry keeps its hits navigable.
    if (panelFilters.search.trim() === "") {
      setFilterEditing("search");
    }
  };

  /** The explorer window on its tree tab. */
  const openExplorerWindow = () => {
    setActiveTabs((current) => ({ ...current, explorer: "explorer" }));
    focusPanel("explorer");
  };

  /** Strip clicks. The keys toggle; a click is a destination, so it never
   *  navigates AWAY from the window whose entry was clicked. */
  const selectWindow = (id: WindowId) => {
    // The strip stays on screen under a main-pane mode (the sidebar does), so
    // it needs every other click handler's isolation: switching windows from
    // under an open staging editor desyncs focus/contentSource beneath it.
    if (modeOpenRef.current || id === activeWindow) {
      return;
    }
    if (id === "explorer") {
      // The SLOT, so the tab the user left is the tab they come back to.
      focusSlot("explorer");
    } else {
      showGitWindow();
    }
  };

  /**
   * The explorer row under the cursor AS OF NOW. The selection comes from the
   * ref, never this render's snapshot: batched keys ("jh" from key repeat)
   * arrive as one input chunk and run in one React tick, and reading `selection`
   * there folded the row the cursor had just moved OFF.
   *
   * The ROWS are still this render's — they cannot be rebuilt mid-tick — which
   * is sound for the fold keys because they only reach the cursor row, the rows
   * ABOVE it (the parent scan) and the one below (the descend guard, which
   * fails closed). A fold or unfold at index p leaves every index ≤ p mapping
   * to the same row; only what is below p shifts.
   */
  const explorerRowNow = () => visibleItems.explorer[selectionRef.current.explorer];

  const bindingHandlers: Record<string, (key: KeyEvent) => void> = {
    ...staging.handlers,
    ...resolveCtl.handlers,
    ...planCtl.handlers,
    ...fileActions.handlers,
    ...branchActions.handlers,
    ...stashActions.handlers,
    ...remoteActions.handlers,
    ...worktreeActions.handlers,
    ...recentRepos.handlers,
    ...submoduleActions.handlers,
    ...tagActions.handlers,
    ...undoActions.handlers,
    ...historyActions.handlers,
    ...patchCtl.handlers,
    ...diffCtl.handlers,
    ...pathFilterCtl.handlers,
    ...mainSelectCtl.handlers,
    ...reviewCtl.handlers,
    ...mainSearchCtl.handlers,
    ...codeNav.handlers,

    // Cross-domain wiring the shell owns. v opens select mode ON the current
    // search match when one is committed (else the top visible line).
    "main.select": () => {
      // Select mode replaces the code-nav cursor (one cursor on screen at a
      // time — MainPane assumes the two never coexist).
      codeNav.dismiss();
      mainSelectCtl.enter(mainSearchCtl.currentAnchor());
    },
    // ctrl+s on a files row: scope the commits log to that row's path (a dir
    // row filters by its directory) and jump to the commits panel — the prompt
    // step is skipped because the path is already the selection. Cross-domain
    // (focus belongs to the shell), so it lives here, not in usePathFilter.
    "files.filterPath": () => {
      const path = selectedFile?.path ?? (selectedDir ? `${selectedDir.path}/` : undefined);
      if (path === undefined) {
        showNotice("no file selected");
        return;
      }
      pathFilterCtl.enter(path);
      focusSlot("commits");
    },
    "staging.commit": () => void commitCtl.openCommitModal(false),
    // lazygit's Universal.NewWorktree (w): one id in every ref-bearing
    // context; the ref comes from whichever panel is focused.
    "worktrees.newFromRef": () => {
      const open = worktreeActions.openRefWorktreeMenu;
      if (focus === "branches" && selectedBranch) {
        if (selectedBranch.unborn) {
          showNotice("no commits yet — nothing to branch from");
          return;
        }
        // The detached stand-in's name IS a rev (sha/tag label) but not a
        // branch — offer the ref routes without the checkout item.
        open({
          refLabel: selectedBranch.name,
          base: selectedBranch.name,
          localBranch: selectedBranch.detached ? undefined : selectedBranch.name,
          detachedDirName: selectedBranch.detached ? undefined : selectedBranch.name,
        });
      } else if (focus === "remotes" && selectedRemoteRow) {
        if (selectedRemoteRow.kind !== "branch") {
          showNotice("select a branch row");
          return;
        }
        const full = remoteBranchFullName(selectedRemoteRow.branch);
        open({
          refLabel: full,
          base: full,
          prefillName: selectedRemoteRow.branch.name,
          detachedDirName: selectedRemoteRow.branch.name,
        });
      } else if (focus === "tags" && selectedTag) {
        open({ refLabel: selectedTag.name, base: selectedTag.name });
      } else if (focus === "commits" && selectedCommit) {
        open({ refLabel: selectedCommit.shortHash, base: selectedCommit.hash });
      } else if (focus === "reflog" && selectedReflogEntry) {
        open({ refLabel: selectedReflogEntry.shortHash, base: selectedReflogEntry.sha });
      } else if (focus === "stash" && selectedStash) {
        open({ refLabel: selectedStash.ref, base: selectedStash.ref });
      }
    },
    // A files-panel key whose action belongs to the commit domain (lazygit's w).
    "files.commitNoHooks": () => commitCtl.openWipCommitModal(),
    // lazygit's staging-view e: the editor at the CURSOR's line. New-side
    // line when it exists (adds/context), old-side for a deletion row, and
    // a hunk-header cursor falls back to the hunk's first visible line.
    // The editor round-trip ends by reloading the OPEN staging view: the
    // rows must reflect the user's own edit, or the next selection maps a
    // stale snapshot onto the changed file (git apply refuses — no
    // corruption — but the edit-then-continue flow would dead-end). A
    // detached GUI editor returns immediately, so its reload is a no-op —
    // same limitation as lazygit's non-waiting presets.
    "staging.edit": () => {
      const state = staging.staging;
      if (!state) {
        return;
      }
      const row = state.rows[state.cursor];
      // A hunk-header cursor borrows its hunk's first line row; both branches
      // fall back new-side → old-side so a pure-deletion hunk still lands near.
      const lineRow =
        row?.type === "line"
          ? row
          : (state.rows.find(
              (candidate) => candidate.type === "line" && candidate.hunkIndex === row?.hunkIndex,
            ) as Extract<PatchRow, { type: "line" }> | undefined);
      const line = lineRow ? (lineRow.newNo ?? lineRow.oldNo) : null;
      void fileActions.editFile(state.path, line ?? undefined).then(() => staging.reloadIfOpen());
    },
    // lazygit's <c-f>: blame the staged changes for their base commit, then
    // JUMP the commits panel to it — selection + focus are shell property,
    // which is why this cross-domain handler lives here. Finds, never amends:
    // the destructive step stays behind the existing A/f verbs.
    "commits.findFixupBase": () => {
      if (activity !== "normal") {
        showNotice("finish the current operation first (m for options)");
        return;
      }
      void (async () => {
        const result = await findFixupBase(repo.root, commits);
        if ("error" in result) {
          showNotice(`✗ ${result.error}`);
          return;
        }
        const jump = () => {
          // LIVE list via the ref, not the keypress closure: the blame spawns
          // above take real time, and a watcher refresh mid-await would make
          // a captured index point at the wrong live row.
          const liveCommits = panelItemsRef.current.commits;
          const index = liveCommits.findIndex((commit) => commit.hash === result.sha);
          if (index < 0) {
            showNotice("✗ base commit vanished — refresh and retry");
            return;
          }
          if (panelFilters.commits.trim() !== "") {
            // Clearing the filter reshapes visibleItems, and the
            // restoreSelection effect would remap our UNFILTERED index
            // against the old FILTERED snapshot — landing the cursor one row
            // off while the notice names the right base (and A would amend
            // the wrong commit). Hand the effect the unfiltered snapshot so
            // identity restore keeps the index we set.
            setPanelFilters((current) => ({ ...current, commits: "" }));
            previousItemsRef.current = { ...previousItemsRef.current, commits: liveCommits };
          }
          setSelection((current) => ({ ...current, commits: index }));
          focusSlot("commits");
          const target = liveCommits[index]!;
          showNotice(`base ${target.shortHash} — A amends staged into it, F commits a fixup!`);
        };
        if (result.addedHunksIgnored) {
          // lazygit's warning: added-only hunks were ignored (their neighbor
          // heuristic is weaker), so the base may be incomplete.
          ctx.confirm(
            "Find fixup base?",
            "Hunks with only added lines were ignored — the base may be incomplete.",
            jump,
          );
          return;
        }
        jump();
      })();
    },
    // A commits-panel key whose action belongs to the tags domain.
    "commits.tag": () => {
      if (selectedCommit) {
        tagActions.openCreateModal(`New tag on ${selectedCommit.shortHash}`, selectedCommit.hash);
      }
    },
    // The mirror image: a tags-panel key that resets through the history
    // domain's menu, so a tag offers the same soft/mixed/hard choice a commit
    // does instead of a second, blunter reset.
    "tags.reset": () => {
      if (selectedTag) {
        tagActions.withCommit(selectedTag, historyActions.openResetMenu);
      }
    },
    "files.editHunks": () => {
      if (selectedFile) {
        // Conflicted files get the RESOLVE mode; the staging editor cannot
        // edit unmerged paths anyway (it refuses them with a notice).
        if (selectedFile.isUnmerged) {
          void resolveCtl.enterResolve(selectedFile);
        } else {
          void staging.enterStaging(selectedFile);
        }
      } else if (selectedDir) {
        // Enter on a directory row expands/collapses it.
        toggleDirCollapse(selectedDir);
      }
    },
    // lazygit's enter on a commit: its changed files. A patch starts by toggling
    // one in, which is why this is not a "build patch" key any more.
    "commits.viewFiles": () => {
      if (activity !== "normal") {
        showNotice("finish the current operation first (m for options)");
        return;
      }
      if (selectedCommit) {
        void patchCtl.enterPicker(selectedCommit);
      } else {
        showNotice("no commit selected");
      }
    },
    // Both keys TOGGLE against their OWN tab: pressing one while its tab is
    // showing goes back to the git panel the window was opened from, and
    // pressing the other switches tabs rather than leaving. (1-5 stays the way
    // back to a SPECIFIC panel.)
    "global.grep": () => {
      if (windowFocus === "search") {
        showGitWindow();
        return;
      }
      openSearchWindow();
    },
    "global.explorer": () => {
      if (windowFocus === "explorer") {
        showGitWindow();
        return;
      }
      openExplorerWindow();
    },
    "global.patchOptions": () => patchCtl.openOptionsMenu(),
    "commits.rebasePlan": () => {
      // The plan editor spans cursor..HEAD — a path-filtered list is
      // non-contiguous, so that span would include hidden commits.
      if (pathFilterCtl.active()) {
        showNotice("✗ not available while log is filtered — esc to clear");
        return;
      }
      // Same gate as the one-shot history edits (guardHistory): a plan
      // executes a rebase, which can't start while another op is paused.
      if (activity !== "normal") {
        showNotice("finish the current operation first (m for options)");
        return;
      }
      // The same custom-patch rule as guardHistory: the plan editor is a
      // history rewrite that would orphan the patch's anchor commit.
      if (patchCtl.isActive()) {
        showNotice("custom patch active — use ctrl+p (or reset it) first");
        return;
      }
      if (selectedCommit) {
        void planCtl.enterPlan(selectedCommit.hash);
      } else {
        showNotice("no commit selected");
      }
    },
    "files.commitEditor": () => void commitCtl.commitInEditor(),
    // lazygit's <c-t>. The TARGET comes from the focused panel: a path in the
    // files panel, otherwise the ref its diffing terminal already names. The
    // marked diffing ref replaces the left side, exactly as it does for the
    // in-app diff (lazygit's GetFromAndReverseArgsForDiff).
    "diff.tool": () => void openDifftool(),
    "files.toggleTree": () => settings.toggleFileTree(),
    // lazygit's two sort menus. Deliberately NOT lazygit's SetSelection(0):
    // this app remaps the cursor by item identity after every load
    // (restoreSelection), so the branch stays selected while the rows move
    // around it. Forcing 0 here would be worse than a no-op — the restore
    // effect reads the item at the CURRENT index, so it would retarget the
    // cursor to whatever happened to be first before the re-sort.
    "branches.sortOrder": () =>
      openModal({
        kind: "menu",
        title: "Sort local branches",
        selectedIndex: Math.max(0, BRANCH_SORTS.indexOf(settings.branchSort.value)),
        items: BRANCH_SORTS.map((sort) => ({
          label: `${sort === settings.branchSort.value ? "✓" : " "} ${sort}`,
          description: BRANCH_SORT_HINTS[sort],
        })),
        onPick: (index) => {
          closeModal();
          const picked = BRANCH_SORTS[index];
          if (picked && picked !== settings.branchSort.value) {
            settings.setBranchSort(picked);
            bumpRefresh();
          }
        },
      }),
    "remotes.sortOrder": () =>
      openModal({
        kind: "menu",
        title: "Sort remote branches",
        selectedIndex: Math.max(0, REMOTE_BRANCH_SORTS.indexOf(settings.remoteBranchSort.value)),
        items: REMOTE_BRANCH_SORTS.map((sort) => ({
          label: `${sort === settings.remoteBranchSort.value ? "✓" : " "} ${sort}`,
          description: BRANCH_SORT_HINTS[sort],
        })),
        onPick: (index) => {
          closeModal();
          const picked = REMOTE_BRANCH_SORTS[index];
          if (picked && picked !== settings.remoteBranchSort.value) {
            settings.setRemoteBranchSort(picked);
            bumpRefresh();
          }
        },
      }),
    // Folds are presentation, so these only mean anything where folds exist:
    // tree mode with no `/` narrowing (a filter flattens the rows).
    // One id, two trees (TREE_FOLD_ROWS): dispatch on which one is focused.
    // The files panel only has folds in tree mode, and neither has them under
    // a `/` query — the explorer's own guard lives in its controller.
    "list.collapseAll": () => {
      if (focus === "explorer") {
        explorerCtl.collapseAll();
      } else if (settings.fileTree.value && panelFilters.files === "") {
        setCollapsedDirs(allDirPaths(files));
      }
    },
    "list.expandAll": () => {
      if (focus === "explorer") {
        explorerCtl.expandAll();
      } else if (settings.fileTree.value && panelFilters.files === "") {
        setCollapsedDirs(new Set());
      }
    },
    "files.statusFilter": () =>
      openModal({
        kind: "menu",
        title: "Filter files by status",
        selectedIndex: Math.max(0, FILE_STATUS_FILTERS.indexOf(filesStatusFilter)),
        items: FILE_STATUS_FILTERS.map((filter) => ({
          label: `${filter === filesStatusFilter ? "✓" : " "} ${filter}`,
        })),
        onPick: (index) => {
          closeModal();
          const picked = FILE_STATUS_FILTERS[index];
          if (picked) {
            // No cursor reset: restoreSelection keeps the selected FILE while
            // the list narrows, and clamps when that file is filtered out.
            setFilesStatusFilter(picked);
          }
        },
      }),
    "files.viewFile": () =>
      setFilesViewMode((mode) =>
        mode === "diff" ? "hints" : mode === "hints" ? "inplace" : "diff",
      ),
    "explorer.open": () => {
      const row = explorerRowNow();
      if (row?.kind === "dir") {
        explorerCtl.toggleDir(row);
      } else if (row) {
        setFocus("main"); // read the file: scroll keys move the pane
      }
    },
    // l: unfold, then descend. A folded dir opens under the cursor (the row
    // stays put, as every tree does); pressing it again steps onto the first
    // child, which is the NEXT row by construction — the builder emits a dir's
    // descendants immediately after it. The depth guard is what keeps that
    // true for an expanded dir with nothing under it yet (a grafted ignored
    // dir reads its children one refresh later): the next row is a sibling
    // then, and stepping onto it would read as "l skipped a row". It is also
    // what makes the descend fail CLOSED on the one stale read left here —
    // rows batched behind an expand in the same tick have no children yet.
    "explorer.expand": () => {
      const rows = visibleItems.explorer;
      const index = selectionRef.current.explorer;
      const row = rows[index];
      if (row?.kind === "dir") {
        if (!explorerCtl.isDirExpanded(row.chain)) {
          explorerCtl.setDirExpanded(row.chain, true);
          return;
        }
        const below = rows[index + 1];
        if (below && below.depth > row.depth) {
          moveSelection("explorer", 1);
        }
      } else if (row) {
        setFocus("main"); // same landing as enter — l l l walks a path in
      }
    },
    // h: fold the dir under the cursor; from a file or an already-folded dir,
    // jump to the parent row and fold THAT (nvim-tree's close_node), so h h h
    // walks back out.
    "explorer.collapse": () => {
      const rows = visibleItems.explorer;
      const index = selectionRef.current.explorer;
      const row = rows[index];
      if (row?.kind === "dir" && explorerCtl.isDirExpanded(row.chain)) {
        explorerCtl.setDirExpanded(row.chain, false);
        return;
      }
      const parent = parentDirRow(rows, index);
      if (!parent) {
        return; // top level, or the flat rows a committed `/` query produces
      }
      setSelection((current) => ({ ...current, explorer: parent.index }));
      explorerCtl.setDirExpanded(parent.row.chain, false);
    },
    "explorer.edit": () => {
      const row = explorerRowNow();
      const selectedExplorerFile = row?.kind === "file" ? row.item : undefined;
      if (!selectedExplorerFile) {
        showNotice("select a file to edit");
        return;
      }
      if (explorerRev) {
        // The rows are a COMMIT's tree: the worktree file behind that path may
        // differ from what is on screen, or not exist at all. Editing what you
        // are not looking at is the trap, so refuse and name the way back.
        showNotice(`✗ browsing ${explorerRev.label} — esc back to the worktree`);
        return;
      }
      void fileActions.editFile(selectedExplorerFile.path);
    },
    // Enter in the remotes panel: the files-panel dir gesture on a remote
    // header, the ordinary focus-the-log on a branch row. Shell-wired because
    // focus belongs to the shell.
    "remotes.open": () => {
      if (selectedRemoteRow?.kind === "remote") {
        toggleRemoteExpand(selectedRemoteRow.remote.name);
      } else if (selectedRemoteRow) {
        setFocus("main");
      }
    },
    "explorer.viewFile": () =>
      setExplorerViewMode((mode) =>
        mode === "hints" ? "inplace" : mode === "inplace" ? "diff" : "hints",
      ),
    "commits.tree": () => {
      if (selectedCommit) {
        openRevLens({ rev: selectedCommit.hash, label: selectedCommit.shortHash });
      }
    },
    // Reflog cross-domain wiring (the log.pick / commits.tree precedents):
    // cherry-pick, browse-tree, and new-branch all target the selected entry.
    "reflog.cherryPick": () => {
      if (selectedReflogEntry) {
        historyActions.cherryPickCommit(
          reflogRowAsCommit(selectedReflogEntry),
          status?.branch.head ?? "HEAD",
        );
      }
    },
    "reflog.tree": () => {
      if (selectedReflogEntry) {
        openRevLens({ rev: selectedReflogEntry.sha, label: selectedReflogEntry.shortHash });
      }
    },
    "files.refresh": () => bumpRefresh(),
    "commits.newBranch": () => {
      if (selectedCommit) {
        branchActions.openNewBranchAt(selectedCommit.hash);
      } else {
        showNotice("no commit selected");
      }
    },
    // lazygit's e. Same guards as the plan editor it opens (a rebase cannot
    // start while another op is paused, a filtered log is non-contiguous, and a
    // history rewrite would orphan an active patch's anchor).
    "commits.editCommit": () => {
      if (pathFilterCtl.active()) {
        showNotice("✗ not available while log is filtered — esc to clear");
        return;
      }
      if (activity !== "normal") {
        showNotice("finish the current operation first (m for options)");
        return;
      }
      if (patchCtl.isActive()) {
        showNotice("custom patch active — reset it first");
        return;
      }
      if (!selectedCommit) {
        showNotice("no commit selected");
        return;
      }
      // A one-commit range cannot be planned, and editing the tip is amend.
      if (selectedCommit.hash === panelItemsRef.current.commits[0]?.hash) {
        showNotice("that is HEAD — A amends it");
        return;
      }
      void planCtl.enterPlan(selectedCommit.hash, { edit: true });
    },
    "reflog.newBranch": () => {
      if (selectedReflogEntry) {
        branchActions.openNewBranchAt(selectedReflogEntry.sha);
      }
    },
    "branches.tree": () => {
      if (selectedBranch?.unborn) {
        // Not a rev (no commit yet): the lens would open empty, then auto-drop
        // with a misleading "no longer exists" notice.
        showNotice("no commits yet — nothing to browse");
        return;
      }
      if (selectedBranch) {
        // Base = the checkout AT PIN TIME (HEAD's sha, from the commits
        // list): a later checkout must not silently change what the
        // decorations mean mid-lens. Merge-base semantics live in the
        // loaders (three-dot), so a merely-behind branch decorates empty
        // instead of painting HEAD's own advances as deletions.
        openRevLens({
          rev: selectedBranch.name,
          label: selectedBranch.name,
          base: commits[0]?.hash ?? "HEAD",
        });
      }
    },
    "log.tree": () => {
      if (mainContent.kind === "log") {
        const target = mainContent.commits[resolveLogCursor(logCursorRef.current, mainContent)];
        if (target) {
          openRevLens({ rev: target.hash, label: target.shortHash });
        }
      }
    },
    // Same behavior as global.jump; the row exists so the footer names the
    // way back while the git panels' badges are off screen. Resolved against
    // ITS OWN live keys, so overriding global.jump cannot desync it.
    "explorer.jumpBack": (key) => {
      const target = panelJumpTarget(key, "explorer.jumpBack");
      if (target) {
        focusSlot(target);
      }
    },
    "search.jumpBack": (key) => {
      const target = panelJumpTarget(key, "search.jumpBack");
      if (target) {
        focusSlot(target);
      }
    },
    "log.pick": () => {
      if (mainContent.kind === "log") {
        // The ref, not the render-derived row: a move batched into the same
        // tick (key repeat "j space") must shift the pick target with it.
        const target = mainContent.commits[resolveLogCursor(logCursorRef.current, mainContent)];
        if (target) {
          historyActions.cherryPickCommit(target, status?.branch.head ?? "HEAD");
        }
      }
    },

    // The cherry-pick copy buffer. Each copyPick gathers its context's
    // selection + full list (for list-order re-filtering) and hands them to the
    // buffer hook — the log.pick / reflog.cherryPick cross-domain idiom. The
    // full list is the UNFILTERED panel list so the paste order stays git-log
    // order even under a `/` filter.
    "commits.copyPick": () => {
      const range = rangeItems("commits");
      cherryBuffer.copy(
        "commits",
        range ?? (selectedCommit ? [selectedCommit] : []),
        panelItemsRef.current.commits,
      );
      // Copy CONSUMES the range like every other range verb (the activeRange
      // idiom) — the anchor clears, so un-copying is cursor-toggle or ctrl+r.
      if (range !== null) {
        clearRange("commits");
      }
    },
    "reflog.copyPick": () => {
      if (selectedReflogEntry) {
        cherryBuffer.copy(
          "reflog",
          [reflogRowAsCommit(selectedReflogEntry)],
          panelItemsRef.current.reflog.map(reflogRowAsCommit),
        );
      }
    },
    "log.copyPick": () => {
      if (mainContent.kind === "log") {
        const target = mainContent.commits[resolveLogCursor(logCursorRef.current, mainContent)];
        if (target) {
          cherryBuffer.copy("log", [target], mainContent.commits);
        }
      }
    },
    "commits.pastePick": () => {
      // V pastes the copy buffer relative to the visible list's HEAD; a
      // filtered list is non-contiguous, so refuse until it is cleared.
      if (pathFilterCtl.active()) {
        showNotice("✗ not available while log is filtered — esc to clear");
        return;
      }
      cherryBuffer.paste();
    },
    "commits.resetPick": () => cherryBuffer.reset(),

    // B toggles the rebase-base mark on the selected (narrowed) commit. HEAD is
    // detected against the UNFILTERED list's row 0 (isHeadCommit's idiom), so
    // the refusal holds even when a `/` filter reorders the visible rows.
    "commits.markBase": () => {
      if (selectedCommit) {
        rebaseMark.toggle(
          selectedCommit,
          panelItemsRef.current.commits[0]?.hash === selectedCommit.hash,
        );
      }
    },
    "commits.selectBranch": () => void selectBranchCommits(),

    // lazygit's rebase-options menu. The three verbs are reachable ONLY here,
    // by item shortcut (c/a/s) or cursor — never as bare keys, so no panel verb
    // means something else while an operation is paused. Skip is omitted when
    // the state cannot skip, as lazygit omits it (CanSkip).
    "op.menu": () => {
      if (activity === "normal") {
        showNotice("not merging or rebasing");
        return;
      }
      const actions: Array<{ label: string; key: string; danger?: boolean; run: () => void }> = [
        { label: "continue", key: "c", run: continueCurrentOperation },
        { label: "abort", key: "a", danger: true, run: abortCurrentOperation },
      ];
      if (canSkipOperation(activity)) {
        actions.splice(1, 0, { label: "skip", key: "s", danger: true, run: skipCurrentOperation });
      }
      openModal({
        kind: "menu",
        title: `${activity.replace("-", " ")} options`,
        selectedIndex: 0,
        items: actions.map(({ label, key, danger }) => ({ label, key, danger })),
        onPick: (index) => {
          closeModal();
          actions[index]?.run();
        },
      });
    },

    "log.down": () => moveLogCursor(1),
    "log.up": () => moveLogCursor(-1),
    "log.first": () => moveLogCursor("first"),
    "log.last": () => moveLogCursor("last"),
    // Through focusPanel, not a bare setFocus: leaving must forget the cursor.
    "log.back": () => focusPanel(contentSource),

    "references.down": () => moveRefCursor(1),
    "references.up": () => moveRefCursor(-1),
    "references.first": () => moveRefCursor("first"),
    "references.last": () => moveRefCursor("last"),
    "references.pick": () => pickReference(),
    // esc drops the references mask and KEEPS focus on main — the origin file
    // view re-derives (A4). Unlike log.back, it does NOT eject to the sidebar:
    // references launches from a focused main-pane file view, not a panel.
    "references.back": () => clearReferences(),

    // esc peels the chain one layer at a time: the hover strip, then an active
    // code-nav cursor (both inside codeNav.peel), then a committed search, then
    // an active jump view (leaving the chain), then focus back to the source
    // panel. ctrl+o/tab are the only walks through the jump chain hop by hop.
    "main.back": () => {
      if (codeNav.peel()) {
        return;
      }
      if (mainSearchCtl.peelBack()) {
        return;
      }
      if (lspJumpRef.current || jumpStackRef.current.length > 0) {
        lspJumpRef.current = null;
        setLspJump(null);
        jumpStackRef.current = [];
        setJumpStack([]);
        forwardStackRef.current = [];
        return;
      }
      // No visible jump layer left. A full unwind (g then ctrl+o) empties both
      // back-stacks while leaving the forward stack non-empty; clear it as we
      // leave so a later tab can't resurrect a jump into a view already left —
      // but in the SAME keypress that exits, never as its own invisible layer
      // (an esc that appears to do nothing).
      forwardStackRef.current = [];
      setFocus(contentSource);
    },
    // ctrl+o / tab: walk the jump list back and forward (vim's ctrl+o /
    // ctrl+i). Both push where you ARE onto the other stack before landing, so
    // the two directions are exact inverses.
    "main.jumpBack": () => {
      const stack = jumpStackRef.current;
      const from = stack[stack.length - 1];
      if (!from) {
        showNotice("no jump to go back to");
        return;
      }
      const here = currentJumpPosition();
      if (here) {
        forwardStackRef.current = [...forwardStackRef.current, here];
      }
      const nextStack = stack.slice(0, -1);
      jumpStackRef.current = nextStack;
      setJumpStack(nextStack);
      gotoJumpEntry(from);
    },
    "main.jumpForward": () => {
      const forward = forwardStackRef.current;
      const to = forward[forward.length - 1];
      if (!to) {
        showNotice("no jump to go forward to");
        return;
      }
      const here = currentJumpPosition();
      if (here) {
        const nextStack = [...jumpStackRef.current, here];
        jumpStackRef.current = nextStack;
        setJumpStack(nextStack);
      }
      forwardStackRef.current = forward.slice(0, -1);
      gotoJumpEntry(to);
    },
    "main.down": () => mainScrollBy(scrollSpeed),
    "main.up": () => mainScrollBy(-scrollSpeed),
    "main.halfDown": () => mainScrollBy(Math.ceil(mainPage() / 2)),
    "main.halfUp": () => mainScrollBy(-Math.ceil(mainPage() / 2)),
    "main.pageDown": () => mainScrollBy(mainPage()),
    "main.pageUp": () => mainScrollBy(-mainPage()),
    "main.first": () => mainScrollRef.current?.scrollTo(0),
    "main.last": () => mainScrollRef.current?.scrollTo(mainScrollRef.current.scrollHeight),
    // The full-diff escape hatch: only when THIS view was truncated (else the
    // rebuild would be identical but skip the cache pointlessly). The content
    // effect rebuilds at the circuit-breaker ceiling; the reset effect clears
    // it on the next selection change.
    "main.fullDiff": () => {
      if (
        (mainContent.kind === "diff" || mainContent.kind === "commit") &&
        mainContent.truncation !== undefined
      ) {
        setFullBudget(true);
      }
    },

    "cmdlog.back": () => setCmdlogFocused(false),
    "cmdlog.down": () => cmdlogScrollBy(scrollSpeed),
    "cmdlog.up": () => cmdlogScrollBy(-scrollSpeed),
    "cmdlog.halfDown": () => cmdlogScrollBy(Math.ceil(cmdlogPage() / 2)),
    "cmdlog.halfUp": () => cmdlogScrollBy(-Math.ceil(cmdlogPage() / 2)),
    "cmdlog.first": () => cmdlogScrollRef.current?.scrollTo(0),
    "cmdlog.last": () => cmdlogScrollRef.current?.scrollTo(cmdlogScrollRef.current.scrollHeight),

    "list.down": () => focus !== "main" && moveSelection(focus, 1),
    "list.up": () => focus !== "main" && moveSelection(focus, -1),
    "list.first": () => focus !== "main" && moveSelection(focus, "first"),
    "list.last": () => focus !== "main" && moveSelection(focus, "last"),
    // No cursor reset here: reaching a panel (the only place list.open fires)
    // already cleared the log cursor in focusPanel.
    "list.open": () => setFocus("main"),
    // lazygit's h/l panel movement, same handlers as tab/shift+tab. Live in
    // the list context only, so the main pane keeps h/← as back.
    "list.prevPanel": () => cyclePanel(-1),
    "list.nextPanel": () => cyclePanel(1),
    // The universal yank: what a row copies is a registry fact (yankText).
    // Commits' bespoke sha/range yank shadows this by dispatch order, so no
    // yankText there; panels without one (none today) would no-op.
    "list.yank": () => {
      if (focus === "main" || focus === "status") {
        return;
      }
      const yankText = PANEL_DEFS[focus].yankText as ((item: unknown) => string) | undefined;
      const item = visibleItems[focus][selection[focus]];
      if (!yankText || item === undefined) {
        return;
      }
      const text = yankText(item);
      // A false return means NOTHING was written (over the OSC 52 budget) —
      // reporting "yanked" there would lie, as staging's yank already knows.
      if (!copyToClipboard(text)) {
        showNotice("too long to copy");
        return;
      }
      showNotice(`yanked ${text}`);
    },
    // lazygit's v: anchor a range at the cursor (sticky — j/k then extends);
    // pressing it again cancels.
    "list.rangeToggle": () => {
      if (focus !== "main" && focus !== "status") {
        toggleRangeAnchor(focus);
      }
    },
    // lazygit's shift+↓/↑ (and our J/K): one-off extend, starting the range
    // at the cursor when none is active.
    "list.rangeDown": () => {
      if (focus !== "main" && focus !== "status") {
        // Panels without range verbs degrade to plain movement (no notice —
        // shift+j is a reasonable "move" habit to bring from other panels).
        if (PANEL_DEFS[focus].rangeSelect && rangeAnchorsRef.current[focus] === null) {
          toggleRangeAnchor(focus);
        }
        moveSelection(focus, 1);
      }
    },
    "list.rangeUp": () => {
      if (focus !== "main" && focus !== "status") {
        if (PANEL_DEFS[focus].rangeSelect && rangeAnchorsRef.current[focus] === null) {
          toggleRangeAnchor(focus);
        }
        moveSelection(focus, -1);
      }
    },
    // lazygit's J/K: scroll the main pane from a panel. mainScrollBy is a ref
    // call, so it needs no focus; it no-ops when a grown mode has unmounted the
    // pane, which is the same nothing lazygit's full-screen mode leaves.
    "list.scrollMainDown": () => mainScrollBy(scrollSpeed),
    "list.scrollMainUp": () => mainScrollBy(-scrollSpeed),
    // lazygit's ,/. — a page is the panel's visible rows, read from the
    // scrollbox registry (lib/panelViewport). No height yet (first frame, or a
    // grown mode unmounted the panel) falls back to a modest jump rather than
    // flinging the cursor.
    "list.pageDown": () => {
      if (focus !== "main" && focus !== "status") {
        moveSelection(focus, panelViewportRows(focus) ?? 10);
      }
    },
    "list.pageUp": () => {
      if (focus !== "main" && focus !== "status") {
        moveSelection(focus, -(panelViewportRows(focus) ?? 10));
      }
    },
    "list.filter": () => {
      if (focus !== "main" && focus !== "status") {
        // The narrowing rows reshuffle under an anchored span; drop it.
        clearRange(focus);
        // The explorer's filter is fff-served: bring the engine up on the
        // filter's OPEN so the first keystroke already searches (the lazy
        // rule holds — no other panel's filter creates it, and a lens
        // filter stays substring so no engine is needed there either).
        if ((focus === "explorer" && !explorerRev) || focus === "files" || focus === "search") {
          getSearchClient(repo.root);
        }
        setFilterEditing(focus);
      }
    },
    "list.clearFilter": () => {
      // esc peels the range first — it is the most recently added layer.
      if (focus !== "main" && focus !== "status" && rangeAnchorsRef.current[focus] !== null) {
        clearRange(focus);
        return;
      }
      if (focus !== "main" && focus !== "status" && panelFilters[focus].trim() !== "") {
        setPanelFilters((current) => ({ ...current, [focus]: "" }));
        return;
      }
      // Then a VISIBLE cherry-pick copy buffer (the copy-source panels only): a
      // hidden (didPaste) or empty buffer declines, so esc keeps peeling.
      if ((focus === "commits" || focus === "reflog") && cherryBuffer.clearForEsc()) {
        return;
      }
      // Then a VISIBLE rebase-base mark (commits panel only): one layer under
      // the copy buffer, above the path filter (most-recently-armed first).
      if (focus === "commits" && rebaseMark.clearForEsc()) {
        return;
      }
      // With no filter to clear, esc peels the panel back one layer: files
      // out of file view; the explorer out of diff view, THEN out of a
      // revision lens back to the worktree.
      if (focus === "files" && filesViewMode !== "diff") {
        setFilesViewMode("diff");
      } else if (focus === "explorer" && explorerViewMode !== "hints") {
        setExplorerViewMode("hints");
      } else if (focus === "explorer" && explorerRev) {
        setExplorerRev(null);
      } else if (focus === "commits" && pathFilterCtl.exit()) {
        // On the commits panel, a path filter is the next layer under the copy
        // buffer (handled above) — clear it before the global diffing mark.
        // exit() returns false when inactive, so peeling continues to diffing.
      } else if (!diffCtl.exit()) {
        // The outermost layer: an armed diffing mode (the mark is global, so
        // esc releases it from any LIST panel; from the main pane the first esc
        // is main.back). exit() returns false when nothing was armed — then the
        // FINAL fallback is popping back to the superproject after a submodule
        // descent (no-op when the stack is empty).
        popRepoBack();
      }
    },

    "filter.apply": () => {
      if (filterEditing) {
        const panel = filterEditing;
        // Commit the trimmed form so the indicator/clear guards and the
        // matcher (which trims) can never disagree about "filter active".
        setPanelFilters((current) => ({ ...current, [panel]: current[panel].trim() }));
      }
      setFilterEditing(null);
    },
    "filter.clear": () => {
      if (filterEditing) {
        const panel = filterEditing;
        setPanelFilters((current) => ({ ...current, [panel]: "" }));
        setFilterEditing(null);
      }
    },
    "filter.dismiss": () => {
      // Reads the query from BEFORE this keystroke: a backspace that deleted
      // the last character no-ops here (the input consumed it), so only a
      // backspace on an already-empty query dismisses the filter.
      if (filterEditing && panelFilters[filterEditing] === "") {
        setFilterEditing(null);
      }
    },

    "global.commit": () => void commitCtl.openCommitModal(false),
    "global.amend": () => void commitCtl.openCommitModal(true),
    "global.jump": (key) => {
      const target = panelJumpTarget(key);
      if (target) {
        focusSlot(target);
      }
    },
    "global.nextPanel": () => cyclePanel(1),
    "global.prevPanel": () => cyclePanel(-1),
    "branches.nextTab": () => cycleTab(1),
    "branches.prevTab": () => cycleTab(-1),
    "global.refresh": () => bumpRefresh(),
    // lazygit's :. The run reuses the custom-command terminal path — same
    // preview-free semantics as lazygit (its prompt runs on confirm), same
    // suspend/refresh/log plumbing. The history behind it is lazygit's too:
    // 1000 entries in the global state file, offered as a filtered suggestion
    // list rather than bash-style ↑ recall.
    "global.shellCommand": () => {
      // For the NEXT open: the file is shared with every other stage process,
      // and this is the cheapest place to notice their commands. The modal
      // below takes the corpus as it stands, synchronously.
      void reloadShellHistory();
      openModal({
        kind: "typeahead",
        title: "Shell command",
        placeholder: "command",
        suggestions: shellHistoryRef.current,
        // A PROMPT, not a picker: typing a brand-new command is the common
        // case, so enter runs what was typed…
        picker: false,
        // …even when an old command happens to match it. History is a recall
        // aid, not a set of valid answers: `git status` has to stay runnable
        // once `git status --short` is in the list. ↑↓ takes a stored one.
        literalSubmit: true,
        // The leading-space rule (core/state.ts) needs the space to survive
        // the modal.
        preserveWhitespace: true,
        onSubmit: (command) => {
          closeModal();
          if (command.trim() !== "") {
            void (async () => {
              // Recorded — and on DISK — BEFORE the run, as lazygit does it: a
              // command that FAILED is the one you most want to recall and
              // fix, and the run blocks the loop, so a signal arriving during
              // it would exit with the write still queued.
              await recordShellCommand(command);
              await reloadShellHistory();
              await customCmds.executeCustomCommand(command, "terminal");
            })();
          }
        },
        onDelete: (command) =>
          void (async () => {
            await forgetShellCommand(command);
            await reloadShellHistory();
          })(),
      });
    },
    // lazygit's +/_: cycle how much room the focused area gets (SCREEN_MODES
    // owns the order and the wrap).
    "global.nextScreenMode": () => cycleScreenMode(1),
    "global.prevScreenMode": () => cycleScreenMode(-1),
    // lazygit's <c-z>: hand the terminal back to the shell. SIGCONT (fg)
    // resumes the renderer and repaints via the refresh. SIGSTOP, not
    // lazygit's SIGTSTP: bun swallows TSTP (self-sent AND external — measured
    // 2026-07-16, process stays running), while STOP is unblockable and the
    // shell's fg sends CONT either way.
    "global.suspend": () => {
      try {
        renderer.suspend();
      } catch {
        // Not suspendable (tests/pipes): don't stop a process we can't restore.
        return;
      }
      process.once("SIGCONT", () => {
        try {
          renderer.resume();
        } catch {
          // Nothing to resume when suspend was a no-op.
        }
        bumpRefresh();
      });
      process.kill(process.pid, "SIGSTOP");
    },
    // lazygit's <c-w>: session-only, read views only. Unreachable while the
    // staging editor is open (its isolated context) — which is exactly
    // lazygit's own refusal, minus the toast.
    "global.whitespace": () => {
      const next = !diffIgnoresWhitespace();
      setIgnoreWhitespace(next);
      showNotice(next ? "hiding whitespace changes in diffs" : "showing whitespace changes");
      bumpRefresh();
    },
    // lazygit's }/{: session-only (set() without saveConfig — the settings
    // row is the persistent path, same split as the command log's @).
    "global.moreContext": () => nudgeDiffContext(1),
    "global.lessContext": () => nudgeDiffContext(-1),
    // lazygit's )/(: session-only rename-similarity nudge (the settings row persists).
    "global.moreRenames": () => nudgeRenameThreshold(5),
    "global.lessRenames": () => nudgeRenameThreshold(-5),
    // lazygit's extrasMenu shape: a two-item menu, not a bare toggle, so
    // "focus" is discoverable. Session-only — set(), never saveConfig.
    "global.commandLog": () => {
      const visible = settings.commandLog.ref.current;
      openModal({
        kind: "menu",
        title: "Command log",
        items: [
          { label: visible ? "hide command log" : "show command log" },
          { label: "focus command log" },
        ],
        selectedIndex: 0,
        onPick: (index) => {
          closeModal();
          if (index === 0) {
            settings.commandLog.set(!visible);
            if (visible) {
              // Hiding while focused would strand the isolated key mode on an
              // invisible strip — nothing on screen would explain dead keys.
              setCmdlogFocused(false);
            }
          } else {
            settings.commandLog.set(true);
            setCmdlogFocused(true);
          }
        },
      });
    },
    "global.settings": () =>
      openModal({
        kind: "settings",
        tab: "theme",
        // Open with the cursor on the active selection so j/k browses from there.
        selectedIndex: Math.max(0, filterThemeIds("").indexOf(settings.themeSelection.ref.current)),
        filter: "",
        filterEditing: false,
        recording: false,
      }),
    "global.help": () => openModal({ kind: "help", filter: "", filterEditing: false }),
    "global.quit": (key) => {
      // ctrl+c is the force path and always quits immediately, like lazygit.
      if (confirmOnQuit && !key.ctrl) {
        ctx.confirm("Quit stage?", "Exit and return to the shell.", () => onQuit());
      } else {
        onQuit();
      }
    },
  };

  useKeyboard((key) => {
    if (key.eventType === "release") {
      return;
    }

    // One modal gate: the active modal owns the keyboard. Gate on the REF,
    // not the render snapshot: a key that opened or closed a modal earlier in
    // this same tick must already steer the keys behind it.
    const gateModal = activeModalRef.current;
    if (gateModal) {
      switch (gateModal.kind) {
        case "settings": {
          settingsModal.handleKey(gateModal, key);
          return;
        }
        case "changelog": {
          // Scrollable, so the list keys reach the scrollbox and everything
          // else dismisses — the welcome's "any key" rule, minus the keys that
          // are how you read a body taller than the frame.
          // The list keys reach the scrollbox; everything else dismisses. The
          // welcome's "any key" rule, minus the keys that are how you read a
          // body taller than the frame — several releases at once always is.
          const notesScroll = changelogScrollRef.current;
          if (notesScroll && matchesBindingId("list.down", key)) {
            notesScroll.scrollTo(notesScroll.scrollTop + 1);
            return;
          }
          if (notesScroll && matchesBindingId("list.up", key)) {
            notesScroll.scrollTo(Math.max(0, notesScroll.scrollTop - 1));
            return;
          }
          gateModal.onDismiss();
          return;
        }
        case "welcome": {
          // ANY key dismisses, including keys that mean something behind it:
          // the modal says "any key to start". The modal's own onDismiss, so
          // the keyboard and the backdrop click run the same path.
          gateModal.onDismiss();
          return;
        }
        case "help": {
          const helpScroll = helpScrollRef.current;
          // `/` narrows the reference. Printable keys belong to the query while
          // it is open, which is what keeps j/k out of the scroll handler below
          // — the settings modal's rule, and the reason this branch comes first.
          if (gateModal.filterEditing) {
            const setFilter = (next: string, editing: boolean) => {
              applyModal((current) =>
                current?.kind === "help"
                  ? { ...current, filter: next, filterEditing: editing }
                  : current,
              );
              // Narrowing shortens the body: a scroll position from the wider
              // list would sit past the end, showing blank space.
              helpScroll?.scrollTo(0);
            };
            if (isEnterKey(key)) {
              setFilter(gateModal.filter, false);
            } else if (isEscapeKey(key)) {
              setFilter("", false);
            } else if (isQuitKey(key) && key.ctrl) {
              // ctrl+c stays the escape hatch while typing (plain q is text).
              closeModal();
            } else if (key.name === "backspace") {
              // Backspace past an empty query dismisses it, like the panel bars.
              setFilter(gateModal.filter.slice(0, -1), gateModal.filter !== "");
            } else if (
              key.sequence &&
              key.sequence.length === 1 &&
              key.sequence >= " " &&
              !key.ctrl &&
              !key.meta &&
              !key.option
            ) {
              setFilter(gateModal.filter + key.sequence, true);
            }
            return;
          }
          if (key.sequence === "/") {
            applyModal((current) =>
              current?.kind === "help" ? { ...current, filterEditing: true } : current,
            );
            return;
          }
          // The reference outgrows short terminals; j/k (live bindings, so
          // overrides apply) scroll it.
          if (helpScroll && matchesBindingId("list.down", key)) {
            helpScroll.scrollTo(helpScroll.scrollTop + 1);
            return;
          }
          if (helpScroll && matchesBindingId("list.up", key)) {
            helpScroll.scrollTo(Math.max(0, helpScroll.scrollTop - 1));
            return;
          }
          // Fixed close keys plus the live help/quit bindings, so a remapped
          // help key toggles the modal closed too.
          // A kept query is cleared by the FIRST esc; only the next one closes
          // (the settings modal's two-step, so a narrowed reference is not lost
          // by the reflex that dismisses it).
          if (isEscapeKey(key) && gateModal.filter !== "") {
            applyModal((current) =>
              current?.kind === "help" ? { ...current, filter: "" } : current,
            );
            helpScroll?.scrollTo(0);
            return;
          }
          if (
            isEscapeKey(key) ||
            isQuitKey(key) ||
            isHelpKey(key) ||
            isEnterKey(key) ||
            matchesBindingId("global.help", key) ||
            matchesBindingId("global.quit", key)
          ) {
            closeModal();
          }
          return;
        }
        case "commit":
        case "comment":
        case "input":
        case "typeahead":
        case "tag":
          // Modal-local and fixed, like confirm's y/n: inside the commit
          // editor every printable key belongs to the message, so the signer
          // unlock takes a chord — and the whole point is that the typed
          // message survives it (the editor is never unmounted for it).
          if (gateModal.kind === "commit" && isUnlockSignerKey(key)) {
            // confirmAbandon: unlike the stall modal — whose own line says
            // "(ends this write)" — nothing here has told the user that a write
            // in flight is about to be killed, and ctrl+g is readline's cancel,
            // so it arrives by accident. The confirmation is a second press,
            // because the confirm MODAL would evict this editor and take the
            // typed message with it.
            unlockSignerRef.current({ confirmAbandon: true });
            return;
          }
          // The focused textarea/input owns every key; esc/submit are inline.
          // Escape ALSO closes here: when healthy this doubles the component's
          // own esc-cancel (closeModal is idempotent), but when the modal has
          // CRASHED into the boundary fallback its inline handlers are gone —
          // the gate is the only layer left that can free the keyboard.
          if (isEscapeKey(key)) {
            closeModal();
          }
          return;
        case "identity":
          // Like the input modals above, but esc RETURNS to settings (onCancel),
          // not a bare close — the crash-safety fallback must still land the user
          // back on the about tab. Healthy, this doubles the inline esc-cancel
          // (both reopen the same settings modal, harmless).
          if (isEscapeKey(key)) {
            gateModal.onCancel();
          }
          return;
        case "confirm": {
          // A requireYes modal accepts only the literal `y`, never Enter — so a
          // repeat/double Enter from the preceding prompt step can't flow into
          // "run" (the footer already advertises "y confirm", not enter).
          const isYes = isConfirmYesKey(key) && !(gateModal.requireYes && isEnterKey(key));
          if (isYes) {
            const pending = gateModal;
            closeModal();
            // Confirm actions are arbitrary async work; a rejection here must
            // become a notice, never an unhandledRejection the crash handler
            // fatals on.
            void Promise.resolve(pending.action()).catch(reportError);
          } else if (isConfirmNoKey(key)) {
            gateModal.onCancel?.();
            closeModal();
          }
          return;
        }
        case "stalled": {
          // Fixed matchers, like confirm's y/n: this modal opens on its own,
          // over any context, and aborting LOSES work — so it takes a
          // deliberate `x` and never Enter. esc/q keep waiting (the write runs
          // on; the modal returns nothing to answer).
          if (isStallAbortKey(key)) {
            gateModal.onAbort();
          } else if (isStallUnlockKey(key)) {
            gateModal.onUnlock();
          } else if (isEscapeKey(key) || isQuitKey(key)) {
            gateModal.onKeepWaiting();
          }
          return;
        }
        case "review": {
          // The list is cursor-driven, so its keys route through the SAME
          // review.* bindings the table defines (config remaps apply here too)
          // and land on the controller's handlers — the modal owns no state.
          for (const id of [
            "review.down",
            "review.up",
            "review.first",
            "review.last",
            "review.pick",
            "review.copy",
            "review.send",
            "review.edit",
            "review.delete",
          ]) {
            if (matchesBindingId(id, key)) {
              bindingHandlers[id]?.(key);
              return;
            }
          }
          if (isEscapeKey(key) || matchesBindingId("global.review", key)) {
            reviewCtl.handlers["review.back"]?.();
          } else if (matchesBindingId("global.quit", key)) {
            closeModal();
          }
          return;
        }
        case "menu": {
          // A loading menuFromCommand: only esc is live. No nav — moveMenu would
          // re-spread the modal object and defeat the load's identity guard.
          if (gateModal.disabled) {
            if (isEscapeKey(key) || isQuitKey(key) || matchesBindingId("global.quit", key)) {
              dismissMenu(gateModal);
            }
            return;
          }
          const moveMenu = (delta: number) =>
            applyModal((current) =>
              current?.kind === "menu"
                ? {
                    ...current,
                    selectedIndex: clampIndex(current.selectedIndex + delta, current.items.length),
                  }
                : current,
            );
          // Nav routes through the live list bindings so config overrides
          // (e.g. remapped j/k) apply inside menus too.
          if (matchesBindingId("list.down", key)) {
            moveMenu(1);
          } else if (matchesBindingId("list.up", key)) {
            moveMenu(-1);
          } else if (isEnterKey(key)) {
            gateModal.onPick(gateModal.selectedIndex);
          } else if (isEscapeKey(key) || isQuitKey(key) || matchesBindingId("global.quit", key)) {
            dismissMenu(gateModal);
            // shift EXCLUDED: key.name for shift+s is "s", so a shifted letter
            // would pick the lowercase item — S firing "skip" and A firing
            // "abort", both danger rows, on the very keys the old bare
            // bindings used.
          } else if (!key.ctrl && !key.meta && !key.option && !key.shift) {
            // Per-item shortcuts (lazygit's menus carry them: its rebase menu
            // is m then c/a/s). Matched LAST, so nav and esc always win.
            const shortcut = gateModal.items.findIndex(
              (item) =>
                item.key !== undefined && (key.sequence === item.key || key.name === item.key),
            );
            if (shortcut !== -1) {
              gateModal.onPick(shortcut);
            }
          }
          return;
        }
        default: {
          // A modal kind with no case here would fall THROUGH to the binding
          // dispatch below: every key typed into its input would also fire an
          // app verb. The switch has no runtime guard, so this makes the
          // omission a compile error instead.
          const unhandled: never = gateModal;
          void unhandled;
          return;
        }
      }
    }

    for (const context of contextChain({
      staging: staging.staging !== null,
      resolve: resolveCtl.resolve !== null,
      plan: planCtl.plan !== null,
      focus,
      mainIsLog,
      mainIsReferences,
      inConflict,
      filterEditing: filterEditing !== null,
      mainSearchEditing: mainSearchCtl.editing,
      cmdlogFocused,
      patchPicker: patchCtl.picker !== null,
      patchEdit: patchCtl.edit !== null,
      mainSelect: mainSelectCtl.select !== null,
      composing: reviewCtl.composing,
    })) {
      // Custom commands in this context are checked FIRST, so a user's config
      // key deliberately shadows a built-in in that same panel (lazygit-like).
      for (const cmd of customCommands) {
        if (cmd.context === context && cmd.keys.some((spec) => matchKeySpec(spec, key))) {
          try {
            customCmds.runCustomCommand(cmd);
          } catch (error) {
            reportError(error);
          }
          return;
        }
      }
      for (const binding of KEY_BINDINGS[context]) {
        if (matchesKey(binding, key)) {
          try {
            bindingHandlers[binding.id]?.(key);
          } catch (error) {
            // A buggy handler must degrade to a notice, not take down the
            // session via the process-level crash handler.
            reportError(error);
          }
          return;
        }
      }
    }
  });

  // ── layout ──────────────────────────────────────────────────────────────────

  // Computed here, RETURNED at the very bottom — never as an early return.
  // Every hook below this point must still run when the terminal is too small:
  // returning here instead made App render six fewer hooks (activeHints,
  // cmdlogVersion and the three slot-tab memos), so SHRINKING past the
  // threshold crashed React with "Rendered fewer hooks than expected". Mounting
  // small was fine — the count was merely lower and consistent — which is why
  // this only ever bit on a resize, and why a split pane surfaced it.
  const terminalTooSmall =
    terminal.width < MIN_TERMINAL_WIDTH || terminal.height < MIN_TERMINAL_HEIGHT;

  // Derived, not an effect: appears whenever the last status parse dropped
  // records (files may be missing from the sidebar) and clears on the next
  // clean refresh.
  const parseWarning =
    status && status.droppedRecords > 0
      ? `⚠ ${status.droppedRecords} unreadable status record${status.droppedRecords === 1 ? "" : "s"} — some files may be missing`
      : (watchWarning ?? undefined);
  // A layout flip no longer kills either mode. Search survives free — its state
  // is a query plus an index into a match list built from CONTENT, and the list
  // is re-ordered for the new layout where it is built (orderMatchesForLayout).
  // Select mode re-anchors by LINE inside its own controller, because a flip
  // invalidates the cursor's row INDEX whether or not the mode is eligible.
  // Hints come from the same table + context chain that dispatches keys, so the
  // footer always describes exactly what the keys do right now. Memoized on
  // exactly the chain's inputs: staging cursor moves and data refreshes
  // re-render App but never change which hints apply.
  const stagingOpen = staging.staging !== null;
  const filterOpen = filterEditing !== null;
  const patchPickerOpen = patchCtl.picker !== null;
  const patchEditOpen = patchCtl.edit !== null;
  const mainSelectOpen = mainSelectCtl.select !== null;
  const mainSelectAnchorActive =
    mainSelectCtl.select !== null && mainSelectCtl.select.anchor !== null;
  const mainSearchEditingOpen = mainSearchCtl.editing;
  const composing = reviewCtl.composing;
  const activeHints = useMemo(() => {
    const chain = contextChain({
      staging: stagingOpen,
      resolve: resolveCtl.resolve !== null,
      plan: planCtl.plan !== null,
      focus,
      mainIsLog,
      mainIsReferences,
      inConflict,
      filterEditing: filterOpen,
      mainSearchEditing: mainSearchEditingOpen,
      cmdlogFocused,
      patchPicker: patchPickerOpen,
      patchEdit: patchEditOpen,
      mainSelect: mainSelectOpen,
      composing,
    });
    const base = footerHints(chain)
      // files.viewFile is a MODE toggle: the static table label would lie
      // half the time, so rewrite it from the live mode.
      .map((hint) => {
        // The pick label names WHAT space takes — the only truthful signal
        // when the picked side is empty (nothing highlights then, and the
        // pick deletes the other side's lines).
        if (hint.id === "resolve.pick" && resolveCtl.resolve) {
          const active = resolveCtl.resolve;
          const empty = resolveSideEmpty(active);
          const glyph = active.side === "ours" ? "⊖" : "⊕";
          return { ...hint, label: empty ? `take ${glyph} (empty)` : `take ${glyph}` };
        }
        // Cycle toggles: the label names the NEXT state.
        if (hint.id === "files.viewFile") {
          const label =
            filesViewMode === "diff"
              ? "view file"
              : filesViewMode === "hints"
                ? "view changes"
                : "view diff";
          return { ...hint, label };
        }
        if (hint.id === "explorer.viewFile") {
          const label =
            explorerViewMode === "hints"
              ? "view changes"
              : explorerViewMode === "inplace"
                ? "view diff"
                : "view file";
          return { ...hint, label };
        }
        // v toggles the anchor; the label must name what THIS press does.
        if (hint.id === "mainSelect.select") {
          return { ...hint, label: mainSelectAnchorActive ? "clear anchor" : "anchor" };
        }
        return hint;
      });
    // Custom commands active in this chain, shown after the built-ins.
    const custom = customCommands
      .filter((cmd) => chain.includes(cmd.context))
      .map((cmd) => ({
        id: cmd.id,
        keys: bindingDisplay({ id: cmd.id, keys: cmd.keys, label: cmd.label }),
        label: cmd.label,
      }));
    // A custom command shadows a built-in on the same key — drop the built-in's
    // now-false hint so the footer shows only what the key actually does.
    const shadowed = new Set(custom.map((hint) => hint.keys));
    return [...base.filter((hint) => !shadowed.has(hint.keys)), ...custom];
    // hintsVersion: KEY_BINDINGS is module state rebuilt outside React — the
    // bump is the only signal that the same chain now yields different hints.
  }, [
    stagingOpen,
    filterOpen,
    cmdlogFocused,
    patchPickerOpen,
    patchEditOpen,
    mainSelectOpen,
    composing,
    mainSelectAnchorActive,
    mainSearchEditingOpen,
    focus,
    mainIsLog,
    mainIsReferences,
    inConflict,
    filesViewMode,
    explorerViewMode,
    hintsVersion,
    customCommands,
  ]);

  // The command-log strip: version subscription re-renders on every append —
  // but only while visible. Hidden, the no-op subscribe means a multi-command
  // mutation (a rebase, a push's plumbing) costs zero shell re-renders; on
  // show, useSyncExternalStore resubscribes and reads the live version.
  const commandLogVisible = settings.commandLog.value;
  const cmdlogVersion = useSyncExternalStore(
    commandLogVisible ? subscribeCmdlog : subscribeNothing,
    getCmdlogVersion,
  );
  // lazygit's sizing instinct: a modest tail normally, more room when focused,
  // and nearly nothing on short terminals (the panels' space matters more).
  // The focused height leaves at least 10 rows for the panels+footer, so a
  // 14-row terminal (MIN_TERMINAL_HEIGHT) degrades instead of vanishing.
  const cmdlogHeight = cmdlogFocused
    ? Math.max(5, Math.min(Math.floor(terminal.height / 2), terminal.height - 10))
    : terminal.height < 32
      ? 5
      : 10;
  // Rows the main slot occupies (everything but the footer row and the command
  // log). MainPane clamps its variable-height info strip against this so a
  // short terminal can't leave the scrollbox with no rows at all.
  const mainPaneHeight = Math.max(3, terminal.height - 1 - (commandLogVisible ? cmdlogHeight : 0));

  // Live inputs for the watcher's ignored-channel gate (see onIgnoredPaths).
  ignoredGateRef.current = {
    on: settings.explorerIgnored.value && activeWindow === "explorer" && !explorerRev,
    childDirs: new Set(explorerCtl.ignoredChildren.keys()),
    viewed: contentSource === "explorer" ? selectedExplorerFile?.path : undefined,
  };
  // Computed here rather than in the panels: they are memo()ized, and the tab
  // titles come from the registry the same way the jump badge does.
  const branchSlotTabs = useMemo(() => {
    const active = activeTabOf("branches");
    return PANEL_TABS.branches?.map((tab) => ({
      title: PANEL_DEFS[tab].title,
      active: tab === active,
    }));
  }, [activeTabOf]);
  const filesSlotTabs = useMemo(() => {
    const active = activeTabOf("files");
    return PANEL_TABS.files?.map((tab) => ({
      title: PANEL_DEFS[tab].title,
      active: tab === active,
    }));
  }, [activeTabOf]);
  const explorerSlotTabs = useMemo(() => {
    const active = activeTabOf("explorer");
    return PANEL_TABS.explorer?.map((tab) => ({
      title: PANEL_DEFS[tab].title,
      active: tab === active,
    }));
  }, [activeTabOf]);
  const commitsSlotTabs = useMemo(() => {
    const active = activeTabOf("commits");
    return PANEL_TABS.commits?.map((tab) => ({
      title: PANEL_DEFS[tab].title,
      active: tab === active,
    }));
  }, [activeTabOf]);
  // Swapping sidebar groups renders a DIFFERENT subtree — a crash in one
  // must retry when the user switches to the other, not wait for a refresh.
  const sidebarResetKey = useMemo(
    () => ({ items: visibleItems, group: activeWindow }),
    [visibleItems, activeWindow],
  );

  if (terminalTooSmall) {
    return (
      <box
        style={{
          width: "100%",
          height: "100%",
          backgroundColor: theme.background,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <text fg={theme.muted}>
          {`terminal too small (need ${MIN_TERMINAL_WIDTH}x${MIN_TERMINAL_HEIGHT})`}
        </text>
      </box>
    );
  }

  return (
    <box
      style={{
        width: "100%",
        height: "100%",
        flexDirection: "column",
        backgroundColor: theme.background,
      }}
      // The divider drag hangs off the ROOT box — see startSidebarResize. A
      // press also ends a gesture whose mouse-up never arrived (focus lost
      // mid-drag); the divider's own press stops propagating before it lands
      // here, so a fresh gesture survives.
      onMouseDown={() => {
        if (sidebarResizeFrom.current !== null) {
          sidebarResizeFrom.current = null;
          endPaneResize();
        }
      }}
      onMouseDrag={dragSidebarResize}
      onMouseUp={endSidebarResize}
    >
      {/* The sidebar's side is the ROW DIRECTION, not the child order: every
          width above is computed from the terminal, never from an x offset, and
          the panes read their own position off the laid-out box (mouse, drag
          select). Reversing here mirrors the whole row and nothing else. */}
      <box
        style={{
          flexGrow: 1,
          flexBasis: 0,
          width: "100%",
          flexDirection: sidebarSide === "right" ? "row-reverse" : "row",
        }}
      >
        {sidebarVisible ? (
          <Sidebar
            group={activeWindow}
            onSelectWindow={selectWindow}
            explorerTab={activeTabOf("explorer")}
            explorerSlotTabs={explorerSlotTabs}
            tabCallbacks={tabCallbacks}
            width={sidebarWidth}
            // A grown sidebar shows the focused panel's SLOT alone (lazygit's
            // half/full). The explorer and search groups already render alone,
            // so this only reaches the stacked git panels. Never "main" — that
            // case hides the sidebar, so the prop cannot represent it.
            solo={screenMode !== "normal" && !mainFocused ? focus : null}
            // windowFocus, not focus: reading a diff must not collapse the
            // panel the diff came from, or every enter/esc would reshuffle
            // five panel heights. A solo mode renders one panel that fills the
            // column, so the multiplier is inert there rather than fighting it.
            expandSlot={settings.expandFocusedPanel.value ? slotOf(windowFocus) : null}
            expandWeight={settings.expandedPanelWeight.value}
            theme={theme}
            resetKey={sidebarResetKey}
            focus={focus}
            items={visibleItems}
            selection={selection}
            filters={panelFilters}
            filterEditing={filterEditing}
            onFilterInput={filterInputHandlers}
            rangeOf={rangeOf}
            panelCallbacks={panelCallbacks}
            onExplorerSelect={explorerRowClick}
            onFilesSelect={filesRowClick}
            onRemotesSelect={remotesRowClick}
            searchEmptyText={
              // Overrides the filter-active "no matches": an EMPTY query
              // needs guidance, a degraded engine needs naming.
              panelFilters.search.trim() === ""
                ? "press / and type to grep"
                : activeSearchClient(repo.root) === null
                  ? "grep needs fff — engine unavailable"
                  : undefined
            }
            explorerStats={explorerCtl.stats}
            reviewCounts={reviewCtl.countsByPath}
            explorerTitle={explorerRev ? `Explorer @ ${explorerRev.label}` : undefined}
            filesNote={filesStatusFilter === "all" ? undefined : `status: ${filesStatusFilter}`}
            explorerLoading={explorerRev !== null && explorerCtl.activeRevListing === null}
            status={status}
            activity={activity}
            rebaseStop={rebaseStop}
            counts={counts}
            worktrees={worktrees}
            prMap={prMap}
            filesTab={activeTabOf("files")}
            branchesTab={activeTabOf("branches")}
            commitsTab={activeTabOf("commits")}
            filesSlotTabs={filesSlotTabs}
            branchSlotTabs={branchSlotTabs}
            commitsSlotTabs={commitsSlotTabs}
            commitsTitle={commitsPanelTitle({
              copiedCount: cherryBuffer.count,
              rangeBadgeVisible: focus === "commits" && rangeOf("commits") !== null,
              patchShort:
                patchCtl.builder && patchCtl.isActive() ? patchCtl.builder.shortHash : undefined,
              diffLabel: diffCtl.diffing ? diffCtl.diffing.label : undefined,
              pathFilterLabel: pathFilterCtl.pathFilter?.pathspec,
              markedBaseShort: rebaseMark.shortHash ?? undefined,
            })}
            commitsCopied={cherryBuffer.copiedHashes}
            commitsMarkedBase={rebaseMark.hash ?? undefined}
            // A pathspec simplifies history: listed commits' parents are usually
            // absent, so the graph would draw lanes to nowhere. Off while filtered.
            graphEnabled={settings.commitGraph.value && pathFilterCtl.pathFilter === null}
          />
        ) : null}

        {sidebarVisible && mainVisible ? (
          /* The gap between the panes is also the resize handle: pressing it
             hands the sidebar width to the pointer until the button is
             released. Nothing is painted for it — the sidebar moving under
             the drag is the feedback. */
          <box
            style={{ width: 1, height: "100%", backgroundColor: theme.background }}
            onMouseDown={startSidebarResize}
          />
        ) : null}

        {mainVisible ? (
          /* One boundary for the whole main slot: staging state and content
           identity both change on every user action, so any keypress that
           reloads data (r, esc) naturally retries a crashed pane. */
          <PaneErrorBoundary
            label="Main pane"
            theme={theme}
            width={mainWidth}
            resetKey={
              staging.staging ??
              resolveCtl.resolve ??
              planCtl.plan ??
              patchCtl.edit ??
              patchCtl.picker ??
              mainContent
            }
            // Modes isolate the key chain (global.refresh is inert): esc is
            // the working escape hatch and must lead the crash hints.
            extraHint={
              staging.staging || resolveCtl.resolve
                ? ["esc", "closes the editor"]
                : planCtl.plan
                  ? ["esc", "cancels the plan"]
                  : patchCtl.edit || patchCtl.picker
                    ? ["esc", "leaves the patch builder"]
                    : undefined
            }
          >
            {patchCtl.edit && patchCtl.builder ? (
              <StagingPane
                cursor={patchCtl.edit.cursor}
                anchor={patchCtl.edit.anchor}
                path={patchCtl.edit.path}
                file={patchCtl.edit.file}
                rowCount={patchCtl.edit.rows.length}
                wrap={wrapLines}
                scrollRef={patchScrollRef}
                side="staged"
                theme={theme}
                diffTheme={diffTheme}
                width={mainWidth}
                title={`Custom patch @ ${patchCtl.builder.shortHash}: ${patchCtl.edit.path}`}
                badge={{ label: "PATCH", color: theme.modified }}
                includedRows={patchCtl.includedEditRows()}
              />
            ) : patchCtl.picker && patchCtl.builder ? (
              <PatchBuildPane
                rows={patchCtl.pickerRows()}
                cursor={patchCtl.picker.cursor}
                title={`Custom patch @ ${patchCtl.builder.shortHash} — ${patchCtl.builder.subject}`}
                scrollRef={patchScrollRef}
                theme={theme}
                width={mainWidth}
              />
            ) : planCtl.plan ? (
              <RebasePlanPane
                entries={planCtl.plan.entries}
                cursor={planCtl.plan.cursor}
                baseArgs={planCtl.plan.baseArgs}
                scrollRef={planScrollRef}
                theme={theme}
                width={mainWidth}
              />
            ) : resolveCtl.resolve ? (
              <ResolvePane
                path={resolveCtl.resolve.path}
                file={resolveCtl.resolve.file}
                bodyRows={resolveCtl.resolve.bodyRows}
                blockRows={resolveCtl.resolve.blockRows}
                active={resolveCtl.resolve.active}
                side={resolveCtl.resolve.side}
                sideEmpty={resolveSideEmpty(resolveCtl.resolve)}
                oursLabel={resolveCtl.resolve.oursLabel}
                theirsLabel={resolveCtl.resolve.theirsLabel}
                scrollRef={resolveScrollRef}
                wrap={wrapLines}
                theme={theme}
                diffTheme={diffTheme}
                width={mainWidth}
              />
            ) : staging.staging ? (
              <StagingPane
                cursor={staging.staging.cursor}
                anchor={staging.staging.anchor}
                path={staging.staging.path}
                file={staging.staging.file}
                rowCount={staging.staging.rows.length}
                wrap={wrapLines}
                scrollRef={stagingScrollRef}
                side={staging.staging.side}
                theme={theme}
                diffTheme={diffTheme}
                width={mainWidth}
              />
            ) : mainContent.kind === "references" ? (
              <ReferencesPane
                hits={mainContent.hits}
                cursor={refCursor}
                focused={focus === "main"}
                scrollRef={mainScrollRef}
                theme={theme}
                title={mainContent.title}
                width={mainWidth}
                onFocus={focusMain}
              />
            ) : mainContent.kind === "log" ? (
              <LogPane
                commits={mainContent.commits}
                cursor={logCursor}
                focused={focus === "main"}
                scrollRef={mainScrollRef}
                theme={theme}
                title={mainContent.title}
                width={mainWidth}
                copiedHashes={cherryBuffer.copiedHashes}
                onFocus={focusMain}
              />
            ) : (
              <MainPane
                content={mainContent}
                diffLayout={diffLayout}
                diffTheme={diffTheme}
                wrap={wrapLines}
                focused={focus === "main"}
                scrollRef={mainScrollRef}
                select={mainSelectCtl.select}
                reviewComments={reviewCtl.comments}
                reviewDraft={reviewCtl.draftNote}
                noteDraft={reviewCtl.noteDraft}
                codeNav={codeNav.cursor}
                onPlaceCursorFromClick={codeNav.placeCursorAtRendered}
                codeNavDiagnostics={codeNav.diagnostics}
                info={codeNav.info}
                mainSearch={mainSearchCtl.view}
                theme={theme}
                width={mainWidth}
                paneHeight={mainPaneHeight}
                onFocus={focusMain}
                // Named only while the hatch can still expand THIS view — once
                // it's already at the full budget, pressing again does nothing,
                // so the banner drops the hint. Derived from the live binding so
                // a config override keeps it truthful.
                fullDiffHint={
                  // Only while the pane is FOCUSED: the binding lives in the
                  // `main` context, so from a panel the key is inert — a hint
                  // that names a dead key is worse than none (review-caught).
                  fullBudget || focus !== "main"
                    ? undefined
                    : bindingDisplayById("main.fullDiff") || undefined
                }
              />
            )}
          </PaneErrorBoundary>
        ) : null}
      </box>

      {commandLogVisible ? (
        // Its own boundary like every top-level pane: a strip crash degrades
        // inline, and the next append (resetKey = version) retries it.
        <PaneErrorBoundary
          label="Command log"
          theme={theme}
          width={terminal.width}
          resetKey={cmdlogVersion}
          compact={true}
        >
          <CommandLogPane
            entries={getCmdlogEntries()}
            version={cmdlogVersion}
            focused={cmdlogFocused}
            height={cmdlogHeight}
            scrollRef={cmdlogScrollRef}
            theme={theme}
            width={terminal.width}
            onMouseDown={cmdlogMouseFocus}
          />
        </PaneErrorBoundary>
      ) : null}

      <Footer
        hints={activeHints}
        notice={notice ?? (loadError ? `git error: ${loadError}` : parseWarning)}
        theme={theme}
        width={terminal.width}
      />

      <ModalHost
        modal={activeModal}
        reviewComments={reviewCtl.comments}
        reviewCursor={reviewCtl.cursor}
        modalSeq={modalSeqRef.current}
        terminalWidth={terminal.width}
        terminalHeight={terminal.height}
        theme={theme}
        stagedCount={stagedCount}
        signingConfigured={signerUnlock.signingConfigured}
        customCommands={customCommands}
        settings={settings}
        aboutRows={aboutRows}
        changelogScrollRef={changelogScrollRef}
        helpScrollRef={helpScrollRef}
        onClose={closeModal}
        onSettingsSelectTab={settingsModal.selectTab}
        onSettingsRowClick={settingsModal.rowClick}
        onSettingsScroll={settingsModal.scroll}
        onEditConfig={() => void settingsModal.editConfigInEditor()}
        onCommitSubmit={(mode, sha, message, skipHooks) =>
          void commitCtl.submitCommit(mode, sha, message, skipHooks)
        }
      />
    </box>
  );
}

/** True when the resolve mode's picked side has no lines (a pick deletes
 *  the other side) — drives the header/footer warnings. */
function resolveSideEmpty(state: {
  blocks: Array<{ ours: string[]; theirs: string[] }>;
  active: number;
  side: "ours" | "theirs";
}): boolean {
  const block = state.blocks[state.active];
  return block ? block[state.side].length === 0 : false;
}

/** Detect git's exit-0 "Applying autostash resulted in conflicts" outcome. */
function isAutostashConflictResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "stderr" in result &&
    typeof (result as { stderr: unknown }).stderr === "string" &&
    /autostash resulted in conflicts/i.test((result as { stderr: string }).stderr)
  );
}
