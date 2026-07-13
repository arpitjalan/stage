import {
  discardFile,
  stageAll,
  stageFile,
  stashPush,
  unstageAll,
  unstageFile,
} from "../../core/mutations";
import type { StatusEntry } from "../../core/types";
import type { BindingHandlers, ControllerContext } from "./context";

/**
 * Files-panel actions: file-level stage/unstage/discard and stashing the whole
 * working tree. `files.editHunks` is wired by the shell to the staging
 * controller; `files.stage` etc. live here.
 */
export function useFileActions(
  ctx: ControllerContext,
  deps: {
    selectedEntry: () => StatusEntry | undefined;
    /** Tree mode: the selected DIRECTORY row's descendant entries. */
    selectedDirEntries: () => StatusEntry[] | undefined;
    /** The FULL working-tree list (stashing is whole-tree by nature). */
    files: () => StatusEntry[];
    /** What the files panel currently shows (narrowed by an active filter). */
    visibleFiles: () => StatusEntry[];
    filesFiltered: () => boolean;
  },
) {
  const toggleFileStaged = (entry: StatusEntry) => {
    if (entry.isUntracked || entry.worktree !== ".") {
      return ctx.runAction("staging", `staged ${entry.path}`, () =>
        stageFile(ctx.repo.root, entry),
      );
    }
    if (entry.index !== ".") {
      return ctx.runAction("unstaging", `unstaged ${entry.path}`, () =>
        unstageFile(ctx.repo.root, entry),
      );
    }
    return Promise.resolve();
  };

  /** Stage-or-unstage a batch: anything unstaged among `entries` stages ALL
   *  of it; a fully-staged batch unstages. One serialized action; the notice
   *  is built from what actually moved. */
  const toggleEntriesStaged = (entries: StatusEntry[], what: (count: number) => string) => {
    const anyUnstaged = entries.some((entry) => entry.isUntracked || entry.worktree !== ".");
    const targets = anyUnstaged
      ? entries.filter((entry) => entry.isUntracked || entry.worktree !== ".")
      : entries.filter((entry) => entry.index !== ".");
    if (targets.length === 0) {
      return Promise.resolve();
    }
    return ctx.runAction(
      anyUnstaged ? "staging" : "unstaging",
      `${anyUnstaged ? "staged" : "unstaged"} ${what(targets.length)}`,
      async () => {
        for (const entry of targets) {
          await (anyUnstaged ? stageFile(ctx.repo.root, entry) : unstageFile(ctx.repo.root, entry));
        }
      },
    );
  };

  const toggleAllStaged = () => {
    // "All" means what the user can SEE: with a filter active, both the toggle
    // direction and the affected files come from the narrowed list, never from
    // hidden entries. (Tree collapse is NOT narrowing — collapsed dirs still
    // show as rows, and visibleFiles sees through the fold.)
    const visible = deps.visibleFiles();
    if (!deps.filesFiltered()) {
      const anyUnstaged = visible.some((entry) => entry.isUntracked || entry.worktree !== ".");
      return anyUnstaged
        ? ctx.runAction("staging", "staged all changes", () => stageAll(ctx.repo.root))
        : ctx.runAction("unstaging", "unstaged all changes", () => unstageAll(ctx.repo.root));
    }
    return toggleEntriesStaged(
      visible,
      (count) => `${count} matching ${count === 1 ? "file" : "files"}`,
    );
  };

  const confirmDiscardFile = (entry: StatusEntry) => {
    ctx.confirm(
      entry.isUntracked ? "Delete untracked file?" : "Discard unstaged changes?",
      entry.isUntracked
        ? `Permanently delete ${entry.path}.`
        : `Permanently revert unstaged changes in ${entry.path}.`,
      () =>
        ctx.runAction("discarding", `discarded ${entry.path}`, () =>
          discardFile(ctx.repo.root, entry),
        ),
    );
  };

  const openStashModal = () => {
    if (deps.files().length === 0) {
      ctx.showNotice("nothing to stash");
      return;
    }
    ctx.openModal({
      kind: "input",
      title: "Stash all changes (incl. untracked)",
      placeholder: "stash message (optional)",
      initial: "",
      allowEmpty: true,
      onSubmit: (message) => {
        ctx.closeModal();
        void ctx.runAction("stashing", "stashed working tree", () =>
          stashPush(ctx.repo.root, message),
        );
      },
    });
  };

  const handlers: BindingHandlers = {
    "files.stage": () => {
      const entry = deps.selectedEntry();
      if (entry) {
        void toggleFileStaged(entry);
        return;
      }
      // A directory row: stage/unstage everything under it (lazygit parity).
      // Conflicted entries stay OUT of the batch: staging one is the
      // deliberate per-file "markers resolved" gesture, and `git add` on an
      // unmerged path happily marks it resolved — a subtree sweep must not
      // do that by accident.
      const dirEntries = deps.selectedDirEntries();
      if (dirEntries && dirEntries.length > 0) {
        const targets = dirEntries.filter((entry) => !entry.isUnmerged);
        if (targets.length === 0) {
          ctx.showNotice("conflicted files — stage each one individually");
          return;
        }
        void toggleEntriesStaged(
          targets,
          (count) => `${count} ${count === 1 ? "file" : "files"} in directory`,
        );
      }
    },
    "files.stageAll": () => void toggleAllStaged(),
    "files.discard": () => {
      const entry = deps.selectedEntry();
      if (entry) {
        confirmDiscardFile(entry);
      } else if (deps.selectedDirEntries()) {
        // Deliberately no directory-wide discard (too much loss behind one
        // confirm) — but say so instead of silently ignoring the key.
        ctx.showNotice("select a file to discard");
      }
    },
    "files.stash": () => openStashModal(),
  };

  return { handlers };
}
