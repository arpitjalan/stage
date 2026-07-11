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
  deps: { selectedEntry: () => StatusEntry | undefined; files: () => StatusEntry[] },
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
    const anyUnstaged = deps.files().some((entry) => entry.isUntracked || entry.worktree !== ".");
    return anyUnstaged
      ? ctx.runAction("staging", "staged all changes", () => stageAll(ctx.repo.root))
      : ctx.runAction("unstaging", "unstaged all changes", () => unstageAll(ctx.repo.root));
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
