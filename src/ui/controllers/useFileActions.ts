import {
  editFileAtLineCommand,
  editFileCommand,
  guessEditorCommand,
  openFileCommand,
} from "../../core/editor";
import {
  addToIgnoreFile,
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
    /** Run an external command (editor, OS opener): the shell owns the
     *  terminal handover for suspend=true and the detached spawn otherwise. */
    runExternal: (command: string, options: { suspend: boolean }) => Promise<void>;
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

  /** Open in the user's editor, lazygit's shape: preset template + suspend
   *  flag (core/editor). Shared with the staging editor's at-line `e`. */
  const editFile = async (path: string, line?: number) => {
    const editor = await guessEditorCommand(ctx.repo.root);
    const cmd =
      line === undefined
        ? editFileCommand(editor, path)
        : editFileAtLineCommand(editor, path, line);
    await deps.runExternal(cmd.command, { suspend: cmd.suspend });
  };

  /** lazygit's i: a two-item menu, then the tracked-file confirm when needed. */
  const openIgnoreMenu = (entry: StatusEntry) => {
    // lazygit's own refusal: ignoring the ignore file is a footgun.
    if (entry.path === ".gitignore") {
      ctx.showNotice("cannot ignore .gitignore");
      return;
    }
    ctx.openModal({
      kind: "menu",
      title: `Ignore ${entry.path}`,
      items: [
        { label: "add to .gitignore" },
        { label: "add to .git/info/exclude (not committed)" },
      ],
      selectedIndex: 0,
      onPick: (index) => {
        ctx.closeModal();
        const exclude = index === 1;
        const tracked = !entry.isUntracked;
        const run = () =>
          ctx.runAction("ignoring", `ignored ${entry.path}`, () =>
            addToIgnoreFile(ctx.repo.root, entry.path, { exclude, tracked }),
          );
        if (tracked) {
          // gitignore does NOTHING to a tracked file — the real change is
          // dropping it from the index, and that deserves a confirm. This
          // confirm opens from the MENU's Enter, so it requires a literal
          // `y`: a repeat/double Enter must not carry the pick into the
          // index change (the custom-command preview's precedent).
          ctx.openModal({
            kind: "confirm",
            title: "Ignore tracked file?",
            message: `${entry.path} is tracked: it will be removed from the index (the file stays on disk), then ignored.`,
            requireYes: true,
            action: run,
          });
          return;
        }
        void run();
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
    "files.open": () => {
      const entry = deps.selectedEntry();
      if (!entry) {
        ctx.showNotice("select a file to open");
        return;
      }
      // Fire-and-forget like lazygit's os.open: never suspends.
      void deps.runExternal(openFileCommand(entry.path), { suspend: false });
    },
    "files.edit": () => {
      const entry = deps.selectedEntry();
      if (!entry) {
        ctx.showNotice("select a file to edit");
        return;
      }
      void editFile(entry.path);
    },
    "files.ignore": () => {
      const entry = deps.selectedEntry();
      if (!entry) {
        ctx.showNotice("select a file to ignore");
        return;
      }
      openIgnoreMenu(entry);
    },
  };

  return { handlers, editFile };
}
