import { PANEL_DEFS } from "../panels";
import type { HunkDiffFile } from "../../hunkdiff/opentui";
import { loadCommitDetails, loadCommits } from "../../core/commits";
import {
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
  type DiffViewTruncation,
} from "../../core/diffs";
import type { Branch, Commit, CommitDetails, StashEntry, StatusEntry } from "../../core/types";
import type { PanelId } from "../keys";

/** One labeled group of diff files (e.g. "Unstaged changes" vs "Staged changes"). */
export interface DiffSection {
  label?: string;
  files: HunkDiffFile[];
}

/**
 * Everything the main-pane slot can display, driven by the focused side panel.
 * The log variant renders in LogPane (it carries a cursor); the rest in MainPane.
 */
export type MainContent =
  | { kind: "empty"; title: string; message: string }
  | { kind: "diff"; title: string; sections: DiffSection[]; truncation?: DiffViewTruncation }
  | {
      kind: "commit";
      title: string;
      details: CommitDetails;
      files: HunkDiffFile[];
      truncation?: DiffViewTruncation;
    }
  | { kind: "log"; title: string; commits: Commit[] };

/** Cap synthesized untracked-file patches in the whole-tree overview. */
const MAX_UNTRACKED_OVERVIEW_FILES = 50;

export interface MainContentInputs {
  files: StatusEntry[];
  statusLoaded: boolean;
  /** Context lines for view diffs (never the staging editor's patches). */
  diffContext?: number;
  selectedFile?: StatusEntry;
  selectedBranch?: Branch;
  selectedCommit?: Commit;
  selectedStash?: StashEntry;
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
): Promise<MainContent> {
  switch (source) {
    case "status": {
      const untrackedEntries = inputs.files
        .filter((entry) => entry.isUntracked)
        .slice(0, MAX_UNTRACKED_OVERVIEW_FILES);
      // One budget for the WHOLE view, drawn down sequentially in display
      // order — parallel draws would make which files survive truncation
      // nondeterministic across refreshes.
      const budget = newDiffViewBudget();
      const conflictedLists: HunkDiffFile[][] = [];
      for (const entry of inputs.files.filter((item) => item.isUnmerged)) {
        conflictedLists.push(await loadConflictedFileDiff(root, entry, budget));
      }
      const unstaged = await loadFullUnstagedDiff(root, budget, inputs.diffContext);
      const untrackedLists: HunkDiffFile[][] = [];
      for (const entry of untrackedEntries) {
        untrackedLists.push(await loadUntrackedFileDiff(root, entry, budget));
      }
      const staged = await loadFullStagedDiff(root, budget, inputs.diffContext);
      const unstagedAll = [...unstaged, ...untrackedLists.flat()];
      const sections: DiffSection[] = [];
      if (conflictedLists.length > 0) {
        sections.push({
          label: "Conflicts — resolve markers, then stage",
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
      const entry = inputs.selectedFile;
      if (!entry) {
        return {
          kind: "empty",
          title: "Files",
          message: inputs.statusLoaded ? PANEL_DEFS.files.emptyText : "loading…",
        };
      }
      const budget = newDiffViewBudget();
      if (entry.isUntracked) {
        const untracked = await loadUntrackedFileDiff(root, entry, budget);
        return {
          kind: "diff",
          title: entry.path,
          sections: [{ label: "Untracked", files: untracked }],
          truncation: viewTruncation(budget) ?? undefined,
        };
      }
      if (entry.isUnmerged) {
        // Combined diff --cc output mis-parses; show the worktree content
        // (conflict markers included) instead.
        const conflicted = await loadConflictedFileDiff(root, entry, budget);
        return {
          kind: "diff",
          title: entry.path,
          sections: [{ label: "Conflicted — resolve markers, then stage", files: conflicted }],
          truncation: viewTruncation(budget) ?? undefined,
        };
      }
      // Sequential in display order: the shared budget must drain
      // deterministically (unstaged section first).
      const unstagedFiles =
        entry.worktree !== "."
          ? await loadUnstagedFileDiff(root, entry, budget, inputs.diffContext)
          : [];
      const stagedFiles =
        entry.index !== "."
          ? await loadStagedFileDiff(root, entry, budget, inputs.diffContext)
          : [];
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
            title: entry.path,
            sections,
            truncation: viewTruncation(budget) ?? undefined,
          }
        : { kind: "empty", title: entry.path, message: "no changes to show" };
    }

    case "branches": {
      const branch = inputs.selectedBranch;
      if (!branch) {
        return { kind: "empty", title: "Branches", message: PANEL_DEFS.branches.emptyText };
      }
      const branchCommits = await loadCommits(root, branch.name, 100);
      return { kind: "log", title: `${branch.name} — recent commits`, commits: branchCommits };
    }

    case "commits": {
      const commit = inputs.selectedCommit;
      if (!commit) {
        return { kind: "empty", title: "Commits", message: PANEL_DEFS.commits.emptyText };
      }
      const budget = newDiffViewBudget();
      const [details, patchFiles] = await Promise.all([
        loadCommitDetails(root, commit.hash),
        loadCommitPatch(root, commit.hash, budget, inputs.diffContext),
      ]);
      return {
        kind: "commit",
        title: `commit ${commit.shortHash} — ${commit.subject}`,
        details,
        files: patchFiles,
        truncation: viewTruncation(budget) ?? undefined,
      };
    }

    case "stash": {
      const stash = inputs.selectedStash;
      if (!stash) {
        return { kind: "empty", title: "Stash", message: PANEL_DEFS.stash.emptyText };
      }
      const budget = newDiffViewBudget();
      const stashFiles = await loadStashPatch(root, stash.ref, budget, inputs.diffContext);
      return {
        kind: "diff",
        title: `${stash.ref}: ${stash.summary}`,
        sections: [{ files: stashFiles }],
        truncation: viewTruncation(budget) ?? undefined,
      };
    }
  }
}
