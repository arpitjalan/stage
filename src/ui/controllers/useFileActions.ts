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

  const toggleAllStaged = () => {
    // "All" means what the user can SEE: with a filter active, both the toggle
    // direction and the affected files come from the narrowed list, never from
    // hidden entries.
    const visible = deps.visibleFiles();
    const anyUnstaged = visible.some((entry) => entry.isUntracked || entry.worktree !== ".");
    if (!deps.filesFiltered()) {
      return anyUnstaged
        ? ctx.runAction("staging", "staged all changes", () => stageAll(ctx.repo.root))
        : ctx.runAction("unstaging", "unstaged all changes", () => unstageAll(ctx.repo.root));
    }
    const targets = anyUnstaged
      ? visible.filter((entry) => entry.isUntracked || entry.worktree !== ".")
      : visible.filter((entry) => entry.index !== ".");
    if (targets.length === 0) {
      return Promise.resolve();
    }
    const plural = targets.length === 1 ? "file" : "files";
    return ctx.runAction(
      anyUnstaged ? "staging" : "unstaging",
      `${anyUnstaged ? "staged" : "unstaged"} ${targets.length} matching ${plural}`,
      async () => {
        for (const entry of targets) {
          await (anyUnstaged ? stageFile(ctx.repo.root, entry) : unstageFile(ctx.repo.root, entry));
        }
      },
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
      }
    },
    "files.stageAll": () => void toggleAllStaged(),
    "files.discard": () => {
      const entry = deps.selectedEntry();
      if (entry) {
        confirmDiscardFile(entry);
      }
    },
    "files.stash": () => openStashModal(),
  };

  return { handlers };
}
