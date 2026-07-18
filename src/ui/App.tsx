import type { KeyEvent, ScrollBoxRenderable, ThemeMode } from "@opentui/core";
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { loadBranches } from "../core/branches";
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
import { loadRemotes } from "../core/remotes";
import { loadCommits } from "../core/commits";
import { GitError, runGit } from "../core/gitRunner";
import {
  abortOperation,
  canContinueOperation,
  continueOperation,
  drainMutations,
  fetchBackground,
  runCustomShellCommand,
} from "../core/mutations";
import {
  parseMenuOptions,
  resolveCommandTemplate,
  type CommandContext,
} from "../core/customCommands";
import { compileCustomCommands, type CompiledCommand } from "./customCommands";
import { runShellCommandInTerminal } from "./lib/shellCommand";
import { readRebaseStop, readRepoActivity, type RebaseStop } from "../core/repo";
import { loadStashes } from "../core/stash";
import { loadWorktrees, worktreeForBranch } from "../core/worktrees";
import { diffIgnoresWhitespace, loadRevStats, setIgnoreWhitespace } from "../core/diffs";
import { findFixupBase } from "../core/fixup";
import { loadStatus, sortStatusEntries, statusCounts } from "../core/status";
import type {
  Branch,
  Commit,
  FileStats,
  Remote,
  RepoActivity,
  RepoInfo,
  StashEntry,
  StatusEntry,
  StatusModel,
  Tag,
  Worktree,
} from "../core/types";
import {
  DEFAULT_AUTO_FETCH_INTERVAL,
  DEFAULT_DIFF_CONTEXT,
  DEFAULT_SCROLL_SPEED,
  DEFAULT_SIDEBAR_WIDTH,
  DIFF_CONTEXT_MAX,
  flushConfigWrites,
  loadConfig,
  saveKeyOverrides,
  type DiffLayoutMode,
} from "../core/config";
import { configFileIsParseable, openConfigInEditor } from "./lib/configEditor";
import { watchRepo } from "../core/watcher";
import { activeSearchClient, destroySearchClients, getSearchClient } from "../search/fffClient";
import { clampIndex } from "../lib/list";
import { copyToClipboard } from "./lib/clipboard";
import type { PatchRow } from "./lib/patchLayout";
import {
  listIgnoredDirChildren,
  listIgnoredEntries,
  listRepoFiles,
  listTreeFiles,
  revExists,
} from "../core/blob";
import { buildFileTreeRows, flatFileRows } from "./lib/fileTree";
import { buildRemoteRows, defaultRemoteExpansion, remoteBranchFullName } from "./lib/remoteRows";
import {
  filterPanelItems,
  INITIAL_SELECTION,
  LIST_PANEL_ORDER,
  NO_FILTERS,
  NO_RANGE_ANCHORS,
  PANEL_DEFS,
  panelHotkey,
  restoreRangeAnchors,
  restoreSelection,
  type PanelFilters,
  type PanelItems,
  type ListPanelId,
  type PanelSelection,
  type RangeAnchors,
} from "./panels";
import { PaneErrorBoundary } from "./components/ErrorBoundary";
import { usePatchBuilder } from "./controllers/usePatchBuilder";
import { CommandLogPane } from "./components/CommandLogPane";
import { PatchBuildPane } from "./components/PatchBuildPane";
import { Footer } from "./components/Footer";
import { HelpModal } from "./components/HelpModal";
import { LogPane } from "./components/LogPane";
import { MainPane } from "./components/MainPane";
import {
  CommitModal,
  ConfirmModal,
  InputModal,
  GrepModal,
  MenuModal,
  TagModal,
} from "./components/Modals";
import { RebasePlanPane } from "./components/RebasePlanPane";
import { ResolvePane } from "./components/ResolvePane";
import { StagingPane } from "./components/StagingPane";
import { SettingsModal } from "./components/SettingsModal";
import {
  BranchesPanel,
  CommitsPanel,
  ExplorerPanel,
  FilesPanel,
  WorktreesPanel,
  RemotesPanel,
  StashPanel,
  StatusPanel,
  TagsPanel,
} from "./components/SidePanels";
import type { ActiveModal, ControllerContext } from "./controllers/context";
import { buildMainContent, type MainContent } from "./controllers/mainContent";
import { useBranchActions, useStashActions } from "./controllers/useBranchActions";
import { useRemoteActions } from "./controllers/useRemoteActions";
import { useUndoActions } from "./controllers/useUndoActions";
import { useTagActions } from "./controllers/useTagActions";
import { useWorktreeActions } from "./controllers/useWorktreeActions";
import { COMMIT_KIND_META, useCommitController } from "./controllers/useCommitController";
import { useFileActions } from "./controllers/useFileActions";
import { useHistoryActions } from "./controllers/useHistoryActions";
import {
  filterKeysRows,
  filterThemeIds,
  SETTINGS_TABS,
  useSettings,
  type SettingsTab,
} from "./controllers/useSettings";
import { useRebasePlanController } from "./controllers/useRebasePlanController";
import { useResolveController } from "./controllers/useResolveController";
import { useStagingController } from "./controllers/useStagingController";
import {
  KEY_BINDINGS,
  bindingDisplay,
  contextChain,
  footerHints,
  isConfirmNoKey,
  isConfirmYesKey,
  isEnterKey,
  isEscapeKey,
  isHelpKey,
  isQuitKey,
  bindingsMatchingKey,
  defaultSpecsForBinding,
  keyEventToNotation,
  setKeyOverrides,
  matchesBindingId,
  matchesKey,
  matchKeySpec,
  panelJumpTarget,
  ALL_PANELS,
  PANEL_ORDER,
  PANEL_TABS,
  slotOf,
  type FocusArea,
  type KeySpec,
  type PanelId,
} from "./keys";
import {
  AUTO_THEME_ID,
  isThemeSelection,
  resolveDiffTheme,
  withTransparentSurfaces,
  type AutoThemePair,
  type StageTheme,
} from "./theme";

// Settings modal-local cycle keys, fixed by design (like confirm y/n).
const SETTINGS_PREV: KeySpec[] = [{ char: "h" }, { special: "left" }];
const SETTINGS_NEXT: KeySpec[] = [
  { char: "l" },
  { special: "right" },
  { special: "space" },
  { special: "enter" },
];

const MIN_TERMINAL_WIDTH = 70;
const MIN_TERMINAL_HEIGHT = 14;
/** Above this many columns of diff area, render side-by-side like hunk's auto mode. */
const SPLIT_LAYOUT_MIN_WIDTH = 100;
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
  initialDiffContext = DEFAULT_DIFF_CONTEXT,
  initialScrollSpeed = DEFAULT_SCROLL_SPEED,
  initialConfirmOnQuit = false,
  initialTransparentBackground = false,
  initialFileTree = false,
  initialCommandLog = false,
  initialCommitGraph = true,
  initialAutoFetch = true,
  initialAutoFetchInterval = DEFAULT_AUTO_FETCH_INTERVAL,
  initialWorktreeDefaultPath,
  initialExplorerIgnored = true,
  onSwitchRepo,
  keyOverrides: initialKeyOverrides = {},
  initialCustomCommands = [],
  initialNotice = null,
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
  /** Context lines around view-diff hunks. */
  initialDiffContext?: number;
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
  /** Seconds between background fetches (config-file only; the config-editor
   *  reload applies changes live — it seeds useSettings state). */
  initialAutoFetchInterval?: number;
  /** Default parent dir offered for new worktrees (config-file only). */
  initialWorktreeDefaultPath?: string;
  /** Gitignored entries (greyed) in the explorer; settings row toggles live. */
  initialExplorerIgnored?: boolean;
  /** Session's switch: re-points the whole App at another worktree (remount).
   *  Returns an error message instead of switching when the target is bad. */
  onSwitchRepo?: (path: string, label: string) => Promise<string | null>;
  /** Validated key overrides from config.json (the recorder edits them live). */
  keyOverrides?: Record<string, string>;
  /** Compiled custom commands from config.json (recompiled on reload). */
  initialCustomCommands?: CompiledCommand[];
  /** A notice to show at startup (e.g. custom-command config errors). */
  initialNotice?: string | null;
  onQuit: () => void;
}) {
  const terminal = useTerminalDimensions();
  const renderer = useRenderer();
  const mainScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const stagingScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const resolveScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const planScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const helpScrollRef = useRef<ScrollBoxRenderable | null>(null);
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
  const [stashes, setStashes] = useState<StashEntry[]>([]);
  // State+ref lockstep: handlers (checkout/delete/ff guards) read the ref so a
  // batched keypress can't act on a stale snapshot; the state drives the
  // branches-panel worktree markers.
  const [worktrees, setWorktrees] = useState<Worktree[]>([]);
  const worktreesRef = useRef<Worktree[]>([]);
  const [repoPaths, setRepoPaths] = useState<string[]>([]);
  // The explorer's ignored layer: top entries from git (--directory collapses
  // fully-ignored dirs), plus lazily-read children of EXPANDED ignored dirs.
  const [ignoredListing, setIgnoredListing] = useState<{ dirs: string[]; files: string[] }>({
    dirs: [],
    files: [],
  });
  const [ignoredChildren, setIgnoredChildren] = useState<
    ReadonlyMap<string, { dirs: string[]; files: string[] }>
  >(new Map());
  const [activity, setActivity] = useState<RepoActivity>("normal");
  const [rebaseStop, setRebaseStop] = useState<RebaseStop | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const bumpRefresh = useCallback(() => setRefreshToken((token) => token + 1), []);

  const [focus, setFocus] = useState<FocusArea>("files");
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
  // Cursor inside the branch-log main view (cherry-pick target). See
  // LogCursor: reads resolve against the current content, so there is no
  // reset effect to keep in sync. The ref mirrors the state (settings-cycle
  // idiom) so handlers batched into one tick read what the previous handler
  // set, not this render's value.
  const [logCursorState, setLogCursorState] = useState(NO_LOG_CURSOR);
  const logCursorRef = useRef(logCursorState);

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
    return () => {
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current);
      }
    };
  }, [initialNotice]);

  const showNotice = (text: string) => {
    setNotice(text);
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = setTimeout(() => setNotice(null), NOTICE_TIMEOUT_MS);
  };

  const reportError = (error: unknown) => {
    const message =
      error instanceof GitError
        ? error.message.split("\n")[0]!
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
  const editingConfigRef = useRef(false);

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
      diffContext: initialDiffContext,
      scrollSpeed: initialScrollSpeed,
      confirmOnQuit: initialConfirmOnQuit,
      transparentBackground: initialTransparentBackground,
      fileTree: initialFileTree,
      commandLog: initialCommandLog,
      commitGraph: initialCommitGraph,
      autoFetch: initialAutoFetch,
      autoFetchInterval: initialAutoFetchInterval,
      worktreeDefaultPath: initialWorktreeDefaultPath,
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
  const wrapLines = settings.wrap.value;
  const diffContext = settings.diffContext.value;
  const scrollSpeed = settings.scrollSpeed.value;
  const confirmOnQuit = settings.confirmOnQuit.value;

  const files = useMemo(() => sortStatusEntries(status?.entries ?? []), [status]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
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
        ] = await Promise.all([
          loadStatus(repo.root),
          loadBranches(repo.root),
          loadRemotes(repo.root),
          loadTags(repo.root),
          loadCommits(repo.root),
          loadStashes(repo.root),
          listRepoFiles(repo.root),
          loadWorktrees(repo.root),
          listIgnoredEntries(repo.root),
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
        const nextActivity = readRepoActivity(repo.gitDir);
        setActivity(nextActivity);
        setRebaseStop(nextActivity === "rebasing" ? readRebaseStop(repo.gitDir) : null);
        setLoadError(null);
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message.split("\n")[0]! : String(error));
        }
      }
    })();
    return () => {
      cancelled = true;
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
      setWatchWarning,
      onIgnoredPaths,
    );
  }, [repo.root, repo.gitDir, repo.commonDir, bumpRefresh, onIgnoredPaths]);
  // The search engine's freshness rides the SAME debounced signal as the data
  // loaders (fff's own watcher stays off — the one-watcher rule): reindex is
  // a no-op until a search feature has lazily created the client. The ignored
  // channel needs no hook — fff's walker excludes gitignored paths, matching
  // the search features' scope. Cleanup tears the client down on repo switch (the
  // Session remount) so a stale index never answers for the next repo.
  useEffect(() => {
    activeSearchClient(repo.root)?.reindex();
  }, [repo.root, refreshToken]);
  useEffect(() => {
    return () => destroySearchClients(repo.root);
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

  // Background auto-fetch: an immediate fetch on arm (lazygit's startup
  // fetch), then one per interval. QUIET by design — offline is normal, so
  // failures produce no notice and nothing logs to the command log (the
  // fetch runs outside the queue's logged context; see fetchBackground for
  // why it must not be enqueued). The in-flight guard keeps a slow network
  // from stacking ticks; a completed tick refreshes (exit 1 = a remote
  // failed but the others' refs may have updated) so ahead/behind stays
  // live even when the fs watcher is degraded. Both settings come through
  // useSettings state, so the row toggle AND a config-editor reload re-arm
  // via the deps. A remote-less repo's tick is one instant no-op spawn.
  const autoFetchEnabled = settings.autoFetch.value;
  const autoFetchSeconds = settings.autoFetchInterval.value;
  const autoFetchBusyRef = useRef(false);
  useEffect(() => {
    if (!autoFetchEnabled) {
      return;
    }
    let disposed = false;
    const tick = async () => {
      if (disposed || autoFetchBusyRef.current) {
        return;
      }
      autoFetchBusyRef.current = true;
      try {
        await fetchBackground(repo.root);
        if (!disposed) {
          bumpRefresh();
        }
      } catch {
        // Quiet: spawn failure or an unexpected exit — the next tick retries,
        // and the user-facing `f` fetch reports errors loudly.
      } finally {
        autoFetchBusyRef.current = false;
      }
    };
    void tick();
    // Finite-guard, not just a floor: Math.max(1, NaN) is NaN, and
    // setInterval(fn, NaN) busy-spins at 0ms.
    const seconds = Number.isFinite(autoFetchSeconds) ? Math.max(1, autoFetchSeconds) : 60;
    const timer = setInterval(() => void tick(), seconds * 1000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [autoFetchEnabled, autoFetchSeconds, repo.root, bumpRefresh]);

  // `/` filters: one live query per panel, narrowing as the user types. All
  // selection machinery below operates on the NARROWED lists, so every action
  // (stage, checkout, drop…) targets exactly what the user sees. A watcher
  // refresh recomputes visibleItems with the same query, so filters survive it.
  const [panelFilters, setPanelFilters] = useState<PanelFilters>(NO_FILTERS);
  const [filterEditing, setFilterEditing] = useState<ListPanelId | null>(null);
  // ── fff warm-up, shared by the explorer's fff-served filter and grep:
  // a completed scan re-derives whatever is searching (declared this early
  // because the explorerRows memo below depends on it).
  const [searchScanVersion, setSearchScanVersion] = useState(0);
  const scannedRootsRef = useRef(new Set<string>());

  // Files-panel tree view: which dirs are folded (session state, like
  // lazygit); rows are DERIVED fresh from entries + this set every render, so
  // a status refresh can never desync the tree. An active `/` filter flattens
  // the rows — dir rows never meet a query.
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  // The `v` cycle: compact diff → gutter-hints file view → changes-in-place
  // file view. A sticky MODE (session-only), so j/k browses files once
  // cycled; dir rows keep their aggregate diff throughout.
  const [filesViewMode, setFilesViewMode] = useState<"diff" | "hints" | "inplace">("diff");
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
    const needle = panelFilters.files.trim();
    if (needle !== "") {
      // The uniformity rule (fff UX redesign stage B): fff is the MATCHER,
      // our porcelain set is the CORPUS — hits intersect the panel's own
      // entries, never fff's libgit2 status (git facts keep one source on
      // screen). The substring floor keeps rows the engine cannot see:
      // DELETED files live in this panel but not on disk, and fff's walker
      // skips gitignored dirs entirely (stage A's probe) — same floor rule,
      // same reasons. Renames need nothing special: status runs
      // --no-renames, so a rename is an A entry (on disk, fff sees it) plus
      // a D entry (floor rescues it).
      const client = activeSearchClient(repo.root);
      if (client) {
        const byPath = new Map(files.map((entry) => [entry.path, entry]));
        const matched: typeof files = [];
        const seen = new Set<string>();
        const outcome = client.searchFiles(needle, 100);
        for (const hit of outcome.ok ? outcome.hits : []) {
          const entry = byPath.get(hit.path);
          if (entry !== undefined) {
            matched.push(entry);
            seen.add(entry.path);
          }
        }
        const lowered = needle.toLowerCase();
        for (const entry of files) {
          if (!seen.has(entry.path) && entry.path.toLowerCase().includes(lowered)) {
            matched.push(entry);
          }
        }
        return flatFileRows(matched);
        // searchScanVersion (deps): fuller index once the warm-up lands.
      }
      return flatFileRows(files); // degrade: generic substring downstream
    }
    return settings.fileTree.value
      ? buildFileTreeRows(files, {
          collapsedDirs,
          statsOf: (entry) => status?.statsByPath.get(entry.path),
        })
      : flatFileRows(files);
  }, [
    files,
    settings.fileTree.value,
    panelFilters.files,
    collapsedDirs,
    status,
    repo.root,
    searchScanVersion,
  ]);

  // Explorer: the WHOLE repo as default-collapsed tree rows — expandedDirs
  // (not collapsedDirs) because a repo must open at its top level, both for
  // orientation and because expanding everything would mount every row.
  // Changed files keep their real status entries; clean files get synthetic
  // "." entries so both share the FileRow shape and renderer.
  const [explorerExpanded, setExplorerExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggleExplorerDir = useCallback(
    (dir: { path: string; collapsed: boolean; chain: string[] }) => {
      setExplorerExpanded((current) => {
        const next = new Set(current);
        // SYMMETRIC over the whole chain, both ways: a compression boundary
        // can split at a SHALLOWER level on any refresh (a sibling file
        // appears), and if only the deepest path were recorded the newly
        // independent parent would fold the subtree the user just opened.
        if (dir.collapsed) {
          for (const prefix of dir.chain) {
            next.add(prefix);
          }
        } else {
          for (const prefix of dir.chain) {
            next.delete(prefix);
          }
        }
        return next;
      });
    },
    [],
  );
  // Lazily read one LEVEL of contents for every EXPANDED ignored dir that
  // lacks them (expansion is the trigger; nested dirs repeat the cycle one
  // level down). Re-runs per refresh so expanded contents stay current; the
  // map is replaced wholesale, so collapsed-again dirs drop their cache and
  // re-read on the next expand.
  useEffect(() => {
    // Hidden layer = no reads for rows that cannot render (review-caught).
    if (!settings.explorerIgnored.value) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const next = new Map<string, { dirs: string[]; files: string[] }>();
      // Level-parallel parent-first walk seeded from the TOP listing: nested
      // expanded dirs are only discoverable once their parent's children are
      // read, so the walk finds them itself — no dependence on the previous
      // map, and each level's readdirs run concurrently (review-caught: the
      // sequential loop serialized N syscalls per refresh).
      let level = ignoredListing.dirs.filter((dir) => explorerExpanded.has(dir));
      while (level.length > 0 && !cancelled) {
        const results = await Promise.all(
          level.map(async (dir) => [dir, await listIgnoredDirChildren(repo.root, dir)] as const),
        );
        const deeper: string[] = [];
        for (const [dir, children] of results) {
          next.set(dir, children);
          for (const sub of children.dirs) {
            if (explorerExpanded.has(sub) && !next.has(sub)) {
              deeper.push(sub);
            }
          }
        }
        level = deeper;
      }
      if (!cancelled) {
        setIgnoredChildren(next);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [explorerExpanded, ignoredListing, repo.root, refreshToken, settings.explorerIgnored.value]);

  // Explorer default is the gutter-hints file view (read-only VS Code);
  // v cycles hints → in-place → compact diff.
  const [explorerViewMode, setExplorerViewMode] = useState<"hints" | "inplace" | "diff">("hints");
  // The revision lens: the explorer pinned to a commit or branch tree.
  // base undefined = a commit lens (decorate what the commit touched);
  // base "HEAD" = a branch lens (decorate divergence from the checkout).
  const [explorerRev, setExplorerRev] = useState<{
    rev: string;
    label: string;
    base?: string;
  } | null>(null);
  const [revListing, setRevListing] = useState<{
    /** The rev these results belong to: consumers treat a mismatch as
     *  still-loading, so switching lenses can never show the OLD tree under
     *  the NEW title. */
    rev: string;
    paths: string[];
    stats: Map<string, FileStats>;
  } | null>(null);
  useEffect(() => {
    if (!explorerRev) {
      setRevListing(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const [paths, stats] = await Promise.all([
        listTreeFiles(repo.root, explorerRev.rev),
        loadRevStats(repo.root, explorerRev.rev, explorerRev.base),
      ]);
      if (cancelled) {
        return;
      }
      // A branch lens keys on a MUTABLE name: if the branch was deleted or
      // renamed, drop the lens with a notice instead of impersonating an
      // empty repo under a stale title. (Commit lenses key on shas, which
      // stay resolvable via the reflog for the session.)
      if (paths.length === 0 && !(await revExists(repo.root, explorerRev.rev))) {
        if (!cancelled) {
          setExplorerRev(null);
          showNotice(`${explorerRev.label} no longer exists — explorer back to worktree`);
        }
        return;
      }
      if (!cancelled) {
        setRevListing({ rev: explorerRev.rev, paths, stats });
      }
    })();
    return () => {
      cancelled = true;
    };
    // refreshToken: a branch lens can move (commits land on it); commit
    // lenses are immutable but the reload is cheap and keeps one code path.
  }, [explorerRev, repo.root, refreshToken]);
  // What the panel may USE this render: results for the pinned rev only.
  const activeRevListing = explorerRev && revListing?.rev === explorerRev.rev ? revListing : null;
  const openRevLens = (lens: { rev: string; label: string; base?: string }) => {
    setExplorerRev(lens);
    setExplorerViewMode("hints"); // predictable landing, whatever v did before
    focusPanel("explorer");
  };
  // The stats the explorer decorates with: worktree numstat normally, the
  // lens's own stats (commit touches / branch divergence) when pinned.
  const explorerStats = explorerRev ? (activeRevListing?.stats ?? undefined) : status?.statsByPath;
  const explorerRows = useMemo(() => {
    let entries: StatusEntry[];
    if (explorerRev) {
      // At a rev everything is a plain tree entry; decorations come from
      // the lens stats, not status codes.
      entries = (activeRevListing?.paths ?? []).map((path) => ({
        path,
        index: ".",
        worktree: ".",
        isUntracked: false,
        isUnmerged: false,
      }));
    } else {
      const changed = new Map(files.map((entry) => [entry.path, entry]));
      const listed = new Set(repoPaths);
      entries = repoPaths.map(
        (path) =>
          changed.get(path) ?? {
            path,
            index: ".",
            worktree: ".",
            isUntracked: false,
            isUnmerged: false,
          },
      );
      // Both listings load in one refresh, but a change can land between the
      // two spawns — a changed entry missing from ls-files must still show.
      for (const entry of files) {
        if (!listed.has(entry.path)) {
          entries.push(entry);
        }
      }
    }
    // The ignored layer (VS Code-greyed, never in a lens — trees have no
    // ignored files): top files + every loaded child file as entries, sorted
    // in with the git set so siblings interleave alphabetically.
    const showIgnored = settings.explorerIgnored.value && !explorerRev;
    const extraDirs = new Set<string>();
    if (showIgnored) {
      const ignoredFile = (path: string): StatusEntry => ({
        path,
        index: ".",
        worktree: ".",
        isUntracked: false,
        isUnmerged: false,
        isIgnored: true,
      });
      for (const path of ignoredListing.files) {
        entries.push(ignoredFile(path));
      }
      for (const dir of ignoredListing.dirs) {
        extraDirs.add(dir);
      }
      for (const [, children] of ignoredChildren) {
        for (const path of children.files) {
          entries.push(ignoredFile(path));
        }
        for (const dir of children.dirs) {
          extraDirs.add(dir);
        }
      }
    }
    // Deliberate ordering change (UNCONDITIONAL, so toggling the ignored
    // layer never reshuffles tracked rows — review-caught): files collate by
    // localeCompare, matching the DIR sort fileTree always used, instead of
    // ls-files' bytewise order ("bun.lock" before "CLAUDE.md", like VS Code).
    entries.sort((a, b) => a.path.localeCompare(b.path));
    if (panelFilters.explorer.trim() !== "") {
      // fff serves the explorer's filter (the UX-redesign uniform rule):
      // whole-repo typo-tolerant hits — collapsed subtrees included — mapped
      // onto the listing's entries so status decorations survive. Never in a
      // lens (fff searches the WORKTREE; the lens shows a commit's tree).
      const client = explorerRev ? null : activeSearchClient(repo.root);
      if (client) {
        const needle = panelFilters.explorer.trim();
        const byPath = new Map(entries.map((entry) => [entry.path, entry]));
        const outcome = client.searchFiles(needle, 100);
        const matched = (outcome.ok ? outcome.hits : []).map(
          (hit) =>
            byPath.get(hit.path) ?? {
              // In fff's index but not yet in ours (listing refresh lag):
              // show it plain rather than hide it.
              path: hit.path,
              index: ".",
              worktree: ".",
              isUntracked: false,
              isUnmerged: false,
            },
        );
        // Substring FLOOR under fff's fuzzy hits: any entry the tree shows
        // that plain-matches the needle but is invisible to the engine must
        // not vanish. fff's walker skips gitignored dirs ENTIRELY (no
        // index-awareness — review-probed), hiding both the loaded ignored
        // layer and force-added tracked files inside ignored dirs
        // (review-caught MED); the floor also catches hits fff ranked out.
        const seen = new Set(matched.map((entry) => entry.path));
        const lowered = needle.toLowerCase();
        for (const entry of entries) {
          if (!seen.has(entry.path) && entry.path.toLowerCase().includes(lowered)) {
            matched.push(entry);
          }
        }
        return flatFileRows(matched);
        // searchScanVersion (deps): same query, fuller index post warm-up.
      }
      // Degrade (no engine) and lens mode: flatten LOADED rows only, the
      // generic substring narrowing applies downstream (files-panel
      // precedent) — matching inside collapsed ignored dirs would mean
      // enumerating them; the laziness contract wins.
      return flatFileRows(entries);
    }
    return buildFileTreeRows(entries, {
      expandedDirs: explorerExpanded,
      statsOf: (entry) => explorerStats?.get(entry.path),
      extraDirs,
    });
  }, [
    explorerRev,
    activeRevListing,
    repoPaths,
    files,
    panelFilters.explorer,
    explorerExpanded,
    explorerStats,
    settings.explorerIgnored.value,
    ignoredListing,
    ignoredChildren,
    repo.root,
    searchScanVersion,
  ]);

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

  const panelItems: PanelItems = useMemo(
    () => ({
      files: fileRows,
      worktrees,
      branches,
      remotes: remoteRows,
      tags,
      commits,
      stash: stashes,
      explorer: explorerRows,
    }),
    [fileRows, worktrees, branches, remoteRows, tags, commits, stashes, explorerRows],
  );
  const explorerFffServed =
    panelFilters.explorer.trim() !== "" && !explorerRev && activeSearchClient(repo.root) !== null;
  const filesFffServed = panelFilters.files.trim() !== "" && activeSearchClient(repo.root) !== null;
  const visibleItems = useMemo(
    () =>
      filterPanelItems(
        panelItems,
        // fff-served rows ARE the hits already — substring-narrowing them
        // again (against a typo'd query) would empty the list.
        explorerFffServed || filesFffServed
          ? {
              ...panelFilters,
              ...(explorerFffServed ? { explorer: "" } : {}),
              ...(filesFffServed ? { files: "" } : {}),
            }
          : panelFilters,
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

  // The warm-up subscription: while anything is searching (grep modal, or
  // the explorer's fff-served filter), a completing scan bumps the version
  // so hits re-derive against the full index.
  const searchOpen =
    activeModal?.kind === "grep" ||
    filterEditing === "explorer" ||
    filterEditing === "files" ||
    panelFilters.explorer.trim() !== "" ||
    panelFilters.files.trim() !== "";
  useEffect(() => {
    if (!searchOpen) {
      return;
    }
    const client = activeSearchClient(repo.root);
    if (!client || scannedRootsRef.current.has(repo.root)) {
      return;
    }
    let cancelled = false;
    void client.scanned.then(() => {
      scannedRootsRef.current.add(repo.root);
      // Re-derive hits: the warm-up search may have answered from a partial
      // index (searches during scan are legitimate, just incomplete).
      if (!cancelled) {
        setSearchScanVersion((version) => version + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [searchOpen, repo.root]);

  // ── Live grep (F) — content search; hits in a query-stamped mirror. ────
  const GREP_MAX_HITS = 14;
  const grepQuery = activeModal?.kind === "grep" ? activeModal.query : null;
  const grepHits = useMemo(() => {
    if (grepQuery === null) {
      return [];
    }
    const client = activeSearchClient(repo.root);
    if (!client) {
      return []; // no fallback: the modal renders the honest absence hint
    }
    const outcome = client.searchGrep(grepQuery, GREP_MAX_HITS);
    return outcome.ok ? outcome.hits : [];
    // searchScanVersion: fuller index once the shared warm-up lands.
  }, [grepQuery, repo.root, searchScanVersion]);
  // Stamped mirror (the modeOpenRef idiom): enter against hits derived for an
  // older query must swallow, not act.
  const grepHitsRef = useRef<{ query: string; hits: typeof grepHits }>({ query: "", hits: [] });
  grepHitsRef.current = { query: grepQuery ?? "", hits: grepHits };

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

  const selectedBranch = visibleItems.branches[selection.branches];
  const selectedRemoteRow = visibleItems.remotes[selection.remotes];
  const selectedWorktree = visibleItems.worktrees[selection.worktrees];
  const selectedTag = visibleItems.tags[selection.tags];
  const selectedCommit = visibleItems.commits[selection.commits];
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

  // ── settings-modal transitions ──────────────────────────────────────────────
  // Shared by the keyboard gate and the modal's mouse handlers so the two
  // input paths cannot drift; everything reads/writes through applyModal.
  type SettingsModalState = Extract<ActiveModal, { kind: "settings" }>;
  const settingsTabState = (current: SettingsModalState, tab: SettingsTab): SettingsModalState => ({
    ...current,
    tab,
    filter: "",
    filterEditing: false,
    recording: false,
    // Entering the theme tab puts the cursor on the committed selection.
    selectedIndex:
      tab === "theme"
        ? Math.max(0, filterThemeIds("").indexOf(settings.themeSelection.ref.current))
        : 0,
  });
  /** The binding under the keys-tab cursor, respecting the active filter. */
  const selectedKeysRowId = (modal: SettingsModalState): string | null => {
    const rows = filterKeysRows(settings.keysRows, modal.filter);
    return rows[clampIndex(modal.selectedIndex, rows.length)]?.id ?? null;
  };
  const settingsSelectTab = (tab: SettingsTab) =>
    applyModal((current) =>
      current?.kind === "settings" ? settingsTabState(current, tab) : current,
    );
  const settingsRowCount = (modal: SettingsModalState) =>
    modal.tab === "theme"
      ? filterThemeIds(modal.filter).length
      : modal.tab === "options"
        ? settings.optionsRows.length
        : filterKeysRows(settings.keysRows, modal.filter).length;
  /** L/D on a theme-tab row: set it as the auto light/dark target. Always
   *  writes (targets are configurable BEFORE switching to auto); the notice
   *  carries the scope when nothing visibly changes. */
  const settingsSetAutoTarget = (mode: "light" | "dark", id: string) => {
    if (id === AUTO_THEME_ID) {
      showNotice("✗ pick a concrete theme as the auto target");
      return;
    }
    settings.setAutoTarget(mode, id);
    // The bare notice implies "applied now" — only true when the committed
    // selection is auto AND the target matches the terminal's current mode
    // (an unanswered query resolves as dark). Every other case says when the
    // target will matter.
    const effectiveMode = themeModeRef.current === "light" ? "light" : "dark";
    const suffix =
      settings.themeSelection.ref.current !== AUTO_THEME_ID
        ? " (used when theme is auto)"
        : mode !== effectiveMode
          ? ` (used when the terminal is ${mode})`
          : "";
    showNotice(`theme${mode === "light" ? "Light" : "Dark"} = ${id}${suffix}`);
  };

  /** Click: first click selects (previewing on the theme tab), a click on the
   *  already-selected row activates it (commit theme / cycle option). */
  const settingsRowClick = (index: number) => {
    const current = activeModalRef.current;
    if (current?.kind !== "settings") {
      return;
    }
    // Recording owns the input: a click must not retarget the capture row.
    if (current.recording) {
      return;
    }
    if (index !== current.selectedIndex) {
      applyModal((modal) =>
        modal?.kind === "settings" ? { ...modal, selectedIndex: index } : modal,
      );
      return;
    }
    if (current.tab === "theme") {
      const ids = filterThemeIds(current.filter);
      const id = ids[clampIndex(index, ids.length)];
      if (id) {
        settings.commitTheme(id);
      }
    } else if (current.tab === "options") {
      settings.cycle(index, 1);
    } else {
      // Activating a keys row records its next keypress (enter does the same).
      applyModal((modal) => (modal?.kind === "settings" ? { ...modal, recording: true } : modal));
    }
  };

  // ── keybinding recorder (keys tab) ──────────────────────────────────────────
  /** One table+file+hints change; setKeyOverrides is all-or-nothing, so a
   *  refused map (unreachable via the serializer) leaves everything intact. */
  const applyBindingChange = (
    nextMap: Record<string, string>,
    persist: Record<string, string | null>,
    notice: string,
  ) => {
    const previous = keyOverridesRef.current;
    const errors = setKeyOverrides(nextMap);
    if (errors.length > 0) {
      showNotice(`✗ ${errors[0]}`);
      return false;
    }
    applyKeyOverridesState(nextMap);
    void saveKeyOverrides(persist).catch(() => {
      // Disk refused (read-only config dir, disk full): REVERT the live
      // table so this session never diverges from what the next launch
      // will read — a binding that silently evaporates on restart is worse
      // than one that never applied.
      setKeyOverrides(previous);
      applyKeyOverridesState(previous);
      setHintsVersion((version) => version + 1);
      showNotice("✗ could not write config.json — binding reverted");
    });
    setHintsVersion((version) => version + 1);
    showNotice(notice);
    return true;
  };

  /** Returns false to KEEP recording (the event has no notation spelling). */
  const recordBindingKey = (id: string, key: KeyEvent) => {
    const notation = keyEventToNotation(key);
    if (!notation) {
      showNotice("✗ that key cannot be recorded — press another, esc cancels");
      return false;
    }
    // Recording a key the DEFAULT already covers restores the default (an
    // override would read "custom" and silently drop the other aliases).
    if (defaultSpecsForBinding(id).some((spec) => matchKeySpec(spec, key))) {
      if (id in keyOverridesRef.current) {
        const rest = { ...keyOverridesRef.current };
        delete rest[id];
        return applyBindingChange(rest, { [id]: null }, `${id} = ${notation} (default restored)`);
      }
      showNotice(`${id} already uses ${notation} by default`);
      return true;
    }
    const conflicts = bindingsMatchingKey(key, id);
    const suffix = conflicts.length > 0 ? ` — also bound: ${conflicts.join(", ")}` : "";
    return applyBindingChange(
      { ...keyOverridesRef.current, [id]: notation },
      { [id]: notation },
      `${id} = ${notation}${suffix}`,
    );
  };

  const disableBinding = (id: string) => {
    // The one in-app lockout: `,` is the settings modal's only opener and
    // the `e` config escape hatch lives INSIDE the modal — disabling this
    // binding would strand the user with hand-editing as the only way back.
    // (config.json can still disable it; that is a deliberate outside edit.)
    if (id === "global.settings") {
      showNotice("✗ global.settings cannot be disabled from here — remap it instead");
      return;
    }
    applyBindingChange(
      { ...keyOverridesRef.current, [id]: "<disabled>" },
      { [id]: "<disabled>" },
      `${id} disabled`,
    );
  };

  const resetBinding = (id: string) => {
    if (!(id in keyOverridesRef.current)) {
      showNotice(`${id} already uses its default`);
      return;
    }
    const rest = { ...keyOverridesRef.current };
    delete rest[id];
    applyBindingChange(rest, { [id]: null }, `${id} reset to default`);
  };
  /**
   * The lazygit open-config trick, reachable from every settings tab: suspend
   * the TUI, run $EDITOR on config.json (blocking), resume, then RELOAD at
   * this controlled moment — no fs watcher, no echo loop. Key overrides
   * re-validate all-or-nothing (invalid = notice + keep the old table, never
   * exit mid-session the way startup does); every other pref resets to the
   * file's value or its default.
   */
  const editConfigInEditor = async () => {
    // One session at a time: spawnSync blocks re-entry while the editor is
    // up, but the reload tail after resume is async — a queued second `e`
    // (or a double click) must not reopen the editor mid-reload.
    if (editingConfigRef.current) {
      return;
    }
    editingConfigRef.current = true;
    try {
      await runConfigEditSession();
    } catch (error) {
      // Anything the session throws must become a notice, never the
      // unhandledRejection path (which tears the whole app down).
      reportError(error);
    } finally {
      editingConfigRef.current = false;
    }
  };

  const runConfigEditSession = async () => {
    // A recorder write may still be queued; it must land before the editor
    // reads the file (and before the reload re-reads it).
    await flushConfigWrites().catch(() => {});
    // suspend/resume can throw on exotic terminals; the editor result decides
    // the reload, but a resume failure must never leave the app wedged.
    try {
      renderer.suspend();
    } catch {
      // Not suspendable (tests, pipes): the editor still gets the terminal.
    }
    let result: Awaited<ReturnType<typeof openConfigInEditor>>;
    try {
      result = await openConfigInEditor(repo.root);
    } finally {
      try {
        renderer.resume();
      } catch {
        // Nothing to resume when suspend was a no-op.
      }
    }
    if (!result.ok) {
      showNotice(`✗ ${result.error} — config unchanged`);
      return;
    }
    if (!(await configFileIsParseable())) {
      // Reloading would silently reset every pref to its default.
      showNotice("✗ config.json is not valid JSON — config unchanged");
      return;
    }
    const config = await loadConfig();
    const keyErrors = setKeyOverrides(config.keys ?? {});
    if (keyErrors.length > 0) {
      showNotice(`✗ invalid "keys" in config.json — kept previous keybindings`);
    } else {
      // setKeyOverrides accepted, so every value is a valid notation string.
      applyKeyOverridesState((config.keys ?? {}) as Record<string, string>);
      showNotice("config.json applied");
    }
    settings.applyLoadedConfig(config);
    // A reload that hides the strip must also drop its focus, or the isolated
    // key mode survives on an invisible strip (same guard as the @ menu's hide).
    if (!(config.commandLog ?? false)) {
      setCmdlogFocused(false);
    }
    const compiled = compileCustomCommands(config.customCommands);
    setCustomCommands(compiled.commands);
    // A key-override error (shown above) is more important; don't clobber it.
    if (compiled.errors.length > 0 && keyErrors.length === 0) {
      showNotice(`✗ ${compiled.errors[0]}`);
    }
    setHintsVersion((version) => version + 1);
    // Re-enter the current tab so the theme cursor lands on the (possibly
    // new) committed theme — otherwise the derived preview keeps painting
    // whatever the cursor sat on before the edit.
    applyModal((current) =>
      current?.kind === "settings" ? settingsTabState(current, current.tab) : current,
    );
  };

  /** Wheel: move the cursor (the theme tab previews as it goes). */
  const settingsScroll = (delta: 1 | -1) => {
    const current = activeModalRef.current;
    if (current?.kind !== "settings") {
      return;
    }
    if (current.recording) {
      return;
    }
    const rowCount = settingsRowCount(current);
    if (rowCount === 0) {
      return;
    }
    applyModal((modal) =>
      modal?.kind === "settings"
        ? { ...modal, selectedIndex: clampIndex(modal.selectedIndex + delta, rowCount) }
        : modal,
    );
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
      ? `stopped to edit ${stop.sha?.slice(0, 7) ?? "commit"} — amend the commit, then C to continue`
      : null;
  };

  const conflictInterceptor = (error: unknown) => {
    if (error instanceof GitError && readRepoActivity(repo.gitDir) !== "normal") {
      showNotice("conflict — resolve files, then C to continue or x to abort");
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

  const staging = useStagingController(ctx, {
    onEnter: () => setFocus("main"),
    onExit: () => setFocus("files"),
    viewportHeight: () => Math.max(1, stagingScrollRef.current?.viewport.height ?? 20),
    paneWidth: () => mainWidth,
    wrap: () => settings.wrap.ref.current,
    diffTheme: () =>
      resolveDiffTheme(settings.theme.ref.current.id, settings.transparentBackground.ref.current),
  });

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
  });

  /**
   * Run an external file verb (editor, OS opener) — outside the queue like a
   * custom command (drained first), logged to the command log. suspend=true
   * hands the terminal over and blocks (terminal editors); false fires a
   * detached background process (GUI editors, `open`).
   */
  const runExternal = async (command: string, options: { suspend: boolean }) => {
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
      showNotice(`✗ editor exited ${result.exitCode}`);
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
    filesFiltered: () => panelFilters.files !== "",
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
  });

  const stashActions = useStashActions(ctx, {
    selectedStash: () => selectedStash,
    selectedRangeStashes: () => rangeItems("stash"),
    clearRange: () => clearRange("stash"),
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

  const undoActions = useUndoActions(ctx, {
    activity: () => activity,
    patchActive: () => patchCtl.isActive(),
  });

  const historyActions = useHistoryActions(ctx, {
    selectedCommit: () => selectedCommit,
    selectedRangeCommits: () => rangeItems("commits"),
    clearRange: () => clearRange("commits"),
    activity: () => activity,
    status: () => status,
    stagedCount: () => stagedCount,
    openRewordModal: commitCtl.openRewordModal,
    patchActive: patchCtl.isActive,
    // Panel row 0 IS HEAD (the panel lists HEAD's log); the ref dodges a
    // stale closure after the modal's async waits.
    isHeadCommit: (sha) => panelItemsRef.current.commits[0]?.hash === sha,
  });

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
    void (async () => {
      try {
        const content = await buildMainContent(repo.root, contentSource, {
          files,
          statusLoaded: status !== null,
          diffContext,
          selectedFile,
          filesViewMode,
          selectedDir: selectedDir && { path: selectedDir.path, entries: selectedDir.items },
          selectedExplorerFile,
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
          selectedCommit,
          selectedStash,
        });
        if (contentRequestRef.current === requestId) {
          setMainContent(content);
        }
      } catch (error) {
        if (contentRequestRef.current === requestId) {
          setMainContent({
            kind: "empty",
            title: "Error",
            message: error instanceof Error ? error.message.split("\n")[0]! : String(error),
          });
        }
      }
    })();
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
    selectedCommit?.hash,
    selectedStash?.ref,
    // The ignored channel: an open ignored file's content re-reads when its
    // path was in a relevant burst (the gate bumps this).
    explorerVersion,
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

  // Picking a grep hit lands it in the EXPLORER (the file view keys off
  // the explorer selection): expand every ancestor, focus the panel (through
  // focusPanel — contentSource must follow or the main pane keeps showing
  // the previous panel's content), then select the row once the rebuilt tree
  // contains it — selection is an index into visibleItems, so it cannot be
  // set in the same render that changes the expansion.
  const pendingRevealRef = useRef<string | null>(null);
  // Forces the resolve effect to run even when the reveal changed NO tree
  // state (a root-level file needs no expansion, so visibleItems.explorer
  // keeps its identity and deps alone would never re-fire).
  const [revealVersion, setRevealVersion] = useState(0);
  const revealInExplorer = useCallback(
    (path: string) => {
      // The search ran against the WORKTREE: a pinned revision lens shows a
      // different tree, and an applied explorer `/` filter can hide the
      // target — both would dead-end the pick and leave the armed pending
      // to fire as a surprise selection-jump on a later unrelated change
      // (review-reproduced). Drop the lens, clear the filter.
      setExplorerRev(null);
      setPanelFilters((current) =>
        current.explorer === "" ? current : { ...current, explorer: "" },
      );
      const segments = path.split("/");
      if (segments.length > 1) {
        setExplorerExpanded((current) => {
          const next = new Set(current);
          for (let depth = 1; depth < segments.length; depth += 1) {
            next.add(segments.slice(0, depth).join("/"));
          }
          return next;
        });
      }
      pendingRevealRef.current = path;
      setRevealVersion((version) => version + 1);
      focusPanel("explorer");
    },
    [focusPanel],
  );
  useEffect(() => {
    const pending = pendingRevealRef.current;
    if (pending === null) {
      return;
    }
    const index = visibleItems.explorer.findIndex(
      (row) => row.kind === "file" && row.path === pending,
    );
    // Not found yet = the listing/tree is still catching up (or an explorer
    // filter hides it) — stay pending; the next items change retries.
    if (index >= 0) {
      pendingRevealRef.current = null;
      setSelection((current) => ({ ...current, explorer: index }));
    }
  }, [visibleItems.explorer, revealVersion]);

  /** The tab a slot is currently showing (the slot itself when it has none). */
  const activeTabOf = useCallback((slot: PanelId) => activeTabs[slot] ?? slot, [activeTabs]);

  // Jump digits and Tab address SLOTS; focus lands on whichever tab is up, the
  // way lazygit's window keys do. Direct focus (a click, a tab switch) goes
  // through focusPanel instead and must stay exact.
  const focusSlot = useCallback(
    (slot: PanelId) => focusPanel(activeTabOf(slot)),
    [focusPanel, activeTabOf],
  );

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
    patchCtl.edit !== null;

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
        toggleExplorerDir(row);
      }
      setSelection((current) => ({ ...current, explorer: index }));
    },
    [focusPanel, visibleItems.explorer, toggleExplorerDir],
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
      showNotice(`${activity} has no continue step — x aborts it`);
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

  // ── keyboard dispatch ───────────────────────────────────────────────────────

  const mainIsLog = mainContent.kind === "log";
  const inConflict = activity !== "normal";

  /** This render's cursor row; LogPane highlights it, log.pick targets it. */
  const logCursor = resolveLogCursor(logCursorState, mainContent);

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
  const mainPage = () => Math.max(1, (mainScrollRef.current?.viewport.height ?? 21) - 1);

  // ── custom commands ──────────────────────────────────────────────────────
  const buildCommandContext = (context: CompiledCommand["context"]): CommandContext => ({
    "selectedCommit.hash": selectedCommit?.hash,
    "selectedCommit.subject": selectedCommit?.subject,
    selectedBranch: selectedBranch?.name,
    // The "selected file" is context-specific: the explorer has its own cursor.
    "selectedFile.path": context === "explorer" ? selectedExplorerFile?.path : selectedFile?.path,
    "selectedStash.ref": selectedStash?.ref,
    // "(unknown)" is the parser's placeholder for an unresolved branch — treat
    // it (and a detached HEAD) as "no current branch", never interpolate it.
    currentBranch:
      status && !status.branch.detached && status.branch.head !== "(unknown)"
        ? status.branch.head
        : undefined,
    repoRoot: repo.root,
  });

  const executeCustomCommand = async (command: string, output: CompiledCommand["output"]) => {
    // Custom commands run OUTSIDE the mutation queue; draining it first lets
    // in-flight internal writes finish, minimizing an index.lock race.
    await drainMutations();
    // Custom commands run outside the mutation queue, so gitRunner's logged
    // context never sees them — log the resolved line explicitly. After the
    // drain, so in-flight mutations' commands land first (the order they ran).
    if (output === "terminal") {
      logAction("running command in terminal");
      logCommand(command);
      // Hand over the real terminal (same suspend/resume dance as $EDITOR).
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
      showNotice(
        !result.ok
          ? `✗ ${result.error}`
          : result.exitCode === null
            ? "command cancelled"
            : result.exitCode === 0
              ? "command finished"
              : `command exited ${result.exitCode}`,
      );
      bumpRefresh();
      return;
    }
    // "none": run detached from the queue, report via the notice. The command
    // line logs INSIDE the action closure so it lands under runAction's
    // action line, never before it.
    void runAction("running command", "command finished", async () => {
      logCommand(command);
      const res = await runCustomShellCommand(repo.root, command);
      if (res.exitCode !== 0) {
        // First line only (notice convention); the throw routes to reportError.
        const firstLine = (res.stderr.trim() || res.stdout.trim()).split("\n")[0];
        throw new Error(firstLine || `command exited ${res.exitCode}`);
      }
    });
  };

  // Walk a command's prompt chain one modal at a time, threading answers
  // through the closure — no shared chain state, so batched keys can never
  // advance a stale step: each modal callback opens the next synchronously
  // (openModal writes activeModalRef in lockstep), and any modal closing
  // without opening a successor (esc, a declined confirm) aborts cleanly. The
  // base case (index past the last prompt) resolves selection + answers,
  // previews, and runs — identical to a no-prompt command.
  const runPromptChain = (cmd: CompiledCommand, index: number, form: Record<string, string>) => {
    if (index >= cmd.prompts.length) {
      const resolved = resolveCommandTemplate(cmd.command, buildCommandContext(cmd.context), form);
      if ("error" in resolved) {
        // A last input/menu prompt's modal is still open (its gate advances
        // without closing); dismiss it so the notice isn't trapped behind it.
        // With runCustomCommand's up-front check this only fires if the
        // selection vanished mid-chain (a background refresh removed the item).
        closeModal();
        showNotice(resolved.error);
        return;
      }
      openModal({
        kind: "confirm",
        title: "Run this command?",
        message: resolved.command,
        requireYes: true,
        action: () => executeCustomCommand(resolved.command, cmd.output),
      });
      return;
    }
    const prompt = cmd.prompts[index]!;
    const advance = (value: string) =>
      runPromptChain(cmd, index + 1, { ...form, [prompt.key]: value });
    // Static and command-built menus open identically; the picked option's
    // VALUE (not its label) is what advances.
    const openOptionMenu = (options: readonly { value: string; label: string }[]) =>
      openModal({
        kind: "menu",
        title: prompt.title,
        selectedIndex: 0,
        items: options.map((opt) => ({ label: opt.label })),
        onPick: (i) => advance(options[i]!.value),
      });
    switch (prompt.type) {
      case "input":
        openModal({
          kind: "input",
          title: prompt.title,
          placeholder: "",
          initial: "",
          // A custom prompt's empty answer is the user's call (it auto-quotes
          // to ''); don't block submit the way a branch-name prompt does.
          allowEmpty: true,
          onSubmit: (value) => advance(value),
        });
        return;
      case "menu":
        openOptionMenu(prompt.options);
        return;
      case "menuFromCommand": {
        // Resolve the option-producing command against the selection + answers
        // so far (compile guarantees it references only EARLIER prompts). A
        // selection gap here aborts before any modal opens — and closes a
        // predecessor prompt's modal (input/menu advance without closing) so
        // the notice isn't trapped behind it.
        const resolved = resolveCommandTemplate(
          prompt.command,
          buildCommandContext(cmd.context),
          form,
        );
        if ("error" in resolved) {
          closeModal();
          showNotice(resolved.error);
          return;
        }
        // Open the menu in a DISABLED "running…" state so the keyboard stays
        // captured (esc cancels the whole chain) while the command runs, but
        // nav can't re-spread the modal object — the swap-in below only fires
        // if this exact object is still up, so an esc-during-load can't pop a
        // menu back over whatever replaced it.
        const loadingMenu: ActiveModal = {
          kind: "menu",
          title: prompt.title,
          selectedIndex: 0,
          items: [{ label: "running…" }],
          onPick: () => {},
          disabled: true,
        };
        openModal(loadingMenu);
        void (async () => {
          // Drain in-flight internal writes first (same reason as the final
          // command) so a menu command that happens to touch the repo can't
          // race an enqueued write into an index.lock failure.
          await drainMutations();
          let res: Awaited<ReturnType<typeof runCustomShellCommand>>;
          try {
            res = await runCustomShellCommand(repo.root, resolved.command);
          } catch (error) {
            if (activeModalRef.current === loadingMenu) {
              closeModal();
              reportError(error);
            }
            return;
          }
          if (activeModalRef.current !== loadingMenu) {
            return; // cancelled (or superseded) mid-load
          }
          if (res.exitCode !== 0) {
            closeModal();
            const firstLine = (res.stderr.trim() || res.stdout.trim()).split("\n")[0];
            showNotice(firstLine ? `✗ ${firstLine}` : `✗ command exited ${res.exitCode}`);
            return;
          }
          const options = parseMenuOptions(res.stdout, prompt.filter);
          if (options.length === 0) {
            closeModal();
            showNotice(`no options for "${prompt.title}"`);
            return;
          }
          openOptionMenu(options);
        })();
        return;
      }
      case "confirm":
        openModal({
          kind: "confirm",
          title: prompt.title,
          message: "",
          // A confirm is a gate: y advances with "true"; n/esc just closes the
          // modal, so the chain never reaches the next step (aborted).
          action: () => advance("true"),
        });
        return;
    }
  };

  const runCustomCommand = (cmd: CompiledCommand) => {
    // Fail fast on an unsatisfiable SELECTION placeholder before asking the
    // user to fill in a whole form: stub the form answers so only a missing
    // selection (nothing to cherry-pick, no stash, …) surfaces here. Form
    // placeholders can't error — compile guarantees each is declared, and the
    // chain always supplies a value.
    if (cmd.prompts.length > 0) {
      const stubForm = Object.fromEntries(cmd.prompts.map((prompt) => [prompt.key, ""]));
      const dry = resolveCommandTemplate(cmd.command, buildCommandContext(cmd.context), stubForm);
      if ("error" in dry) {
        showNotice(dry.error);
        return;
      }
    }
    runPromptChain(cmd, 0, {});
  };

  const bindingHandlers: Record<string, (key: KeyEvent) => void> = {
    ...staging.handlers,
    ...resolveCtl.handlers,
    ...planCtl.handlers,
    ...fileActions.handlers,
    ...branchActions.handlers,
    ...stashActions.handlers,
    ...remoteActions.handlers,
    ...worktreeActions.handlers,
    ...tagActions.handlers,
    ...undoActions.handlers,
    ...historyActions.handlers,
    ...patchCtl.handlers,

    // Cross-domain wiring the shell owns.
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
        showNotice("finish the current operation first (C continue · x abort)");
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
          showNotice(`base ${target.shortHash} — A amends staged into it, f fixups`);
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
    // lazygit's ctrl+p: start (or reopen) the custom patch builder here.
    "commits.buildPatch": () => {
      if (activity !== "normal") {
        showNotice("finish the current operation first (C continue \u00b7 x abort)");
        return;
      }
      if (selectedCommit) {
        void patchCtl.enterPicker(selectedCommit);
      } else {
        showNotice("no commit selected");
      }
    },
    // ctrl+p anywhere else: the options menu over the ACTIVE patch.
    "global.grep": () => {
      getSearchClient(repo.root); // same lazy bring-up; null = honest absence
      openModal({ kind: "grep", query: "", selectedIndex: 0 });
    },
    "global.patchOptions": () => patchCtl.openOptionsMenu(),
    "commits.rebasePlan": () => {
      // Same gate as the one-shot history edits (guardHistory): a plan
      // executes a rebase, which can't start while another op is paused.
      if (activity !== "normal") {
        showNotice("finish the current operation first (C continue · x abort)");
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
    "files.toggleTree": () => settings.toggleFileTree(),
    "files.viewFile": () =>
      setFilesViewMode((mode) =>
        mode === "diff" ? "hints" : mode === "hints" ? "inplace" : "diff",
      ),
    "explorer.open": () => {
      if (selectedExplorerDir) {
        toggleExplorerDir(selectedExplorerDir);
      } else if (selectedExplorerFile) {
        setFocus("main"); // read the file: scroll keys move the pane
      }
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

    "op.continue": () => continueCurrentOperation(),
    "op.abort": () => abortCurrentOperation(),

    "log.down": () => moveLogCursor(1),
    "log.up": () => moveLogCursor(-1),
    "log.first": () => moveLogCursor("first"),
    "log.last": () => moveLogCursor("last"),
    // Through focusPanel, not a bare setFocus: leaving must forget the cursor.
    "log.back": () => focusPanel(contentSource),

    "main.back": () => setFocus(contentSource),
    "main.down": () => mainScrollBy(scrollSpeed),
    "main.up": () => mainScrollBy(-scrollSpeed),
    "main.halfDown": () => mainScrollBy(Math.ceil(mainPage() / 2)),
    "main.halfUp": () => mainScrollBy(-Math.ceil(mainPage() / 2)),
    "main.pageDown": () => mainScrollBy(mainPage()),
    "main.pageUp": () => mainScrollBy(-mainPage()),
    "main.first": () => mainScrollRef.current?.scrollTo(0),
    "main.last": () => mainScrollRef.current?.scrollTo(mainScrollRef.current.scrollHeight),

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
      copyToClipboard(text);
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
    "list.filter": () => {
      if (focus !== "main" && focus !== "status") {
        // The narrowing rows reshuffle under an anchored span; drop it.
        clearRange(focus);
        // The explorer's filter is fff-served: bring the engine up on the
        // filter's OPEN so the first keystroke already searches (the lazy
        // rule holds — no other panel's filter creates it, and a lens
        // filter stays substring so no engine is needed there either).
        if ((focus === "explorer" && !explorerRev) || focus === "files") {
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
      // With no filter to clear, esc peels the panel back one layer: files
      // out of file view; the explorer out of diff view, THEN out of a
      // revision lens back to the worktree.
      if (focus === "files" && filesViewMode !== "diff") {
        setFilesViewMode("diff");
      } else if (focus === "explorer" && explorerViewMode !== "hints") {
        setExplorerViewMode("hints");
      } else if (focus === "explorer" && explorerRev) {
        setExplorerRev(null);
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
    // suspend/refresh/log plumbing. History (lazygit keeps 1000 entries in
    // state.yml) is deliberately absent until a state file exists.
    "global.shellCommand": () =>
      openModal({
        kind: "input",
        title: "Shell command",
        placeholder: "command",
        initial: "",
        onSubmit: (command) => {
          closeModal();
          if (command.trim() !== "") {
            void executeCustomCommand(command, "terminal");
          }
        },
      }),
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
    "global.help": () => openModal({ kind: "help" }),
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
          const modal = gateModal;
          // The theme preview is derived from this state at render time, so
          // every update here moves it for free.
          const update = (patch: (current: SettingsModalState) => Partial<SettingsModalState>) =>
            applyModal((current) =>
              current?.kind === "settings" ? { ...current, ...patch(current) } : current,
            );
          // Where the cursor lands when the filtered list changes: stick to
          // the row it sat on if it survived the narrowing, else the top.
          const refilter = (current: SettingsModalState, filter: string) => {
            if (current.tab === "keys") {
              const before = filterKeysRows(settings.keysRows, current.filter);
              const selected = before[clampIndex(current.selectedIndex, before.length)]?.id;
              const after = filterKeysRows(settings.keysRows, filter);
              return {
                filter,
                selectedIndex: Math.max(
                  0,
                  after.findIndex((row) => row.id === selected),
                ),
              };
            }
            const before = filterThemeIds(current.filter);
            const previewed = before[clampIndex(current.selectedIndex, before.length)];
            const after = filterThemeIds(filter);
            return {
              filter,
              selectedIndex: Math.max(0, previewed ? after.indexOf(previewed) : 0),
            };
          };

          // RECORDING owns the keyboard outright: the next keypress becomes
          // the selected binding's key. Only esc / ctrl+c escape (and are
          // therefore not recordable themselves — lazygit has the same rule).
          if (modal.tab === "keys" && modal.recording) {
            if (isEscapeKey(key) || (key.ctrl && isQuitKey(key))) {
              update(() => ({ recording: false }));
              return;
            }
            const id = selectedKeysRowId(modal);
            if (!id || recordBindingKey(id, key)) {
              update(() => ({ recording: false }));
            }
            return;
          }

          // Theme/keys-tab filter editing: printable keys belong to the query
          // (same isolation rule as the panel `/` filter).
          if (modal.tab !== "options" && modal.filterEditing) {
            if (isEnterKey(key)) {
              update(() => ({ filterEditing: false }));
            } else if (isEscapeKey(key)) {
              update((current) => ({ ...refilter(current, ""), filterEditing: false }));
            } else if (isQuitKey(key) && key.ctrl) {
              // ctrl+c must stay an escape hatch even while typing (plain q
              // is filter text); like everywhere else it force-closes.
              closeModal();
            } else if (key.name === "backspace") {
              // Backspace past an empty query dismisses the filter, exactly
              // like the panel filter bars.
              update((current) =>
                current.filter === ""
                  ? { filterEditing: false }
                  : refilter(current, current.filter.slice(0, -1)),
              );
            } else if (
              key.sequence &&
              key.sequence.length === 1 &&
              key.sequence >= " " &&
              !key.ctrl &&
              !key.meta &&
              !key.option
            ) {
              update((current) => refilter(current, current.filter + key.sequence));
            }
            return;
          }

          // Section switching: tab / shift+tab, plus lazygit's [ and ].
          const tabDelta =
            key.name === "tab"
              ? key.shift
                ? -1
                : 1
              : key.sequence === "]"
                ? 1
                : key.sequence === "["
                  ? -1
                  : 0;
          if (tabDelta !== 0) {
            const index = SETTINGS_TABS.indexOf(modal.tab);
            settingsSelectTab(
              SETTINGS_TABS[(index + tabDelta + SETTINGS_TABS.length) % SETTINGS_TABS.length]!,
            );
            return;
          }

          // Config-in-$EDITOR from ANY tab (a fixed modal-local key, like the
          // cycle keys; inside filter editing `e` stays text — handled above).
          if (matchKeySpec({ char: "e" }, key)) {
            void editConfigInEditor();
            return;
          }

          if (modal.tab === "theme") {
            const moveTo = (target: (index: number, last: number) => number) =>
              update((current) => {
                const ids = filterThemeIds(current.filter);
                return {
                  selectedIndex: clampIndex(
                    target(current.selectedIndex, ids.length - 1),
                    ids.length,
                  ),
                };
              });
            if (matchesBindingId("list.down", key)) {
              moveTo((index) => index + 1);
            } else if (matchesBindingId("list.up", key)) {
              moveTo((index) => index - 1);
            } else if (matchesBindingId("list.first", key)) {
              moveTo(() => 0);
            } else if (matchesBindingId("list.last", key)) {
              moveTo((_index, last) => last);
            } else if (isEnterKey(key) || matchKeySpec({ special: "space" }, key)) {
              const ids = filterThemeIds(modal.filter);
              const id = ids[clampIndex(modal.selectedIndex, ids.length)];
              if (id) {
                settings.commitTheme(id);
              }
            } else if (
              // Lowercase char + shift, like every sh() binding: matchKeySpec's
              // shifted-letter branch (uppercase sequence OR name+shift) only
              // fires for lowercase specs — an uppercase char silently loses
              // the kitty-protocol name+shift reporting mode.
              matchKeySpec({ char: "l", shift: true }, key) ||
              matchKeySpec({ char: "d", shift: true }, key)
            ) {
              const ids = filterThemeIds(modal.filter);
              const id = ids[clampIndex(modal.selectedIndex, ids.length)];
              if (id) {
                settingsSetAutoTarget(
                  matchKeySpec({ char: "l", shift: true }, key) ? "light" : "dark",
                  id,
                );
              }
            } else if (key.sequence === "/") {
              update(() => ({ filterEditing: true }));
            } else if (isEscapeKey(key) && modal.filter !== "") {
              // First esc clears a kept filter; the next one closes.
              update((current) => refilter(current, ""));
            } else if (
              isEscapeKey(key) ||
              isQuitKey(key) ||
              matchesBindingId("global.settings", key) ||
              matchesBindingId("global.quit", key)
            ) {
              closeModal(); // an uncommitted preview dies with the modal
            }
            return;
          }

          const rowCount = settingsRowCount(modal);
          const moveRow = (delta: number) =>
            update((current) => ({
              selectedIndex: clampIndex(current.selectedIndex + delta, rowCount),
            }));
          if (matchesBindingId("list.down", key)) {
            moveRow(1);
          } else if (matchesBindingId("list.up", key)) {
            moveRow(-1);
          } else if (matchesBindingId("list.first", key)) {
            update(() => ({ selectedIndex: 0 }));
          } else if (matchesBindingId("list.last", key)) {
            update(() => ({ selectedIndex: Math.max(0, rowCount - 1) }));
          } else if (
            modal.tab === "options" &&
            SETTINGS_PREV.some((spec) => matchKeySpec(spec, key))
          ) {
            settings.cycle(modal.selectedIndex, -1);
          } else if (
            modal.tab === "options" &&
            SETTINGS_NEXT.some((spec) => matchKeySpec(spec, key))
          ) {
            settings.cycle(modal.selectedIndex, 1);
          } else if (modal.tab === "keys" && isEnterKey(key)) {
            // No-op on an empty filtered list: recording would be invisible
            // (the capture indicator lives on the selected row).
            if (settingsRowCount(modal) > 0) {
              update(() => ({ recording: true }));
            }
          } else if (modal.tab === "keys" && matchKeySpec({ char: "d" }, key)) {
            const id = selectedKeysRowId(modal);
            if (id) {
              disableBinding(id);
            }
          } else if (modal.tab === "keys" && matchKeySpec({ char: "u" }, key)) {
            const id = selectedKeysRowId(modal);
            if (id) {
              resetBinding(id);
            }
          } else if (modal.tab === "keys" && key.sequence === "/") {
            update(() => ({ filterEditing: true }));
          } else if (modal.tab === "keys" && isEscapeKey(key) && modal.filter !== "") {
            // First esc clears a kept filter; the next one closes.
            update((current) => refilter(current, ""));
          } else if (
            isEscapeKey(key) ||
            isQuitKey(key) ||
            matchesBindingId("global.settings", key) ||
            matchesBindingId("global.quit", key)
          ) {
            closeModal();
          }
          return;
        }
        case "help": {
          // The reference outgrows short terminals; j/k (live bindings, so
          // overrides apply) scroll it.
          const helpScroll = helpScrollRef.current;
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
        case "input":
        case "tag":
          // The focused textarea/input owns every key; esc/submit are inline.
          // Escape ALSO closes here: when healthy this doubles the component's
          // own esc-cancel (closeModal is idempotent), but when the modal has
          // CRASHED into the boundary fallback its inline handlers are gone —
          // the gate is the only layer left that can free the keyboard.
          if (isEscapeKey(key)) {
            closeModal();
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
            closeModal();
          }
          return;
        }
        case "grep": {
          // ARROWS only for nav (printables belong to the focused input),
          // stamped mirror, enter reveals the hit's FILE (line jump is a
          // recorded follow-up), esc closes.
          const mirror = grepHitsRef.current;
          if (mirror.query !== gateModal.query) {
            return;
          }
          const moveGrep = (delta: number) =>
            applyModal((current) =>
              current?.kind === "grep"
                ? {
                    ...current,
                    selectedIndex: clampIndex(current.selectedIndex + delta, mirror.hits.length),
                  }
                : current,
            );
          if (key.name === "down") {
            moveGrep(1);
          } else if (key.name === "up") {
            moveGrep(-1);
          } else if (isEnterKey(key)) {
            const hit = mirror.hits[clampIndex(gateModal.selectedIndex, mirror.hits.length)];
            if (hit !== undefined) {
              closeModal();
              revealInExplorer(hit.path);
            }
          } else if (isEscapeKey(key)) {
            closeModal();
          }
          return;
        }
        case "menu": {
          // A loading menuFromCommand: only esc is live. No nav — moveMenu would
          // re-spread the modal object and defeat the load's identity guard.
          if (gateModal.disabled) {
            if (isEscapeKey(key) || isQuitKey(key) || matchesBindingId("global.quit", key)) {
              closeModal();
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
            closeModal();
          }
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
      inConflict,
      filterEditing: filterEditing !== null,
      cmdlogFocused,
      patchPicker: patchCtl.picker !== null,
      patchEdit: patchCtl.edit !== null,
    })) {
      // Custom commands in this context are checked FIRST, so a user's config
      // key deliberately shadows a built-in in that same panel (lazygit-like).
      for (const cmd of customCommands) {
        if (cmd.context === context && cmd.keys.some((spec) => matchKeySpec(spec, key))) {
          try {
            runCustomCommand(cmd);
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

  if (terminal.width < MIN_TERMINAL_WIDTH || terminal.height < MIN_TERMINAL_HEIGHT) {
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

  // The floor keeps panel chrome (badges, filter rows) intact on small
  // terminals; the configured fraction otherwise wins — no upper cap, the
  // setting would silently lie on wide terminals.
  const sidebarWidth = Math.max(30, Math.floor(terminal.width * settings.sidebarWidth.value));
  const mainWidth = terminal.width - sidebarWidth - 1;
  // Derived, not an effect: appears whenever the last status parse dropped
  // records (files may be missing from the sidebar) and clears on the next
  // clean refresh.
  const parseWarning =
    status && status.droppedRecords > 0
      ? `⚠ ${status.droppedRecords} unreadable status record${status.droppedRecords === 1 ? "" : "s"} — some files may be missing`
      : (watchWarning ?? undefined);
  const diffLayout =
    diffLayoutMode === "auto"
      ? mainWidth - 2 >= SPLIT_LAYOUT_MIN_WIDTH
        ? "split"
        : "stack"
      : diffLayoutMode;
  // Hints come from the same table + context chain that dispatches keys, so the
  // footer always describes exactly what the keys do right now. Memoized on
  // exactly the chain's inputs: staging cursor moves and data refreshes
  // re-render App but never change which hints apply.
  const stagingOpen = staging.staging !== null;
  const filterOpen = filterEditing !== null;
  const patchPickerOpen = patchCtl.picker !== null;
  const patchEditOpen = patchCtl.edit !== null;
  const activeHints = useMemo(() => {
    const chain = contextChain({
      staging: stagingOpen,
      resolve: resolveCtl.resolve !== null,
      plan: planCtl.plan !== null,
      focus,
      mainIsLog,
      inConflict,
      filterEditing: filterOpen,
      cmdlogFocused,
      patchPicker: patchPickerOpen,
      patchEdit: patchEditOpen,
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
    focus,
    mainIsLog,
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

  // Which sidebar renders: the explorer swaps in WHOLESALE (VS Code's
  // activity-bar model). Focusing the main pane keeps whichever sidebar the
  // content came from; jumping to any git panel swaps back.
  const sidebarGroup =
    focus === "explorer" || (focus === "main" && contentSource === "explorer") ? "explorer" : "git";
  // Live inputs for the watcher's ignored-channel gate (see onIgnoredPaths).
  ignoredGateRef.current = {
    on: settings.explorerIgnored.value && sidebarGroup === "explorer" && !explorerRev,
    childDirs: new Set(ignoredChildren.keys()),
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
  // Swapping sidebar groups renders a DIFFERENT subtree — a crash in one
  // must retry when the user switches to the other, not wait for a refresh.
  const sidebarResetKey = useMemo(
    () => ({ items: visibleItems, group: sidebarGroup }),
    [visibleItems, sidebarGroup],
  );

  return (
    <box
      style={{
        width: "100%",
        height: "100%",
        flexDirection: "column",
        backgroundColor: theme.background,
      }}
    >
      <box style={{ flexGrow: 1, flexBasis: 0, width: "100%", flexDirection: "row" }}>
        <box style={{ width: sidebarWidth, height: "100%", flexDirection: "column" }}>
          {/* One boundary for the whole sidebar: the five panels share the
              registry-driven ListPanel, so crashes are near-certain to be
              correlated; resetKey changes on every data refresh or filter
              edit, so r retries. */}
          <PaneErrorBoundary
            label="Sidebar"
            theme={theme}
            width={sidebarWidth}
            resetKey={sidebarResetKey}
          >
            {sidebarGroup === "explorer" ? (
              <ExplorerPanel
                focused={focus === "explorer"}
                hotkey={panelHotkey("explorer")}
                items={visibleItems.explorer}
                selectedIndex={selection.explorer}
                filterQuery={panelFilters.explorer}
                filterEditing={filterEditing === "explorer"}
                range={rangeOf("explorer")}
                onFilterInput={filterInputHandlers.explorer}
                statsByPath={explorerStats}
                title={explorerRev ? `Explorer @ ${explorerRev.label}` : undefined}
                loading={explorerRev !== null && activeRevListing === null}
                theme={theme}
                width={sidebarWidth}
                onFocus={panelCallbacks.explorer.onFocus}
                onSelect={explorerRowClick}
              />
            ) : (
              <>
                <StatusPanel
                  activity={activity}
                  rebaseStop={rebaseStop}
                  counts={counts}
                  focused={focus === "status"}
                  hotkey={panelHotkey("status")}
                  status={status}
                  theme={theme}
                  width={sidebarWidth}
                  onFocus={panelCallbacks.status.onFocus}
                />
                {activeTabOf("files") === "worktrees" ? (
                  <WorktreesPanel
                    focused={focus === "worktrees"}
                    hotkey={panelHotkey("worktrees")}
                    tabs={filesSlotTabs}
                    items={visibleItems.worktrees}
                    selectedIndex={selection.worktrees}
                    filterQuery={panelFilters.worktrees}
                    filterEditing={filterEditing === "worktrees"}
                    range={rangeOf("worktrees")}
                    onFilterInput={filterInputHandlers.worktrees}
                    theme={theme}
                    width={sidebarWidth}
                    onFocus={panelCallbacks.worktrees.onFocus}
                    onSelect={panelCallbacks.worktrees.onSelect}
                  />
                ) : (
                  <FilesPanel
                    focused={focus === "files"}
                    hotkey={panelHotkey("files")}
                    tabs={filesSlotTabs}
                    items={visibleItems.files}
                    selectedIndex={selection.files}
                    filterQuery={panelFilters.files}
                    filterEditing={filterEditing === "files"}
                    range={rangeOf("files")}
                    onFilterInput={filterInputHandlers.files}
                    status={status}
                    theme={theme}
                    width={sidebarWidth}
                    onFocus={panelCallbacks.files.onFocus}
                    onSelect={filesRowClick}
                  />
                )}
                {activeTabOf("branches") === "remotes" ? (
                  <RemotesPanel
                    focused={focus === "remotes"}
                    hotkey={panelHotkey("remotes")}
                    tabs={branchSlotTabs}
                    items={visibleItems.remotes}
                    selectedIndex={selection.remotes}
                    filterQuery={panelFilters.remotes}
                    filterEditing={filterEditing === "remotes"}
                    range={rangeOf("remotes")}
                    onFilterInput={filterInputHandlers.remotes}
                    theme={theme}
                    width={sidebarWidth}
                    onFocus={panelCallbacks.remotes.onFocus}
                    onSelect={remotesRowClick}
                  />
                ) : activeTabOf("branches") === "tags" ? (
                  <TagsPanel
                    focused={focus === "tags"}
                    hotkey={panelHotkey("tags")}
                    tabs={branchSlotTabs}
                    items={visibleItems.tags}
                    selectedIndex={selection.tags}
                    filterQuery={panelFilters.tags}
                    filterEditing={filterEditing === "tags"}
                    range={rangeOf("tags")}
                    onFilterInput={filterInputHandlers.tags}
                    theme={theme}
                    width={sidebarWidth}
                    onFocus={panelCallbacks.tags.onFocus}
                    onSelect={panelCallbacks.tags.onSelect}
                  />
                ) : (
                  <BranchesPanel
                    focused={focus === "branches"}
                    hotkey={panelHotkey("branches")}
                    tabs={branchSlotTabs}
                    items={visibleItems.branches}
                    selectedIndex={selection.branches}
                    filterQuery={panelFilters.branches}
                    filterEditing={filterEditing === "branches"}
                    range={rangeOf("branches")}
                    onFilterInput={filterInputHandlers.branches}
                    worktrees={worktrees}
                    theme={theme}
                    width={sidebarWidth}
                    onFocus={panelCallbacks.branches.onFocus}
                    onSelect={panelCallbacks.branches.onSelect}
                  />
                )}
                <CommitsPanel
                  focused={focus === "commits"}
                  hotkey={panelHotkey("commits")}
                  title={
                    patchCtl.builder && patchCtl.isActive()
                      ? `Commits \u00b7 patch @ ${patchCtl.builder.shortHash}`
                      : undefined
                  }
                  items={visibleItems.commits}
                  selectedIndex={selection.commits}
                  filterQuery={panelFilters.commits}
                  filterEditing={filterEditing === "commits"}
                  range={rangeOf("commits")}
                  onFilterInput={filterInputHandlers.commits}
                  graphEnabled={settings.commitGraph.value}
                  theme={theme}
                  width={sidebarWidth}
                  onFocus={panelCallbacks.commits.onFocus}
                  onSelect={panelCallbacks.commits.onSelect}
                />
                <StashPanel
                  focused={focus === "stash"}
                  hotkey={panelHotkey("stash")}
                  items={visibleItems.stash}
                  selectedIndex={selection.stash}
                  filterQuery={panelFilters.stash}
                  filterEditing={filterEditing === "stash"}
                  range={rangeOf("stash")}
                  onFilterInput={filterInputHandlers.stash}
                  theme={theme}
                  width={sidebarWidth}
                  onFocus={panelCallbacks.stash.onFocus}
                  onSelect={panelCallbacks.stash.onSelect}
                />
              </>
            )}
          </PaneErrorBoundary>
        </box>

        <box style={{ width: 1, height: "100%", backgroundColor: theme.background }} />

        {/* One boundary for the whole main slot: staging state and content
            identity both change on every user action, so any keypress that
            reloads data (r, esc) naturally retries a crashed pane. */}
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
          ) : mainContent.kind === "log" ? (
            <LogPane
              commits={mainContent.commits}
              cursor={logCursor}
              focused={focus === "main"}
              scrollRef={mainScrollRef}
              theme={theme}
              title={mainContent.title}
              width={mainWidth}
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
              theme={theme}
              width={mainWidth}
              onFocus={focusMain}
            />
          )}
        </PaneErrorBoundary>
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

      {/* Modals share one boundary: a crashed modal falls back to a plain box
          (ModalFrame's overlay positioning is inside the crashed subtree), and
          the keyboard gate still closes it — closing clears resetKey. */}
      <PaneErrorBoundary
        label="Modal"
        theme={theme}
        width={terminal.width}
        resetKey={activeModal}
        compact={true}
      >
        {activeModal?.kind === "settings" ? (
          <SettingsModal
            tab={activeModal.tab}
            selectedIndex={activeModal.selectedIndex}
            filter={activeModal.filter}
            filterEditing={activeModal.filterEditing}
            recording={activeModal.recording}
            optionsRows={settings.optionsRows}
            keysRows={settings.keysRows}
            activeThemeId={settings.themeSelection.value}
            autoLight={settings.themeAuto.value.light}
            autoDark={settings.themeAuto.value.dark}
            terminalHeight={terminal.height}
            terminalWidth={terminal.width}
            theme={theme}
            onClose={closeModal}
            onSelectTab={settingsSelectTab}
            onRowClick={settingsRowClick}
            onScroll={settingsScroll}
            onEditConfig={() => void editConfigInEditor()}
          />
        ) : null}

        {activeModal?.kind === "help" ? (
          <HelpModal
            scrollRef={helpScrollRef}
            terminalHeight={terminal.height}
            terminalWidth={terminal.width}
            theme={theme}
            customCommands={customCommands}
            onClose={closeModal}
          />
        ) : null}

        {activeModal?.kind === "confirm" ? (
          <ConfirmModal
            title={activeModal.title}
            message={activeModal.message}
            terminalHeight={terminal.height}
            terminalWidth={terminal.width}
            theme={theme}
            onCancel={closeModal}
          />
        ) : null}

        {activeModal?.kind === "input" ? (
          <InputModal
            // Remount per OPEN (see modalSeqRef): chained inputs must not
            // inherit the previous modal's text.
            key={modalSeqRef.current}
            title={activeModal.title}
            placeholder={activeModal.placeholder}
            initialValue={activeModal.initial}
            allowEmpty={activeModal.allowEmpty}
            terminalHeight={terminal.height}
            terminalWidth={terminal.width}
            theme={theme}
            onCancel={closeModal}
            onSubmit={(value) => void activeModal.onSubmit(value)}
          />
        ) : null}

        {activeModal?.kind === "grep" ? (
          <GrepModal
            query={activeModal.query}
            hits={grepHits}
            selectedIndex={clampIndex(activeModal.selectedIndex, grepHits.length)}
            scanning={
              activeSearchClient(repo.root) !== null && !scannedRootsRef.current.has(repo.root)
            }
            degraded={activeSearchClient(repo.root) === null}
            terminalHeight={terminal.height}
            terminalWidth={terminal.width}
            theme={theme}
            onCancel={closeModal}
            onInput={(value) =>
              applyModal((current) =>
                current?.kind === "grep" ? { ...current, query: value, selectedIndex: 0 } : current,
              )
            }
            onPick={(index) => {
              const hit = grepHitsRef.current.hits[index];
              if (hit !== undefined) {
                closeModal();
                revealInExplorer(hit.path);
              }
            }}
          />
        ) : null}

        {activeModal?.kind === "menu" ? (
          <MenuModal
            title={activeModal.title}
            items={activeModal.items}
            selectedIndex={activeModal.selectedIndex}
            terminalHeight={terminal.height}
            terminalWidth={terminal.width}
            theme={theme}
            onCancel={closeModal}
            onPick={activeModal.onPick}
          />
        ) : null}

        {activeModal?.kind === "tag" ? (
          <TagModal
            key={modalSeqRef.current} // same remount rule as InputModal
            title={activeModal.title}
            terminalHeight={terminal.height}
            terminalWidth={terminal.width}
            theme={theme}
            onCancel={closeModal}
            onSubmit={(name, message) => void activeModal.onSubmit(name, message)}
          />
        ) : null}

        {activeModal?.kind === "commit" ? (
          <CommitModal
            key={modalSeqRef.current} // same remount rule as InputModal
            title={
              activeModal.mode === "amend"
                ? "Amend last commit"
                : activeModal.mode === "reword"
                  ? `Reword ${activeModal.sha?.slice(0, 7) ?? ""}`
                  : `Commit ${stagedCount} staged file${stagedCount === 1 ? "" : "s"}${
                      activeModal.skipHooks ? " — hooks skipped" : ""
                    }`
            }
            ctaLabel={COMMIT_KIND_META[activeModal.mode].cta}
            initialMessage={activeModal.initial}
            terminalHeight={terminal.height}
            terminalWidth={terminal.width}
            theme={theme}
            onCancel={closeModal}
            onSubmit={(message) =>
              activeModal.onCapture
                ? activeModal.onCapture(message)
                : void commitCtl.submitCommit(
                    activeModal.mode,
                    activeModal.sha,
                    message,
                    activeModal.skipHooks,
                  )
            }
          />
        ) : null}
      </PaneErrorBoundary>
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
