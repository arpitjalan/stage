import {
  editFileAtLineCommand,
  editFileCommand,
  guessEditorCommand,
  openFileCommand,
} from "../../core/editor";
import {
  addToIgnoreFile,
  cleanUntracked,
  discardAllChanges,
  discardFile,
  discardUnstagedFile,
  discardUnstagedChanges,
  fetchAll,
  previewClean,
  stageAll,
  stageFile,
  stashPush,
  stashPushMode,
  unstageAll,
  unstageFile,
  type StashMode,
} from "../../core/mutations";
import type { RepoActivity, StatusEntry } from "../../core/types";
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
    /** The repo's multi-step operation state; the discard menu refuses to nuke
     *  a paused merge/rebase (same gate as the commits-panel reset menu). */
    activity: () => RepoActivity;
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
          : `revert ${targets.length} files, staged changes included`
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

  // "U" is NOT a staged change: lazygit excludes it explicitly (models/file.go
  // :150, `!contains([" ", "U", "?"], stagedChange)`), and git refuses restore
  // and checkout on every unmerged shape — so a conflicted file has no
  // separable unstaged half to offer.
  const hasStaged = (entry: StatusEntry) =>
    !entry.isUntracked && entry.index !== "." && entry.index !== "U";
  const hasUnstaged = (entry: StatusEntry) => entry.worktree !== "." && entry.worktree !== "U";

  /** `viaMenu` sets requireYes: the menu is picked with Enter, so a repeat or
   *  double Enter must not carry straight into losing staged work
   *  (confirmDiscardOption's rule, and the reason it has one). */
  const confirmDiscardAll = (entry: StatusEntry, viaMenu = false) =>
    ctx.openModal({
      kind: "confirm",
      // NOT "Discard all changes?" — that headline belongs to the `D` menu's
      // whole-tree nuke, and this is one file.
      title: entry.isUntracked ? "Delete untracked file?" : "Discard all changes in this file?",
      message: entry.isUntracked
        ? `Permanently delete ${entry.path}.`
        : `Permanently revert ${entry.path}, staged changes included.`,
      requireYes: viaMenu || undefined,
      action: () =>
        ctx.runAction("discarding", `discarded ${entry.path}`, () =>
          discardFile(ctx.repo.root, entry),
        ),
    });

  /**
   * lazygit's discard menu (files_controller.go): discard-all on the same key
   * that opened it, unstaged-only behind `u` and INERT unless the file has both
   * halves — the state where the distinction means anything. Offering it
   * unconditionally is what let a guaranteed no-op sit on the primary key.
   *
   * An untracked file skips the menu: both items would mean "delete it", so the
   * question is not worth asking.
   */
  const confirmDiscardFile = (entry: StatusEntry) => {
    if (!hasStaged(entry)) {
      confirmDiscardAll(entry);
      return;
    }
    const unstagedReason = hasUnstaged(entry)
      ? undefined
      : "nothing unstaged in this file — discard all instead";
    ctx.openModal({
      kind: "menu",
      title: `Discard changes in ${entry.path}`,
      selectedIndex: 0,
      items: [
        {
          label: "discard all changes",
          description: "staged and unstaged",
          key: "d",
          danger: true,
        },
        {
          label: "discard unstaged changes",
          description: "keeps staged",
          key: "u",
          disabled: unstagedReason,
        },
      ],
      onPick: (index) => {
        // The disabled gate lives here so a mouse pick is refused exactly like
        // enter — both fire this closure; `disabled` on the item only colours
        // it. Keep the menu open on a disabled row (openRebaseMenu precedent).
        if (index === 1 && unstagedReason) {
          ctx.showNotice(unstagedReason);
          return;
        }
        ctx.closeModal();
        if (index === 0) {
          confirmDiscardAll(entry, true);
          return;
        }
        ctx.openModal({
          kind: "confirm",
          title: "Discard unstaged changes?",
          message: `Permanently revert unstaged changes in ${entry.path}.`,
          requireYes: true,
          action: () =>
            ctx.runAction("discarding", `discarded unstaged ${entry.path}`, () =>
              discardUnstagedFile(ctx.repo.root, entry),
            ),
        });
      },
    });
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

  /** Open a confirm around one discard option: always requireYes (the menu is
   *  picked with Enter, so a double Enter must not carry into a destructive
   *  run), with the dry-run path list as detail lines. */
  const confirmDiscardOption = (opts: {
    title: string;
    message: string;
    paths: string[];
    run: () => Promise<void>;
  }) => {
    ctx.openModal({
      kind: "confirm",
      title: opts.title,
      message: opts.message,
      requireYes: true,
      detail: opts.paths,
      action: opts.run,
    });
  };

  /** The `D` whole-tree discard/reset menu (d = discard one file; D = the
   *  tree). Nuking mid-merge/rebase would shred paused state, so it gates on a
   *  normal repo like the commits-panel reset menu. Each pick computes its
   *  affected set (a dry-run READ for the clean variants), shows it in the
   *  confirm, and skips with a notice when nothing is affected. */
  const openDiscardMenu = () => {
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (m for options)");
      return;
    }
    // Whole-tree semantics: drop any active range so the menu doesn't open
    // under a highlight suggesting a scoped operation (openResetMenu precedent).
    deps.clearRange?.();
    const plural = (count: number) => (count === 1 ? "file" : "files");
    ctx.openModal({
      kind: "menu",
      title: "Discard / reset working tree",
      selectedIndex: 0,
      items: [
        // Descriptions must fit the menu's width budget (textWidth − label − 3)
        // or fitText clips them mid-word; the real warning surface is the
        // confirm's dry-run file list, so these stay terse.
        {
          label: "discard all changes (nuke)",
          description: "reset --hard + clean",
          danger: true,
        },
        { label: "discard unstaged changes", description: "staged changes survive" },
        { label: "delete untracked files", description: "git clean -fd" },
        {
          label: "delete untracked + ignored files",
          description: "git clean -fdx",
          danger: true,
        },
      ],
      onPick: (index) => {
        ctx.closeModal();
        const root = ctx.repo.root;
        if (index === 0) {
          // The untracked half comes from the dry-run READ, not the status
          // list: status shows nested git repos (`?? nested/`) that clean
          // without -ff SKIPS, so listing them would promise a delete that
          // does not happen. Tracked changes can't include nested repos, so
          // the status list is exact for that half.
          void (async () => {
            const tracked = deps
              .files()
              .filter((entry) => !entry.isUntracked)
              .map((entry) => entry.path);
            let untracked: string[];
            try {
              untracked = await previewClean(root, { ignored: false });
            } catch (error) {
              ctx.reportError(error);
              return;
            }
            const paths = [...tracked, ...untracked];
            if (paths.length === 0) {
              ctx.showNotice("working tree clean");
              return;
            }
            confirmDiscardOption({
              title: "Discard all changes?",
              message: `Permanently discard changes in ${paths.length} ${plural(paths.length)}.`,
              paths,
              run: () =>
                ctx.runAction("discarding", "discarded all changes", () => discardAllChanges(root)),
            });
          })();
          return;
        }
        if (index === 1) {
          // Tracked files with a dirty worktree; untracked survive (item 2/3),
          // staged survive. (Unmerged entries can't appear here — a conflict
          // means an operation is in progress, which the activity gate refused.)
          const targets = deps
            .files()
            .filter((entry) => !entry.isUntracked && entry.worktree !== ".");
          if (targets.length === 0) {
            ctx.showNotice("no unstaged changes");
            return;
          }
          confirmDiscardOption({
            title: "Discard unstaged changes?",
            // Short enough for the modal's single fitText line — the "staged
            // changes survive" note lives in the menu item's description.
            message: `Permanently revert unstaged changes in ${targets.length} ${plural(
              targets.length,
            )}.`,
            paths: targets.map((entry) => entry.path),
            run: () =>
              ctx.runAction("discarding", "discarded unstaged changes", () =>
                discardUnstagedChanges(root),
              ),
          });
          return;
        }
        // Items 2 and 3: a dry-run READ of exactly what clean would delete.
        const ignored = index === 3;
        void (async () => {
          let paths: string[];
          try {
            paths = await previewClean(root, { ignored });
          } catch (error) {
            ctx.reportError(error);
            return;
          }
          if (paths.length === 0) {
            ctx.showNotice(ignored ? "nothing to clean" : "no untracked files");
            return;
          }
          const noun = ignored ? "untracked + ignored" : "untracked";
          confirmDiscardOption({
            title: ignored ? "Delete untracked + ignored files?" : "Delete untracked files?",
            message: `Permanently delete ${paths.length} ${noun} ${plural(paths.length)}.`,
            paths,
            run: () =>
              ctx.runAction(
                "cleaning",
                `deleted ${paths.length} ${noun} ${plural(paths.length)}`,
                () => cleanUntracked(root, { ignored }),
              ),
          });
        })();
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
    "files.discardMenu": () => openDiscardMenu(),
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
