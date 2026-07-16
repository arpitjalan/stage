import {
  editFileAtLineCommand,
  editFileCommand,
  guessEditorCommand,
  openFileCommand,
} from "../../core/editor";
import {
  addToIgnoreFile,
  discardFile,
  fetchAll,
  stageAll,
  stageFile,
  stashPush,
  stashPushMode,
  unstageAll,
  unstageFile,
  type StashMode,
} from "../../core/mutations";
import type { StatusEntry } from "../../core/types";
import type { FileRow } from "../panels";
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
    /** Range-selected ROWS (panel order); null = no range active. */
    selectedRangeRows?: () => FileRow[] | null;
    /** Drop the active range (called when a range verb actually runs). */
    clearRange?: () => void;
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

  /** The active multi-row range, or null (one-row ranges fall through to the
   *  single paths, anchor cleared — same collapse as the commits panel). */
  const activeRange = (): FileRow[] | null => {
    const range = deps.selectedRangeRows?.() ?? null;
    if (range !== null && range.length <= 1) {
      deps.clearRange?.();
      return null;
    }
    return range;
  };

  /** Every entry a row span covers, deduped by path. Only a COLLAPSED dir
   *  row contributes its descendants — its row is all that stands for them —
   *  while an expanded dir contributes nothing: its children render as their
   *  own rows, and counting the whole subtree would act on rows OUTSIDE the
   *  highlight (the visibleFiles rule). Conflicted entries stay out, same
   *  rule as the dir-row stage. */
  const rangeEntries = (rows: FileRow[]) => {
    const byPath = new Map<string, StatusEntry>();
    for (const row of rows) {
      const entries = row.kind === "file" ? [row.item] : row.collapsed ? row.items : [];
      for (const entry of entries) {
        if (!entry.isUnmerged) {
          byPath.set(entry.path, entry);
        }
      }
    }
    return [...byPath.values()];
  };

  const stageRange = (rows: FileRow[]) => {
    const targets = rangeEntries(rows);
    if (targets.length === 0) {
      ctx.showNotice("conflicted files — stage each one individually");
      return;
    }
    deps.clearRange?.();
    void toggleEntriesStaged(
      targets,
      (count) => `${count} selected ${count === 1 ? "file" : "files"}`,
    );
  };

  const confirmDiscardRange = (rows: FileRow[]) => {
    // Directory rows are refused in a discard span, mirroring the single-row
    // rule: a folded dir hides how much a d would destroy.
    if (rows.some((row) => row.kind === "dir")) {
      ctx.showNotice("range contains a directory — discard files individually");
      return;
    }
    const targets = rangeEntries(rows);
    if (targets.length === 0) {
      ctx.showNotice("nothing discardable in the selection");
      return;
    }
    const untracked = targets.filter((entry) => entry.isUntracked).length;
    ctx.confirm(
      "Discard selected files?",
      `Permanently ${
        untracked > 0
          ? `discard changes in ${targets.length} files (deleting ${untracked} untracked)`
          : `revert unstaged changes in ${targets.length} files`
      }.`,
      () => {
        deps.clearRange?.();
        return ctx.runAction("discarding", `discarded ${targets.length} files`, async () => {
          for (const entry of targets) {
            await discardFile(ctx.repo.root, entry);
          }
        });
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

  /** lazygit's S: the stash-variant menu. Each pick chains into the message
   *  input (the modal-seq remount keeps chained inputs clean), then one
   *  mutation on git's native flags. */
  const openStashMenu = () => {
    if (deps.files().length === 0) {
      ctx.showNotice("nothing to stash");
      return;
    }
    const variants: Array<{ label: string; description?: string; mode: StashMode; done: string }> =
      [
        {
          label: "stash all changes",
          description: "tracked files only",
          mode: "all",
          done: "stashed tracked changes",
        },
        {
          label: "stash including untracked",
          description: "what plain s does",
          mode: "includeUntracked",
          done: "stashed working tree",
        },
        {
          label: "stash, keep index",
          description: "staged changes stay staged (and are in the stash too)",
          mode: "keepIndex",
          done: "stashed (index kept)",
        },
        { label: "stash staged only", mode: "staged", done: "stashed staged changes" },
      ];
    ctx.openModal({
      kind: "menu",
      title: "Stash options",
      selectedIndex: 0,
      items: variants.map(({ label, description }) => ({ label, description })),
      onPick: (index) => {
        const variant = variants[index]!;
        ctx.openModal({
          kind: "input",
          title: variant.label,
          placeholder: "stash message (optional)",
          initial: "",
          allowEmpty: true,
          onSubmit: (message) => {
            ctx.closeModal();
            void ctx.runAction("stashing", variant.done, () =>
              stashPushMode(ctx.repo.root, message, variant.mode),
            );
          },
        });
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
      const range = activeRange();
      if (range) {
        stageRange(range);
        return;
      }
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
      const range = activeRange();
      if (range) {
        confirmDiscardRange(range);
        return;
      }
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
    "files.stashMenu": () => openStashMenu(),
    // Fetch-all lives HERE now (lazygit's files-panel f); the branches f is
    // fast-forward.
    "files.fetch": () =>
      void ctx.runAction("fetching", "fetched all remotes", () => fetchAll(ctx.repo.root)),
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
