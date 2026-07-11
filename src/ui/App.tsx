import type { KeyEvent, ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadBranches } from "../core/branches";
import { loadCommits } from "../core/commits";
import { GitError } from "../core/gitRunner";
import { abortOperation, canContinueOperation, continueOperation } from "../core/mutations";
import { readRepoActivity } from "../core/repo";
import { loadStashes } from "../core/stash";
import { loadStatus, sortStatusEntries, statusCounts } from "../core/status";
import type {
  Branch,
  Commit,
  RepoActivity,
  RepoInfo,
  StashEntry,
  StatusModel,
} from "../core/types";
import { watchRepo } from "../core/watcher";
import { clampIndex } from "../lib/list";
import { Footer } from "./components/Footer";
import { HelpModal } from "./components/HelpModal";
import { MainPane, type MainContent } from "./components/MainPane";
import { CommitModal, ConfirmModal, InputModal, MenuModal } from "./components/Modals";
import { StagingPane } from "./components/PatchEditor";
import {
  BranchesPanel,
  CommitsPanel,
  FilesPanel,
  StashPanel,
  StatusPanel,
} from "./components/SidePanels";
import type { ActiveModal, ControllerContext } from "./controllers/context";
import { buildMainContent } from "./controllers/mainContent";
import { useBranchActions, useStashActions } from "./controllers/useBranchActions";
import { COMMIT_KIND_META, useCommitController } from "./controllers/useCommitController";
import { useFileActions } from "./controllers/useFileActions";
import { useHistoryActions } from "./controllers/useHistoryActions";
import { useStagingController } from "./controllers/useStagingController";
import {
  KEY_BINDINGS,
  contextChain,
  footerHints,
  isConfirmNoKey,
  isConfirmYesKey,
  isEnterKey,
  isEscapeKey,
  isHelpKey,
  isQuitKey,
  matchesBindingId,
  matchesKey,
  panelJumpTarget,
  PANEL_ORDER,
  type FocusArea,
  type PanelId,
} from "./keys";
import type { StageTheme } from "./theme";

const MIN_TERMINAL_WIDTH = 70;
const MIN_TERMINAL_HEIGHT = 14;
/** Above this many columns of diff area, render side-by-side like hunk's auto mode. */
const SPLIT_LAYOUT_MIN_WIDTH = 100;
const NOTICE_TIMEOUT_MS = 3000;

interface PanelSelection {
  files: number;
  branches: number;
  commits: number;
  stash: number;
}

/**
 * The app shell. Domain logic lives in src/ui/controllers/*; this component
 * owns state (data, selection, focus, the single modal slot, main-pane
 * content), the keyboard dispatch, and layout. See CLAUDE.md.
 */
export function App({
  repo,
  theme,
  onQuit,
}: {
  repo: RepoInfo;
  theme: StageTheme;
  onQuit: () => void;
}) {
  const terminal = useTerminalDimensions();
  const mainScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const stagingScrollRef = useRef<ScrollBoxRenderable | null>(null);

  // ── data ────────────────────────────────────────────────────────────────────

  const [status, setStatus] = useState<StatusModel | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [commits, setCommits] = useState<Commit[]>([]);
  const [stashes, setStashes] = useState<StashEntry[]>([]);
  const [activity, setActivity] = useState<RepoActivity>("normal");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const bumpRefresh = useCallback(() => setRefreshToken((token) => token + 1), []);

  const [focus, setFocus] = useState<FocusArea>("files");
  const [contentSource, setContentSource] = useState<PanelId>("files");
  const [selection, setSelection] = useState<PanelSelection>({
    files: 0,
    branches: 0,
    commits: 0,
    stash: 0,
  });

  const [mainContent, setMainContent] = useState<MainContent>({
    kind: "empty",
    title: "stage",
    message: "loading repository…",
  });
  /** Cursor inside the branch-log main view (cherry-pick target). */
  const [logCursor, setLogCursor] = useState(0);

  const [activeModal, setActiveModal] = useState<ActiveModal | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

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

  const files = useMemo(() => sortStatusEntries(status?.entries ?? []), [status]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [nextStatus, nextBranches, nextCommits, nextStashes] = await Promise.all([
          loadStatus(repo.root),
          loadBranches(repo.root),
          loadCommits(repo.root),
          loadStashes(repo.root),
        ]);
        if (cancelled) {
          return;
        }
        setStatus(nextStatus);
        setBranches(nextBranches);
        setCommits(nextCommits);
        setStashes(nextStashes);
        setActivity(readRepoActivity(repo.gitDir));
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

  useEffect(() => {
    return watchRepo(repo.root, repo.gitDir, repo.commonDir, bumpRefresh);
  }, [repo.root, repo.gitDir, repo.commonDir, bumpRefresh]);

  // After a refresh reshuffles a list, keep the same item selected (by identity key),
  // not the same row number; fall back to clamping when the item disappeared. The
  // previous lists are snapshotted inside this same effect — a separate every-render
  // snapshot effect would run first on the render where the lists changed and capture
  // post-change data, silently retargeting the selection (and destructive keys).
  const previousListsRef = useRef({ files, branches, commits, stashes });
  useEffect(() => {
    const previous = previousListsRef.current;
    previousListsRef.current = { files, branches, commits, stashes };
    const restore = (index: number, found: number, length: number) =>
      found >= 0 ? found : clampIndex(index, length);
    setSelection((current) => {
      const next = {
        files: restore(
          current.files,
          files.findIndex((entry) => entry.path === previous.files[current.files]?.path),
          files.length,
        ),
        branches: restore(
          current.branches,
          branches.findIndex((branch) => branch.name === previous.branches[current.branches]?.name),
          branches.length,
        ),
        commits: restore(
          current.commits,
          commits.findIndex((commit) => commit.hash === previous.commits[current.commits]?.hash),
          commits.length,
        ),
        stash: restore(
          current.stash,
          stashes.findIndex((stash) => stash.ref === previous.stashes[current.stash]?.ref),
          stashes.length,
        ),
      };
      // Same indices: hand back `current` so React can bail out of the extra
      // render this effect would otherwise add to every refresh.
      return next.files === current.files &&
        next.branches === current.branches &&
        next.commits === current.commits &&
        next.stash === current.stash
        ? current
        : next;
    });
  }, [files, branches, commits, stashes]);

  const selectedFile = files[selection.files];
  const selectedBranch = branches[selection.branches];
  const selectedCommit = commits[selection.commits];
  const selectedStash = stashes[selection.stash];
  const stagedCount = status ? statusCounts(status.entries).staged : 0;

  // ── controller context ──────────────────────────────────────────────────────

  const openModal = (modal: ActiveModal) => setActiveModal(modal);
  const closeModal = () => setActiveModal(null);

  /**
   * Shared interceptor: a conflicted operation is a state, not an error. The
   * .git marker files are the definitive signal — git's stderr wording is
   * localized and version-dependent, so it is never pattern-matched here.
   */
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
  ) => {
    // Overlapping actions (queue-serialized on the git side) must not have an
    // earlier completion overwrite a later action's progress notice.
    const seq = (runActionSeqRef.current += 1);
    const notify = (text: string) => {
      if (runActionSeqRef.current === seq) {
        showNotice(text);
      }
    };
    notify(`${progress}…`);
    try {
      const result = await action();
      // git rebase --autostash exits 0 even when reapplying the stash conflicts;
      // the tree is left with UU files, so a plain success notice would lie.
      if (isAutostashConflictResult(result)) {
        notify("⚠ done, but restoring your uncommitted changes conflicted — fix the UU files");
      } else {
        notify(done);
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
    confirm: (title, message, action) => openModal({ kind: "confirm", title, message, action }),
    openModal,
    closeModal,
  };

  // ── controllers ─────────────────────────────────────────────────────────────

  const staging = useStagingController(ctx, {
    onEnter: () => setFocus("main"),
    onExit: () => setFocus("files"),
    viewportHeight: () => Math.max(1, stagingScrollRef.current?.viewport.height ?? 20),
    themeId: () => theme.id,
  });

  const commitCtl = useCommitController(ctx, {
    stagedCount: () => stagedCount,
    hasCommits: () => commits.length > 0,
    onCommitted: staging.reloadIfOpen,
  });

  const fileActions = useFileActions(ctx, {
    selectedEntry: () => selectedFile,
    files: () => files,
  });

  const branchActions = useBranchActions(ctx, {
    selectedBranch: () => selectedBranch,
    status: () => status,
  });

  const stashActions = useStashActions(ctx, { selectedStash: () => selectedStash });

  const historyActions = useHistoryActions(ctx, {
    selectedCommit: () => selectedCommit,
    activity: () => activity,
    status: () => status,
    openRewordModal: commitCtl.openRewordModal,
  });

  // ── main pane content ───────────────────────────────────────────────────────

  const contentRequestRef = useRef(0);
  useEffect(() => {
    const requestId = (contentRequestRef.current += 1);
    // While the staging editor covers the main pane, rebuilding its content is
    // wasted git spawns; reload once on exit (staging.staging is a dependency).
    if (staging.staging) {
      return;
    }
    void (async () => {
      try {
        const content = await buildMainContent(repo.root, contentSource, {
          files,
          statusLoaded: status !== null,
          selectedFile,
          selectedBranch,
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
    files,
    status === null,
    selectedFile?.path,
    selectedFile?.index,
    selectedFile?.worktree,
    selectedBranch?.name,
    selectedCommit?.hash,
    selectedStash?.ref,
  ]);

  // New context: cursor to top. Same-title reload (watcher refresh of the same
  // branch log): clamp so a shrunken list can't strand the cursor.
  const previousLogTitleRef = useRef<string | null>(null);
  useEffect(() => {
    const isSameTitle = previousLogTitleRef.current === mainContent.title;
    previousLogTitleRef.current = mainContent.title;
    if (!isSameTitle) {
      setLogCursor(0);
    } else if (mainContent.kind === "log") {
      setLogCursor((current) => clampIndex(current, mainContent.commits.length));
    }
  }, [mainContent]);

  // ── focus / navigation ──────────────────────────────────────────────────────

  const focusPanel = useCallback((panel: PanelId) => {
    setFocus(panel);
    setContentSource(panel);
  }, []);

  const focusMain = useCallback(() => setFocus("main"), []);

  // The keyboard treats staging as an isolated mode; mouse handlers must too,
  // or a stray click mid-hunk-edit desyncs focus/contentSource under the editor.
  const stagingOpenRef = useRef(false);
  useEffect(() => {
    stagingOpenRef.current = staging.staging !== null;
  }, [staging.staging]);

  // Stable per-panel callbacks: the memoized side panels only skip re-renders
  // while their props (including these handlers) keep identity across renders.
  const panelCallbacks = useMemo(() => {
    const make = (panel: PanelId, key: keyof PanelSelection | null) => ({
      onFocus: () => {
        if (!stagingOpenRef.current) {
          focusPanel(panel);
        }
      },
      onSelect: (index: number) => {
        if (stagingOpenRef.current) {
          return;
        }
        focusPanel(panel);
        if (key) {
          setSelection((current) => ({ ...current, [key]: index }));
        }
      },
    });
    return {
      status: make("status", null),
      files: make("files", "files"),
      branches: make("branches", "branches"),
      commits: make("commits", "commits"),
      stash: make("stash", "stash"),
    };
  }, [focusPanel]);

  const cyclePanel = (direction: 1 | -1) => {
    const current: PanelId = focus === "main" ? contentSource : focus;
    const index = PANEL_ORDER.indexOf(current);
    const next = PANEL_ORDER[(index + direction + PANEL_ORDER.length) % PANEL_ORDER.length]!;
    focusPanel(next);
  };

  const listLengthFor = (panel: PanelId) =>
    panel === "files"
      ? files.length
      : panel === "branches"
        ? branches.length
        : panel === "commits"
          ? commits.length
          : panel === "stash"
            ? stashes.length
            : 0;

  const moveSelection = (panel: PanelId, move: number | "first" | "last") => {
    const length = listLengthFor(panel);
    if (length === 0 || panel === "status") {
      return;
    }
    setSelection((current) => {
      const key = panel as keyof PanelSelection;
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

  const moveLogCursor = (target: number) => {
    if (mainContent.kind === "log") {
      setLogCursor(clampIndex(target, mainContent.commits.length));
    }
  };

  const mainScrollBy = (rows: number) => mainScrollRef.current?.scrollBy(rows);
  const mainPage = () => Math.max(1, (mainScrollRef.current?.viewport.height ?? 21) - 1);

  const bindingHandlers: Record<string, (key: KeyEvent) => void> = {
    ...staging.handlers,
    ...fileActions.handlers,
    ...branchActions.handlers,
    ...stashActions.handlers,
    ...historyActions.handlers,

    // Cross-domain wiring the shell owns.
    "staging.commit": () => void commitCtl.openCommitModal(false),
    "files.editHunks": () => {
      if (selectedFile) {
        void staging.enterStaging(selectedFile);
      }
    },
    "log.pick": () => {
      if (mainContent.kind === "log") {
        const target = mainContent.commits[logCursor];
        if (target) {
          historyActions.cherryPickCommit(target, status?.branch.head ?? "HEAD");
        }
      }
    },

    "op.continue": () => continueCurrentOperation(),
    "op.abort": () => abortCurrentOperation(),

    "log.down": () => moveLogCursor(logCursor + 1),
    "log.up": () => moveLogCursor(logCursor - 1),
    "log.first": () => moveLogCursor(0),
    "log.last": () => mainContent.kind === "log" && moveLogCursor(mainContent.commits.length - 1),
    "log.back": () => setFocus(contentSource),

    "main.back": () => setFocus(contentSource),
    "main.down": () => mainScrollBy(2),
    "main.up": () => mainScrollBy(-2),
    "main.halfDown": () => mainScrollBy(Math.ceil(mainPage() / 2)),
    "main.halfUp": () => mainScrollBy(-Math.ceil(mainPage() / 2)),
    "main.pageDown": () => mainScrollBy(mainPage()),
    "main.pageUp": () => mainScrollBy(-mainPage()),
    "main.first": () => mainScrollRef.current?.scrollTo(0),
    "main.last": () => mainScrollRef.current?.scrollTo(mainScrollRef.current.scrollHeight),

    "list.down": () => focus !== "main" && moveSelection(focus, 1),
    "list.up": () => focus !== "main" && moveSelection(focus, -1),
    "list.first": () => focus !== "main" && moveSelection(focus, "first"),
    "list.last": () => focus !== "main" && moveSelection(focus, "last"),
    "list.open": () => {
      setLogCursor(0);
      setFocus("main");
    },

    "global.commit": () => void commitCtl.openCommitModal(false),
    "global.amend": () => void commitCtl.openCommitModal(true),
    "global.jump": (key) => {
      const target = panelJumpTarget(key);
      if (target) {
        focusPanel(target);
      }
    },
    "global.nextPanel": () => cyclePanel(1),
    "global.prevPanel": () => cyclePanel(-1),
    "global.refresh": () => bumpRefresh(),
    "global.help": () => openModal({ kind: "help" }),
    "global.quit": () => onQuit(),
  };

  useKeyboard((key) => {
    if (key.eventType === "release") {
      return;
    }

    // One modal gate: the active modal owns the keyboard.
    if (activeModal) {
      switch (activeModal.kind) {
        case "help":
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
        case "commit":
        case "input":
          // The focused textarea/input owns every key; esc/submit are inline.
          return;
        case "confirm": {
          if (isConfirmYesKey(key)) {
            const pending = activeModal;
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
        case "menu": {
          const moveMenu = (delta: number) =>
            setActiveModal((current) =>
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
            activeModal.onPick(activeModal.selectedIndex);
          } else if (isEscapeKey(key) || isQuitKey(key) || matchesBindingId("global.quit", key)) {
            closeModal();
          }
          return;
        }
      }
    }

    for (const context of contextChain({
      staging: staging.staging !== null,
      focus,
      mainIsLog,
      inConflict,
    })) {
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

  const sidebarWidth = Math.min(44, Math.max(30, Math.floor(terminal.width * 0.3)));
  const mainWidth = terminal.width - sidebarWidth - 1;
  const diffLayout = mainWidth - 2 >= SPLIT_LAYOUT_MIN_WIDTH ? "split" : "stack";
  // Hints come from the same table + context chain that dispatches keys, so the
  // footer always describes exactly what the keys do right now. Memoized on
  // the four chain inputs: staging cursor moves and data refreshes re-render
  // App but never change which hints apply.
  const stagingOpen = staging.staging !== null;
  const activeHints = useMemo(
    () => footerHints(contextChain({ staging: stagingOpen, focus, mainIsLog, inConflict })),
    [stagingOpen, focus, mainIsLog, inConflict],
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
          <StatusPanel
            activity={activity}
            focused={focus === "status"}
            status={status}
            theme={theme}
            width={sidebarWidth}
            onFocus={panelCallbacks.status.onFocus}
          />
          <FilesPanel
            focused={focus === "files"}
            items={files}
            selectedIndex={selection.files}
            status={status}
            theme={theme}
            width={sidebarWidth}
            onFocus={panelCallbacks.files.onFocus}
            onSelect={panelCallbacks.files.onSelect}
          />
          <BranchesPanel
            focused={focus === "branches"}
            items={branches}
            selectedIndex={selection.branches}
            theme={theme}
            width={sidebarWidth}
            onFocus={panelCallbacks.branches.onFocus}
            onSelect={panelCallbacks.branches.onSelect}
          />
          <CommitsPanel
            focused={focus === "commits"}
            items={commits}
            selectedIndex={selection.commits}
            theme={theme}
            width={sidebarWidth}
            onFocus={panelCallbacks.commits.onFocus}
            onSelect={panelCallbacks.commits.onSelect}
          />
          <StashPanel
            focused={focus === "stash"}
            items={stashes}
            selectedIndex={selection.stash}
            theme={theme}
            width={sidebarWidth}
            onFocus={panelCallbacks.stash.onFocus}
            onSelect={panelCallbacks.stash.onSelect}
          />
        </box>

        <box style={{ width: 1, height: "100%", backgroundColor: theme.background }} />

        {staging.staging ? (
          <StagingPane
            cursor={staging.staging.cursor}
            anchor={staging.staging.anchor}
            path={staging.staging.path}
            rows={staging.staging.rows}
            tokens={staging.staging.tokens}
            scrollRef={stagingScrollRef}
            side={staging.staging.side}
            theme={theme}
            width={mainWidth}
          />
        ) : (
          <MainPane
            content={mainContent}
            diffLayout={diffLayout}
            focused={focus === "main"}
            logCursor={logCursor}
            scrollRef={mainScrollRef}
            theme={theme}
            width={mainWidth}
            onFocus={focusMain}
          />
        )}
      </box>

      <Footer
        hints={activeHints}
        notice={notice ?? (loadError ? `git error: ${loadError}` : undefined)}
        theme={theme}
        width={terminal.width}
      />

      {activeModal?.kind === "help" ? (
        <HelpModal
          terminalHeight={terminal.height}
          terminalWidth={terminal.width}
          theme={theme}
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

      {activeModal?.kind === "commit" ? (
        <CommitModal
          title={
            activeModal.mode === "amend"
              ? "Amend last commit"
              : activeModal.mode === "reword"
                ? `Reword ${activeModal.sha?.slice(0, 7) ?? ""}`
                : `Commit ${stagedCount} staged file${stagedCount === 1 ? "" : "s"}`
          }
          ctaLabel={COMMIT_KIND_META[activeModal.mode].cta}
          initialMessage={activeModal.initial}
          terminalHeight={terminal.height}
          terminalWidth={terminal.width}
          theme={theme}
          onCancel={closeModal}
          onSubmit={(message) =>
            void commitCtl.submitCommit(activeModal.mode, activeModal.sha, message)
          }
        />
      ) : null}
    </box>
  );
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
