import path from "node:path";
import { PANEL_DEFS } from "../panels";
import { fileLabelParts, toInternalDiffFile, type HunkDiffFile } from "../../hunkdiff/opentui";
import { readBlobAt, readWorktreeFile } from "../../core/blob";
import { isGitAbortError } from "../../core/gitRunner";
import { loadCommitDetails, loadCommits, objectExists } from "../../core/commits";
import {
  FULL_DIFF_VIEW_LINES,
  FULL_FILE_CONTEXT,
  fileContentToDiffFiles,
  loadDiffBetween,
  loadFullContextFileDiff,
  loadRevSliceDiff,
  loadCommitPatch,
  loadConflictedFileDiff,
  loadFullStagedDiff,
  loadFullUnstagedDiff,
  loadStagedFileDiff,
  loadStashPatch,
  loadUnstagedFileDiff,
  loadUntrackedFileDiff,
  newDiffViewBudget,
  viewTruncation,
  diffIgnoresWhitespace,
  renameThresholdValue,
  type DiffViewTruncation,
} from "../../core/diffs";
import type {
  Branch,
  Commit,
  CommitDetails,
  StashEntry,
  StatusEntry,
  Submodule,
  Tag,
  Worktree,
} from "../../core/types";
import { sanitizeLine } from "../../lib/text";
import { remoteBranchFullName, type RemoteRow } from "../lib/remoteRows";
import type { ReflogRow } from "../lib/reflogRows";
import type { PanelId } from "../keys";

/** One labeled group of diff files (e.g. "Unstaged changes" vs "Staged changes"). */
export interface DiffSection {
  label?: string;
  files: HunkDiffFile[];
}

/** One reference hit in the references results list: a repo-relative path, a
 *  1-based line + 0-based UTF-16 character, and the code at that line (context
 *  for the grouped display). */
export interface RefHit {
  path: string;
  line: number;
  character: number;
  text: string;
}

/**
 * Everything the main-pane slot can display, driven by the focused side panel.
 * The log variant renders in LogPane (it carries a cursor); the rest in MainPane.
 */
export type MainContent =
  | { kind: "empty"; title: string; message: string }
  | {
      kind: "diff";
      /** Scroll the view to (and center) this 1-based new-side line. */
      focusLine?: number;
      /** The search query whose match sits on focusLine (keyword painting). */
      focusQuery?: string;
      title: string;
      sections: DiffSection[];
      truncation?: DiffViewTruncation;
      /** The title already NAMES the single file every section shows (state
       *  suffix and rename arrow folded in by fileTitle). MainPane drops the
       *  in-stream file headers for it: they would repeat the pane header's
       *  path and stats verbatim, and the pane header sits outside the
       *  scrollbox, so nothing is lost when the view scrolls. Only set it
       *  where EVERY section holds exactly that one file. */
      pathTitled?: true;
      /** File view presentation: forces stack layout, hides diff chrome
       *  (hunk/file headers), single gutter. "hints" additionally hides
       *  deletion rows behind gutter decorations (VS Code editor style). */
      fileView?: "hints" | "inplace";
      /** One informational banner row (e.g. "deleted — showing HEAD"). */
      note?: string;
    }
  | {
      kind: "commit";
      title: string;
      details: CommitDetails;
      files: HunkDiffFile[];
      truncation?: DiffViewTruncation;
    }
  | { kind: "log"; title: string; commits: Commit[] }
  // Produced IMPERATIVELY by useCodeNav (not a panel selection) and NEVER
  // cached: renders in ReferencesPane with its own cursor, like log.
  | { kind: "references"; title: string; symbol: string; hits: RefHit[] };

/** Cap synthesized untracked-file patches in the whole-tree overview. */
const MAX_UNTRACKED_OVERVIEW_FILES = 50;

/**
 * Title + header suppression for a would-be `pathTitled` view, decided
 * TOGETHER: the headers may only go away when one title can stand in for
 * every one of them, so the two answers must come from the same test.
 *
 * The title is whatever the file header would have said — the renderer's own
 * fileLabelParts, so it cannot drift from the header it replaces: a rename
 * arrow (`old -> new`) or a state suffix (`(untracked)`, `(new)`,
 * `(deleted)`). It is the label of EVERY section's copy of the file, and both
 * ways that can fail keep the headers instead of dropping what they carry:
 *
 *  - the sides disagree — a file staged-modified and then deleted in the
 *    worktree labels the index copy plain and the worktree copy `(deleted)`;
 *  - a section holds more than one file — `entry.path` reaches git as a
 *    PATHSPEC, so a name carrying glob magic (`a[bc].txt`, a literal
 *    `[slug]` route) matches its siblings too and the "single file" premise
 *    is simply false.
 */
function titledFile(
  entryPath: string,
  sections: DiffSection[],
): { title: string; pathTitled?: true } {
  const labels = new Set(
    sections.flatMap((section) =>
      section.files.map((file) => {
        const { filename, stateLabel } = fileLabelParts(toInternalDiffFile(file));
        return `${filename}${stateLabel ?? ""}`;
      }),
    ),
  );
  const single = sections.every((section) => section.files.length === 1);
  const label = labels.size === 1 ? [...labels][0] : undefined;
  return single && label !== undefined ? { title: label, pathTitled: true } : { title: entryPath };
}

/**
 * Diffing mode's main-pane view: the two-endpoint diff between the marked
 * ref and the selected terminal. The note line doubles as the mode's
 * persistent indicator (lazygit's magenta "showing git diff" prefix). A bad
 * ref (the typed-ref path) degrades to the error text rather than throwing —
 * the mode stays on so the user can W → exit or pick another ref.
 */
async function buildDiffingContent(
  root: string,
  diffing: { ref: string; label: string; reverse: boolean },
  terminal: DiffTerminal,
  diffContext?: number,
  signal?: AbortSignal,
  budgetLimit?: number,
): Promise<MainContent> {
  // Reverse swaps the endpoints (see loadDiffBetween for why not -R); the
  // title and note show the REAL order git receives so both stay truthful.
  const marked = { ref: diffing.ref, label: diffing.label };
  const [from, to] = diffing.reverse ? [terminal, marked] : [marked, terminal];
  const title = `diffing ${from.label} → ${to.label}`;
  const note = `git diff ${from.ref} ${to.ref} · W options · esc exits`;
  const budget = newDiffViewBudget(budgetLimit);
  try {
    const files = await loadDiffBetween(
      root,
      diffing.ref,
      terminal.ref,
      diffing.reverse,
      budget,
      diffContext,
      signal,
    );
    if (files.length === 0) {
      return { kind: "empty", title, message: `no differences — ${note}` };
    }
    return {
      kind: "diff",
      title,
      note,
      sections: [{ files }],
      truncation: viewTruncation(budget) ?? undefined,
    };
  } catch (error) {
    // An abort must stay an abort — folding it into the empty view would rely
    // on the shell's staleness guard alone to keep it off the screen.
    if (isGitAbortError(error)) {
      throw error;
    }
    const line = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
    return { kind: "empty", title, message: `✗ ${line} — W to change or exit` };
  }
}

export interface MainContentInputs {
  files: StatusEntry[];
  statusLoaded: boolean;
  /** Context lines for view diffs (never the staging editor's patches). */
  diffContext?: number;
  selectedFile?: StatusEntry;
  /** Files panel: the `v` cycle — compact diff, gutter-hints file view, or
   *  changes-in-place file view. File rows only; dirs keep aggregates. */
  filesViewMode?: "diff" | "hints" | "inplace";
  /** Tree mode: a selected DIRECTORY row (its descendant entries). */
  selectedDir?: { path: string; entries: StatusEntry[] };
  /** Explorer panel selection (file rows carry real OR synthetic-clean entries). */
  selectedExplorerFile?: StatusEntry;
  /** The search panel's selected grep hit (preview-at-line). */
  selectedSearchHit?: { path: string; line: number };
  /** The live search query (keyword painting on the focus line). */
  searchQuery?: string;
  selectedExplorerDir?: { path: string; entries: StatusEntry[] };
  /** Explorer default is "hints" (read-only VS Code); v cycles through
   *  changes-in-place and the compact diff. */
  explorerViewMode?: "hints" | "inplace" | "diff";
  /** Explorer revision lens: browse the tree AT this rev. base undefined =
   *  a commit lens (v shows what the commit changed); base "HEAD" = a
   *  branch lens (v shows divergence from the checkout). */
  explorerRev?: { rev: string; label: string; base?: string };
  selectedBranch?: Branch;
  selectedRemoteRow?: RemoteRow;
  selectedTag?: Tag;
  selectedWorktree?: Worktree;
  /** The submodules panel's selected entry (its repo's log in the main pane). */
  selectedSubmodule?: Submodule;
  selectedCommit?: Commit;
  /** The reflog panel's selected entry (commit-diff main pane). */
  selectedReflogEntry?: ReflogRow;
  selectedStash?: StashEntry;
  /** Diffing mode (lazygit's W): while set, every diffable panel selection
   *  renders `git diff <ref> <selected>` instead of its normal view. */
  diffing?: { ref: string; label: string; reverse: boolean };
  /** The full-diff escape hatch: when set, THIS view builds with the
   *  circuit-breaker ceiling (FULL_DIFF_VIEW_LINES) instead of the default
   *  display budget. The shell resets it on any selection/source change, so it
   *  scopes to the one truncated view the user asked to expand. */
  fullBudget?: boolean;
}

/** The row budget one view builds with: the circuit-breaker ceiling when the
 *  full-diff hatch is armed, else the default display budget (newDiffViewBudget
 *  reads MAX_DIFF_VIEW_LINES when passed undefined). */
function budgetLimitFor(inputs: MainContentInputs): number | undefined {
  return inputs.fullBudget ? FULL_DIFF_VIEW_LINES : undefined;
}

/** One thing diffing mode can compare: what git receives + what the user sees. */
export interface DiffTerminal {
  ref: string;
  label: string;
}

/**
 * The focused panel's diffable selection as diff terminals (lazygit's
 * GetDiffTerminals): primary first; a branch with an upstream offers the
 * upstream second (its menu does the same). Empty = the panel/selection has
 * nothing to diff (worktrees, remote HEADER rows, unborn branches, files).
 */
export function diffTerminalsForPanel(source: PanelId, inputs: MainContentInputs): DiffTerminal[] {
  switch (source) {
    case "branches": {
      const branch = inputs.selectedBranch;
      // An unborn branch name is not a rev (no commit yet).
      if (!branch || branch.unborn) {
        return [];
      }
      // Bare name, NOT refs/heads/-qualified: the detached synthetic row's
      // name is a short sha or tag label that refs/heads/ would fail to
      // resolve. Cost: a branch sharing a name with a tag diffs the TAG
      // (git's refs/tags precedence) — rare, git-warned, same in lazygit.
      const terminals: DiffTerminal[] = [{ ref: branch.name, label: branch.name }];
      if (branch.upstream) {
        terminals.push({ ref: branch.upstream, label: branch.upstream });
      }
      return terminals;
    }
    case "commits": {
      const commit = inputs.selectedCommit;
      return commit ? [{ ref: commit.hash, label: commit.shortHash }] : [];
    }
    case "reflog": {
      const entry = inputs.selectedReflogEntry;
      return entry ? [{ ref: entry.sha, label: entry.shortHash }] : [];
    }
    case "tags": {
      const tag = inputs.selectedTag;
      return tag ? [{ ref: tag.name, label: tag.name }] : [];
    }
    case "remotes": {
      const row = inputs.selectedRemoteRow;
      if (!row || row.kind !== "branch") {
        return [];
      }
      // Fully qualified: a LOCAL branch named "origin/main" would win the
      // bare name (same rule as the log/checkout paths).
      return [
        {
          ref: `refs/remotes/${row.branch.remote}/${row.branch.name}`,
          label: remoteBranchFullName(row.branch),
        },
      ];
    }
    case "stash": {
      const stash = inputs.selectedStash;
      return stash ? [{ ref: stash.ref, label: stash.ref }] : [];
    }
    default:
      return [];
  }
}

function formatByteSize(size: number) {
  if (size < 1024) {
    return `${size} B`;
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(0)} KB`;
  }
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** True when the HINTS style would drop every row: no context lines and no
 *  additions survive (a deleted file, or a tracked file emptied to zero —
 *  the latter diffs as type "modified", so checking the type is not enough). */
function hintsWouldRenderNothing(files: HunkDiffFile[]) {
  return (
    files.length > 0 &&
    files.every((file) =>
      file.metadata.hunks.every((hunk) =>
        hunk.hunkContent.every((segment) => segment.type === "change" && segment.additions === 0),
      ),
    )
  );
}

/** ⊖ = the `<<<<<<<` side (renders red), ⊕ = the `>>>>>>>` side (renders
 *  green). The names are verbatim from git's markers; the signs claim no
 *  ownership — words like "current"/"ours" would point at the WRONG branch
 *  during a rebase, where git swaps sides (HEAD = the rebase target).
 *  Labels are file content (a rebased commit's subject): sanitize them. */
function conflictSectionLabel(labels?: { ours: string; theirs: string }) {
  return labels
    ? `Conflicted — ⊖ ${sanitizeLine(labels.ours)} · ⊕ ${sanitizeLine(labels.theirs)}`
    : "Conflicted — resolve markers, then stage";
}

/**
 * The `v` file view: the WHOLE file with its changes rendered in place —
 * the HEAD→worktree diff (staged + unstaged merged) at full-file context,
 * VS Code's inline view. Untracked files show as all-added full content,
 * conflicted files through the full-file conflict lens; a file with no
 * text diff (mode-only change, unborn HEAD) falls back to plain content.
 */
export async function buildFileViewContent(
  root: string,
  entry: StatusEntry,
  style: "hints" | "inplace",
  signal?: AbortSignal,
  budgetLimit?: number,
): Promise<MainContent> {
  const title = `${entry.path} (file)`;
  const budget = newDiffViewBudget(budgetLimit);
  let files: HunkDiffFile[];
  let note: string | undefined;
  let conflictLens: { ours: string; theirs: string } | undefined;
  if (entry.isUnmerged) {
    const conflicted = await loadConflictedFileDiff(root, entry, budget, FULL_FILE_CONTEXT);
    files = conflicted.files;
    conflictLens = conflicted.labels;
  } else if (entry.isUntracked) {
    files = await loadUntrackedFileDiff(root, entry, budget);
  } else {
    files = await loadFullContextFileDiff(root, entry, budget, signal);
  }
  // "Nothing to render" is NOT files.length === 0: a mode-only change (chmod)
  // yields a hunk-less FILE entry. Fall back whenever no entry carries text
  // hunks — except binary, whose hunk-less row is the correct rendering.
  const hasRenderableDiff = files.some(
    (file) => file.metadata.hunks.length > 0 || file.isBinary || file.isUnparseable,
  );
  if (!hasRenderableDiff) {
    // No text diff to show (unborn HEAD, mode-only change): plain content.
    const read = await readWorktreeFile(root, entry.path);
    if (read.kind === "missing") {
      return { kind: "empty", title, message: "file not found" };
    }
    if (read.kind === "binary") {
      return { kind: "empty", title, message: `binary file (${formatByteSize(read.size)})` };
    }
    if (read.kind === "too-large") {
      return {
        kind: "empty",
        title,
        message: `file too large to view (${formatByteSize(read.size)})`,
      };
    }
    if (read.text === "") {
      return { kind: "empty", title, message: "empty file" };
    }
    files = fileContentToDiffFiles(entry.path, read.text, budget);
    // A CLEAN entry (explorer rows for unchanged files) showing content is
    // the expected view — the note is only for changed files whose change
    // has no text diff (chmod) or cannot be resolved (unborn HEAD).
    const isChanged =
      entry.isUntracked || entry.isUnmerged || entry.index !== "." || entry.worktree !== ".";
    note = isChanged ? "no text diff against HEAD — showing file content" : undefined;
  }
  // The deletion IS the content when nothing survives it: force the
  // in-place style instead of hiding every row behind hints. The conflict
  // lens forces in-place too — hints would hide the entire current side.
  const deletionOnly = hintsWouldRenderNothing(files);
  return {
    kind: "diff",
    title,
    fileView: deletionOnly || conflictLens ? "inplace" : style,
    note,
    sections: [{ label: conflictLens ? conflictSectionLabel(conflictLens) : undefined, files }],
    truncation: viewTruncation(budget) ?? undefined,
  };
}

/**
 * A selected directory row: the status view's aggregate, scoped to the dir's
 * descendant entries — same section order (conflicts, unstaged + untracked,
 * staged), same single sequential budget.
 */
async function buildDirContent(
  root: string,
  dir: { path: string; entries: StatusEntry[] },
  diffContext?: number,
  signal?: AbortSignal,
  budgetLimit?: number,
): Promise<MainContent> {
  const title = `${dir.path}/`;
  const budget = newDiffViewBudget(budgetLimit);
  // Conflicts (naturally few) and untracked files (capped) load per entry;
  // tracked changes load as TWO pathspec-scoped bulk spawns — a 400-file
  // directory must not fan out 400 `git diff` processes on every refresh.
  const conflictedLists: HunkDiffFile[][] = [];
  for (const entry of dir.entries.filter((item) => item.isUnmerged)) {
    conflictedLists.push((await loadConflictedFileDiff(root, entry, budget, diffContext)).files);
  }
  const unstagedLists: HunkDiffFile[][] = [
    await loadFullUnstagedDiff(root, budget, diffContext, [`${dir.path}/`], signal),
  ];
  const untrackedEntries = dir.entries
    .filter((entry) => entry.isUntracked)
    .slice(0, MAX_UNTRACKED_OVERVIEW_FILES);
  for (const entry of untrackedEntries) {
    unstagedLists.push(await loadUntrackedFileDiff(root, entry, budget));
  }
  const staged = await loadFullStagedDiff(root, budget, diffContext, [`${dir.path}/`], signal);
  const sections: DiffSection[] = [];
  if (conflictedLists.length > 0) {
    sections.push({
      label: "Conflicts — resolve, then stage",
      files: conflictedLists.flat(),
    });
  }
  const unstagedAll = unstagedLists.flat();
  if (unstagedAll.length > 0) {
    sections.push({ label: "Unstaged changes", files: unstagedAll });
  }
  if (staged.length > 0) {
    sections.push({ label: "Staged changes", files: staged });
  }
  return sections.length > 0
    ? { kind: "diff", title, sections, truncation: viewTruncation(budget) ?? undefined }
    : { kind: "empty", title, message: "no changes to show" };
}

/** The explorer under a revision lens: file content AT the rev by default;
 *  v (or a dir row) shows the rev's diff slice — what the commit changed
 *  there, or how the branch differs from the checkout there. */
async function buildRevLensContent(
  root: string,
  lens: { rev: string; label: string; base?: string },
  inputs: MainContentInputs,
  signal?: AbortSignal,
): Promise<MainContent> {
  const sliceEmptyMessage = lens.base
    ? "this branch carries no changes here"
    : "this commit did not touch this";
  const limit = budgetLimitFor(inputs);
  if (inputs.selectedExplorerDir) {
    const title = `${inputs.selectedExplorerDir.path}/ @ ${lens.label}`;
    const budget = newDiffViewBudget(limit);
    const files = await loadRevSliceDiff(
      root,
      lens.rev,
      lens.base,
      `${inputs.selectedExplorerDir.path}/`,
      budget,
      inputs.diffContext,
      signal,
    );
    return files.length > 0
      ? {
          kind: "diff",
          title,
          sections: [{ files }],
          truncation: viewTruncation(budget) ?? undefined,
        }
      : { kind: "empty", title, message: sliceEmptyMessage };
  }
  const entry = inputs.selectedExplorerFile;
  if (!entry) {
    return { kind: "empty", title: `Explorer @ ${lens.label}`, message: "no files" };
  }
  const title = `${entry.path} @ ${lens.label}`;
  if (inputs.explorerViewMode === "diff") {
    const budget = newDiffViewBudget(limit);
    const files = await loadRevSliceDiff(
      root,
      lens.rev,
      lens.base,
      entry.path,
      budget,
      inputs.diffContext,
      signal,
    );
    if (files.length === 0) {
      return { kind: "empty", title, message: sliceEmptyMessage };
    }
    const sections: DiffSection[] = [{ files }];
    const titled = titledFile(entry.path, sections);
    return {
      kind: "diff",
      // The lens suffix rides along; it does not change WHICH file is named.
      title: `${titled.title} @ ${lens.label}`,
      ...(titled.pathTitled ? { pathTitled: titled.pathTitled } : {}),
      sections,
      truncation: viewTruncation(budget) ?? undefined,
    };
  }
  // Default: the whole file AT the rev with the rev's changes rendered in
  // place — the full-context slice, mirroring the worktree explorer (a
  // plain-content default would make the lens read as a downgrade of the
  // same gesture). Files the rev didn't touch fall through to plain content.
  const sliceBudget = newDiffViewBudget(limit);
  const slice = await loadRevSliceDiff(
    root,
    lens.rev,
    lens.base,
    entry.path,
    sliceBudget,
    FULL_FILE_CONTEXT,
    signal,
  );
  if (slice.some((file) => file.metadata.hunks.length > 0 || file.isBinary || file.isUnparseable)) {
    // Same guard as the worktree file view (defensive — the tree at a rev
    // should rarely select such a file, but consistency is cheap).
    const deletionOnly = hintsWouldRenderNothing(slice);
    return {
      kind: "diff",
      title,
      fileView: deletionOnly || inputs.explorerViewMode === "inplace" ? "inplace" : "hints",
      sections: [{ files: slice }],
      truncation: viewTruncation(sliceBudget) ?? undefined,
    };
  }
  const read = await readBlobAt(root, lens.rev, entry.path);
  if (read.kind === "missing") {
    return { kind: "empty", title, message: "file not found at this revision" };
  }
  if (read.kind === "binary") {
    return { kind: "empty", title, message: `binary file (${formatByteSize(read.size)})` };
  }
  if (read.kind === "too-large") {
    return {
      kind: "empty",
      title,
      message: `file too large to view (${formatByteSize(read.size)})`,
    };
  }
  if (read.text === "") {
    return { kind: "empty", title, message: "empty file" };
  }
  const budget = newDiffViewBudget(limit);
  const files = fileContentToDiffFiles(entry.path, read.text, budget);
  return {
    kind: "diff",
    title,
    fileView: "inplace", // pure content: no deletion rows to hint anyway
    sections: [{ files }],
    truncation: viewTruncation(budget) ?? undefined,
  };
}

/** One entry's compact diff (the files panel's classic view): untracked =
 *  all-added, conflicted = the conflict lens, else unstaged/staged sections. */
async function buildEntryDiffContent(
  root: string,
  entry: StatusEntry,
  diffContext?: number,
  signal?: AbortSignal,
  budgetLimit?: number,
): Promise<MainContent> {
  const budget = newDiffViewBudget(budgetLimit);
  if (entry.isUntracked) {
    const untracked = await loadUntrackedFileDiff(root, entry, budget);
    const sections: DiffSection[] = [{ label: "Untracked", files: untracked }];
    return {
      kind: "diff",
      ...titledFile(entry.path, sections),
      sections,
      truncation: viewTruncation(budget) ?? undefined,
    };
  }
  if (entry.isUnmerged) {
    const conflicted = await loadConflictedFileDiff(root, entry, budget, diffContext);
    const sections: DiffSection[] = [
      { label: conflictSectionLabel(conflicted.labels), files: conflicted.files },
    ];
    return {
      kind: "diff",
      ...titledFile(entry.path, sections),
      sections,
      truncation: viewTruncation(budget) ?? undefined,
    };
  }
  // Sequential in display order: the shared budget must drain
  // deterministically (unstaged section first).
  const unstagedFiles =
    entry.worktree !== "."
      ? await loadUnstagedFileDiff(root, entry, budget, diffContext, signal)
      : [];
  const stagedFiles =
    entry.index !== "." ? await loadStagedFileDiff(root, entry, budget, diffContext, signal) : [];
  const sections: DiffSection[] = [];
  if (unstagedFiles.length > 0) {
    sections.push({ label: "Unstaged changes", files: unstagedFiles });
  }
  if (stagedFiles.length > 0) {
    sections.push({ label: "Staged changes", files: stagedFiles });
  }
  return sections.length > 0
    ? {
        kind: "diff",
        ...titledFile(entry.path, sections),
        sections,
        truncation: viewTruncation(budget) ?? undefined,
      }
    : { kind: "empty", title: entry.path, message: "no changes to show" };
}

/**
 * Build whatever the main pane should show for one side panel's selection.
 * Pure with respect to UI state: the shell owns the effect, its staleness
 * guard, and the resulting setState.
 */
export async function buildMainContent(
  root: string,
  source: PanelId,
  inputs: MainContentInputs,
  signal?: AbortSignal,
): Promise<MainContent> {
  const limit = budgetLimitFor(inputs);
  // Diffing mode wins over every diffable panel's normal view; non-diffable
  // panels (files, explorer, …) keep theirs so the working tree stays
  // readable while the mode is armed.
  if (inputs.diffing) {
    const terminal = diffTerminalsForPanel(source, inputs)[0];
    if (terminal) {
      return buildDiffingContent(root, inputs.diffing, terminal, inputs.diffContext, signal, limit);
    }
  }
  switch (source) {
    case "status": {
      const untrackedEntries = inputs.files
        .filter((entry) => entry.isUntracked)
        .slice(0, MAX_UNTRACKED_OVERVIEW_FILES);
      // One budget for the WHOLE view, drawn down sequentially in display
      // order — parallel draws would make which files survive truncation
      // nondeterministic across refreshes.
      const budget = newDiffViewBudget(limit);
      const conflictedLists: HunkDiffFile[][] = [];
      for (const entry of inputs.files.filter((item) => item.isUnmerged)) {
        conflictedLists.push(
          (await loadConflictedFileDiff(root, entry, budget, inputs.diffContext)).files,
        );
      }
      const unstaged = await loadFullUnstagedDiff(
        root,
        budget,
        inputs.diffContext,
        undefined,
        signal,
      );
      const untrackedLists: HunkDiffFile[][] = [];
      for (const entry of untrackedEntries) {
        untrackedLists.push(await loadUntrackedFileDiff(root, entry, budget));
      }
      const staged = await loadFullStagedDiff(root, budget, inputs.diffContext, undefined, signal);
      const unstagedAll = [...unstaged, ...untrackedLists.flat()];
      const sections: DiffSection[] = [];
      if (conflictedLists.length > 0) {
        sections.push({
          label: "Conflicts — resolve, then stage",
          files: conflictedLists.flat(),
        });
      }
      if (unstagedAll.length > 0) {
        sections.push({ label: "Unstaged changes", files: unstagedAll });
      }
      if (staged.length > 0) {
        sections.push({ label: "Staged changes", files: staged });
      }
      return sections.length > 0
        ? {
            kind: "diff",
            title: "Working tree",
            sections,
            truncation: viewTruncation(budget) ?? undefined,
          }
        : { kind: "empty", title: "Working tree", message: PANEL_DEFS.files.emptyText };
    }

    case "files": {
      if (inputs.selectedDir) {
        return buildDirContent(root, inputs.selectedDir, inputs.diffContext, signal, limit);
      }
      const entry = inputs.selectedFile;
      if (!entry) {
        return {
          kind: "empty",
          title: "Files",
          message: inputs.statusLoaded ? PANEL_DEFS.files.emptyText : "loading…",
        };
      }
      if (inputs.filesViewMode === "hints" || inputs.filesViewMode === "inplace") {
        return buildFileViewContent(root, entry, inputs.filesViewMode, signal, limit);
      }
      return buildEntryDiffContent(root, entry, inputs.diffContext, signal, limit);
    }

    case "explorer": {
      const lens = inputs.explorerRev;
      if (lens) {
        return buildRevLensContent(root, lens, inputs, signal);
      }
      if (inputs.selectedExplorerDir) {
        return buildDirContent(root, inputs.selectedExplorerDir, inputs.diffContext, signal, limit);
      }
      const entry = inputs.selectedExplorerFile;
      if (!entry) {
        return {
          kind: "empty",
          title: "Explorer",
          message: inputs.statusLoaded ? PANEL_DEFS.explorer.emptyText : "loading…",
        };
      }
      // The explorer's default is INVERTED from the files panel: file view
      // first (most files have no diff), v cycles toward the compact diff.
      if (inputs.explorerViewMode === "diff") {
        return buildEntryDiffContent(root, entry, inputs.diffContext, signal, limit);
      }
      return buildFileViewContent(root, entry, inputs.explorerViewMode ?? "hints", signal, limit);
    }

    case "search": {
      const hit = inputs.selectedSearchHit;
      if (!hit) {
        return { kind: "empty", title: "Search", message: "press / and type to grep" };
      }
      // The hit's file as a read view, scrolled to the match's line. A
      // synthetic clean entry suffices — grep hits are worktree files.
      const content = await buildFileViewContent(
        root,
        { path: hit.path, index: ".", worktree: ".", isUntracked: false, isUnmerged: false },
        "inplace",
        signal,
        limit,
      );
      return content.kind === "diff"
        ? { ...content, focusLine: hit.line, focusQuery: inputs.searchQuery }
        : content;
    }

    case "branches": {
      const branch = inputs.selectedBranch;
      if (!branch) {
        return { kind: "empty", title: "Branches", message: PANEL_DEFS.branches.emptyText };
      }
      if (branch.unborn) {
        // An unborn branch name is not a rev — `git log` on it would fail.
        return { kind: "empty", title: branch.name, message: "no commits yet" };
      }
      const branchCommits = await loadCommits(root, branch.name, 100, signal);
      return { kind: "log", title: `${branch.name} — recent commits`, commits: branchCommits };
    }

    case "remotes": {
      const row = inputs.selectedRemoteRow;
      if (!row) {
        return { kind: "empty", title: "Remotes", message: PANEL_DEFS.remotes.emptyText };
      }
      if (row.kind === "remote") {
        // What lazygit's remote view shows: the name and its URLs. Push URLs
        // only render when they diverge from the fetch ones.
        const urls = row.remote.urls.join(" · ") || "no URL configured";
        const push =
          row.remote.pushUrls.length > 0 ? ` — push: ${row.remote.pushUrls.join(" · ")}` : "";
        return { kind: "empty", title: `${row.remote.name} (remote)`, message: `${urls}${push}` };
      }
      const full = remoteBranchFullName(row.branch);
      // Fully qualified: a LOCAL branch named "origin/main" would win the
      // bare name (same rule as the checkout/push mutations).
      const branchCommits = await loadCommits(
        root,
        `refs/remotes/${row.branch.remote}/${row.branch.name}`,
        100,
        signal,
      );
      return { kind: "log", title: `${full} — recent commits`, commits: branchCommits };
    }

    case "worktrees": {
      const worktree = inputs.selectedWorktree;
      if (!worktree) {
        return { kind: "empty", title: "Worktrees", message: PANEL_DEFS.worktrees.emptyText };
      }
      const label = worktree.branch ?? `detached @ ${worktree.head.slice(0, 7)}`;
      const title = `${worktree.name} — ${label} · ${worktree.path}`;
      if (worktree.pathMissing) {
        return {
          kind: "empty",
          title,
          message: `${worktree.path} is missing — d removes the registration`,
        };
      }
      if (worktree.head === "") {
        // Unborn HEAD: no commits, and loadCommits("") would silently show
        // THIS worktree's HEAD instead (the ref arg is falsy-dropped).
        return { kind: "empty", title, message: "no commits yet" };
      }
      // Richer than lazygit's static name/branch/path card (deliberate): the
      // detail lives in the title, the pane shows the worktree's history.
      const worktreeCommits = await loadCommits(root, worktree.head, 100, signal);
      return { kind: "log", title, commits: worktreeCommits };
    }

    case "submodules": {
      const submodule = inputs.selectedSubmodule;
      if (!submodule) {
        return { kind: "empty", title: "Submodules", message: PANEL_DEFS.submodules.emptyText };
      }
      const title = `submodule: ${submodule.name}`;
      if (submodule.state === "uninitialized") {
        // Not cloned/checked out yet (or the dir is gone): there is no repo to
        // log. Show the URL and the way to populate it.
        const url = submodule.url || "no URL configured";
        return { kind: "empty", title, message: `${url} — not initialized — press u to update` };
      }
      // The submodule's own repo: its HEAD log, loaded against its absolute
      // path as root (the gitlink path is relative to the superproject).
      const subRoot = path.resolve(root, submodule.path);
      const submoduleCommits = await loadCommits(subRoot, undefined, 100, signal);
      return { kind: "log", title, commits: submoduleCommits };
    }

    case "tags": {
      const tag = inputs.selectedTag;
      if (!tag) {
        return { kind: "empty", title: "Tags", message: PANEL_DEFS.tags.emptyText };
      }
      if (!tag.commit) {
        // A tag can point straight at a tree or blob; there is no history to show.
        return { kind: "empty", title: tag.name, message: "tag does not point at a commit" };
      }
      const tagCommits = await loadCommits(root, tag.commit.hash, 100, signal);
      return { kind: "log", title: `${tag.name} — recent commits`, commits: tagCommits };
    }

    case "commits": {
      const commit = inputs.selectedCommit;
      if (!commit) {
        return { kind: "empty", title: "Commits", message: PANEL_DEFS.commits.emptyText };
      }
      const budget = newDiffViewBudget(limit);
      const [details, patchFiles] = await Promise.all([
        loadCommitDetails(root, commit.hash, signal),
        loadCommitPatch(root, commit.hash, budget, inputs.diffContext, signal),
      ]);
      return {
        kind: "commit",
        title: `commit ${commit.shortHash} — ${commit.subject}`,
        details,
        files: patchFiles,
        truncation: viewTruncation(budget) ?? undefined,
      };
    }

    case "reflog": {
      const entry = inputs.selectedReflogEntry;
      if (!entry) {
        return {
          kind: "empty",
          title: "Reflog",
          message: inputs.statusLoaded ? PANEL_DEFS.reflog.emptyText : "loading…",
        };
      }
      const budget = newDiffViewBudget(limit);
      // The reflog message IS the row's identity, so it titles the view; the
      // commit's subject shows in the details header.
      const title = `reflog: ${entry.shortHash} — ${entry.message}`;
      try {
        const [details, patchFiles] = await Promise.all([
          loadCommitDetails(root, entry.sha, signal),
          loadCommitPatch(root, entry.sha, budget, inputs.diffContext, signal),
        ]);
        return {
          kind: "commit",
          title,
          details,
          files: patchFiles,
          truncation: viewTruncation(budget) ?? undefined,
        };
      } catch (error) {
        if (isGitAbortError(error)) {
          throw error;
        }
        // A 500-deep entry can outlive its object under gc's unreachable-expiry
        // — an honest empty pane, not the red error surface. ONLY that case:
        // this catch also sees signature-verification and other read failures,
        // and calling a present, readable object gone would be a lie.
        if (await objectExists(root, entry.sha, signal)) {
          throw error;
        }
        return { kind: "empty", title, message: "object no longer exists" };
      }
    }

    case "stash": {
      const stash = inputs.selectedStash;
      if (!stash) {
        return { kind: "empty", title: "Stash", message: PANEL_DEFS.stash.emptyText };
      }
      const budget = newDiffViewBudget(limit);
      const stashFiles = await loadStashPatch(root, stash.ref, budget, inputs.diffContext, signal);
      return {
        kind: "diff",
        title: `${stash.ref}: ${stash.summary}`,
        sections: [{ files: stashFiles }],
        truncation: viewTruncation(budget) ?? undefined,
      };
    }
  }
}

// ── main-content LRU cache (UI layer — never in src/core) ────────────────────
//
// Scrolling the files/commits panels re-selects rows whose diff was just built;
// caching the built MainContent lets a revisit repaint with zero git spawns.
// The KEY is the correctness surface, see mainContentCacheKey.

// Entry-count backstop only; the row budget below is the real bound (same split
// as the highlight cache's MAX_CACHE_ENTRIES/MAX_CACHE_ROWS).
const CONTENT_CACHE_MAX = 30;

/**
 * Retained-row budget. A cached view holds its parsed patch AND transitively
 * pins the measured geometry of any file the user scrolled — SECTION_GEOMETRY_CACHE
 * is a WeakMap keyed by the internal file, which INTERNAL_FILE_CACHE keys off the
 * public file held strongly here — so eviction is what releases ~3.1KB/row
 * (measured). 30k ≈ two full MAX_DIFF_VIEW_LINES views, and never fires for
 * normal diffs. Trade-off: revisiting very large files re-spawns git.
 */
const CONTENT_CACHE_MAX_ROWS = 30_000;

const contentCache = new Map<string, MainContent>();
// Kept in lockstep with contentCache so eviction never re-walks a view's files.
const contentCacheRows = new Map<string, number>();
let contentCacheTotalRows = 0;

/** Body rows one view retains, summed over every file it holds. */
function contentRowCount(content: MainContent): number {
  const files =
    content.kind === "diff"
      ? content.sections.flatMap((section) => section.files)
      : content.kind === "commit"
        ? content.files
        : [];
  let rows = 0;
  for (const file of files) {
    rows += (file.metadata.deletionLines?.length ?? 0) + (file.metadata.additionLines?.length ?? 0);
  }
  return rows;
}

function setContentCacheEntry(key: string, content: MainContent, rows: number) {
  contentCache.set(key, content);
  contentCacheRows.set(key, rows);
  contentCacheTotalRows += rows;
}

function deleteContentCacheEntry(key: string) {
  if (!contentCache.delete(key)) {
    return;
  }
  contentCacheTotalRows -= contentCacheRows.get(key) ?? 0;
  contentCacheRows.delete(key);
}

/** The identity of one selection, mirroring the shell effect's dependency set. */
function selectionKey(source: PanelId, inputs: MainContentInputs): string {
  const file = inputs.selectedFile;
  const exFile = inputs.selectedExplorerFile;
  return [
    source,
    inputs.diffContext ?? "",
    inputs.diffing ? `diff:${inputs.diffing.ref}:${inputs.diffing.reverse}` : "",
    file ? `f:${file.path}:${file.index}:${file.worktree}` : "",
    inputs.filesViewMode ?? "",
    inputs.selectedDir ? `d:${inputs.selectedDir.path}` : "",
    inputs.selectedSearchHit
      ? `s:${inputs.selectedSearchHit.path}:${inputs.selectedSearchHit.line}`
      : "",
    inputs.searchQuery ?? "",
    exFile ? `ef:${exFile.path}:${exFile.index}:${exFile.worktree}` : "",
    inputs.selectedExplorerDir ? `ed:${inputs.selectedExplorerDir.path}` : "",
    inputs.explorerViewMode ?? "",
    inputs.explorerRev ? `er:${inputs.explorerRev.rev}:${inputs.explorerRev.base ?? ""}` : "",
    inputs.selectedBranch?.name ?? "",
    inputs.selectedRemoteRow ? `rm:${PANEL_DEFS.remotes.itemKey(inputs.selectedRemoteRow)}` : "",
    inputs.selectedTag?.name ?? "",
    inputs.selectedWorktree
      ? `w:${inputs.selectedWorktree.path}:${inputs.selectedWorktree.branch ?? ""}`
      : "",
    inputs.selectedSubmodule
      ? `sm:${inputs.selectedSubmodule.name}:${inputs.selectedSubmodule.state}:${inputs.selectedSubmodule.sha}`
      : "",
    inputs.selectedCommit?.hash ?? "",
    // The reflog row's occurrence key is its identity: two entries can share a
    // sha yet must not collide on the LRU key (they diff to the same patch, so
    // a collision is benign here, but the key stays honest either way).
    inputs.selectedReflogEntry ? `rl:${inputs.selectedReflogEntry.key}` : "",
    inputs.selectedStash?.ref ?? "",
  ].join("|");
}

/**
 * Cache key for a built view. Commit views are keyed by hash+diff-knobs ALONE —
 * a commit's patch is immutable, safe to serve across refreshes — where the
 * knobs are every spawn-time input that changes the rendered patch: context,
 * the rename-similarity threshold, and the whitespace toggle (module state in
 * core/diffs; without them in the key, )/( or ctrl+w over a commit view would
 * serve the stale pre-toggle patch forever). EVERY other
 * view folds in `refreshToken` so ANY refresh invalidates: a StatusEntry's
 * path/index/worktree codes do NOT change when an already-modified file is
 * edited again, so a freshness-free key would serve a stale diff after a save
 * — the worst possible bug in a staging tool. Diffing mode reads a marked ref
 * that can move, so its commit views take the refresh-scoped key too.
 *
 * `freshness` is the shell's refresh generation (refreshToken plus the ignored
 * channel's explorerVersion) — ANY of those advancing invalidates every
 * non-commit view.
 */
export function mainContentCacheKey(
  source: PanelId,
  inputs: MainContentInputs,
  freshness: string,
): string {
  if (source === "commits" && inputs.selectedCommit && !inputs.diffing) {
    return `commit:${inputs.selectedCommit.hash}:${inputs.diffContext ?? ""}:${
      renameThresholdValue() ?? ""
    }:${diffIgnoresWhitespace() ? "w" : ""}`;
  }
  return `r${freshness}|${selectionKey(source, inputs)}`;
}

/** Serve a cached build, marking it most-recently-used. */
export function readMainContentCache(key: string): MainContent | undefined {
  const hit = contentCache.get(key);
  if (hit !== undefined) {
    // Refresh LRU order only — the row accounting is unchanged.
    contentCache.delete(key);
    contentCache.set(key, hit);
  }
  return hit;
}

/** Store a SUCCESSFUL build; empty/error placeholders are never cached (cheap
 *  to rebuild, and an error must re-attempt on the next selection). Oldest
 *  entries evict past EITHER cap — the entry count or the row budget. */
export function cacheMainContent(key: string, content: MainContent): void {
  if (content.kind === "empty") {
    return;
  }
  deleteContentCacheEntry(key);
  setContentCacheEntry(key, content, contentRowCount(content));
  // Insertion order = LRU order. The entry just inserted is never evicted: a
  // view bigger than the whole budget must still be served.
  for (const oldest of contentCache.keys()) {
    if (contentCache.size <= CONTENT_CACHE_MAX && contentCacheTotalRows <= CONTENT_CACHE_MAX_ROWS) {
      break;
    }
    if (oldest === key) {
      break;
    }
    deleteContentCacheEntry(oldest);
  }
}

/** Cache occupancy, for tests. */
export function mainContentCacheStats(): { entries: number; rows: number } {
  return { entries: contentCache.size, rows: contentCacheTotalRows };
}

/** Drop every entry — test isolation only (the cache is module state). */
export function clearMainContentCache(): void {
  contentCache.clear();
  contentCacheRows.clear();
  contentCacheTotalRows = 0;
}
