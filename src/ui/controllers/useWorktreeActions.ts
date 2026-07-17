import os from "node:os";
import path from "node:path";
import { editFileCommand, guessEditorCommand } from "../../core/editor";
import { addWorktree, deleteBranch, isBranchMerged, removeWorktree } from "../../core/mutations";
import { worktreeForBranch, worktreeRemoveBlocker } from "../../core/worktrees";
import type { Branch, Remote, StatusModel, Worktree } from "../../core/types";
import type { BindingHandlers, ControllerContext } from "./context";

/**
 * Worktrees-panel actions (the files slot's second tab), lazygit's worktree
 * helper adapted (pkg/gui/controllers/helpers/worktree_helper.go @080da5c):
 * `n` classifies the typed value into three creation routes and offers a
 * location menu; `d` removes (with a plumbing dirty pre-check instead of
 * lazygit's stderr sniff); `o` opens the directory in $EDITOR. Switching
 * lives in stage 3 — no verb here changes what this session points at.
 */
export function useWorktreeActions(
  ctx: ControllerContext,
  deps: {
    selectedWorktree: () => Worktree | undefined;
    worktrees: () => Worktree[];
    branches: () => Branch[];
    remotes: () => Remote[];
    status: () => StatusModel | null;
    /** Config worktreeDefaultPath (lazygit's worktree.defaultPath). */
    defaultPath: () => string | undefined;
    runExternal: (command: string, options: { suspend: boolean }) => Promise<void>;
  },
) {
  const resolveAgainstRoot = (value: string) => {
    // lazygit's ExpandTilde: only a bare "~" or a "~/" prefix expands —
    // "~foo" stays a literal path segment.
    const expanded =
      value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value;
    return path.isAbsolute(expanded) ? expanded : path.join(ctx.repo.root, expanded);
  };

  /** Candidate parent dirs for a new worktree, lazygit's order
   *  (worktreeParentDirCandidates): parents of existing linked worktrees,
   *  then the config default; the repo's own parent only when nothing else
   *  offers — deduplicated, order preserved. */
  const candidateParents = (): string[] => {
    const parents: string[] = [];
    for (const worktree of deps.worktrees()) {
      if (!worktree.isMain) {
        parents.push(path.dirname(worktree.path));
      }
    }
    const configured = deps.defaultPath();
    if (configured !== undefined) {
      parents.push(resolveAgainstRoot(configured));
    }
    if (parents.length === 0) {
      parents.push(path.dirname(ctx.repo.root));
    }
    return [...new Set(parents)];
  };

  /** The shared location step: a menu of parent-dir candidates joined with
   *  `dirName`, plus a free-form "other" input (prefilled with the first). */
  const promptLocation = (dirName: string, run: (target: string) => void) => {
    const targets = candidateParents().map((parent) => path.join(parent, dirName));
    ctx.openModal({
      kind: "menu",
      title: `Worktree location`,
      selectedIndex: 0,
      items: [
        ...targets.map((target) => ({ label: target })),
        { label: "other…", description: "type a path" },
      ],
      onPick: (index) => {
        ctx.closeModal();
        const target = targets[index];
        if (target !== undefined) {
          run(target);
          return;
        }
        ctx.openModal({
          kind: "input",
          title: "Worktree path",
          placeholder: "path",
          initial: targets[0] ?? "",
          onSubmit: (value) => {
            ctx.closeModal();
            const typed = value.trim();
            if (typed !== "") {
              run(resolveAgainstRoot(typed));
            }
          },
        });
      },
    });
  };

  const runAdd = (
    label: string,
    target: string,
    base: string,
    options: { branch?: string } = {},
  ) => {
    void ctx.runAction(`adding worktree at ${target}`, `added worktree ${label}`, () =>
      addWorktree(ctx.repo.root, target, base, options),
    );
  };

  /** lazygit's three creation routes: an existing local branch checks it out
   *  (refused when some worktree already holds it); a remote branch gets a
   *  local tracking branch; anything else becomes a new branch off the
   *  current ref. */
  const routeNewWorktree = (value: string) => {
    const local = deps
      .branches()
      .find((branch) => !branch.detached && !branch.unborn && branch.name === value);
    if (local) {
      const holder = worktreeForBranch(value, deps.worktrees());
      if (holder) {
        ctx.showNotice(`${value} is already checked out in worktree ${holder.name}`);
        return;
      }
      promptLocation(value, (target) => runAdd(`for ${value}`, target, value));
      return;
    }
    // Longest-name-first so a remote literally named "a/b" wins over "a"
    // (the remotes-arc attachment rule); the branch must actually exist on
    // that remote or the value is just a name that happens to contain "/".
    const remote = [...deps.remotes()]
      .sort((a, b) => b.name.length - a.name.length)
      .find(
        (candidate) =>
          value.startsWith(`${candidate.name}/`) &&
          candidate.branches.some(
            (branch) => branch.name === value.slice(candidate.name.length + 1),
          ),
      );
    if (remote) {
      const branchName = value.slice(remote.name.length + 1);
      promptLocation(branchName, (target) =>
        runAdd(`tracking ${value}`, target, value, { branch: branchName }),
      );
      return;
    }
    const name = value.replaceAll(" ", "-"); // lazygit's SanitizedBranchName
    const status = deps.status();
    // Porcelain's head is the literal "(detached)" on a detached HEAD — not a
    // revision; branch from HEAD itself then (the new-branch precedent).
    const base = status && !status.branch.detached ? status.branch.head : "HEAD";
    promptLocation(name, (target) => runAdd(`${name} off ${base}`, target, base, { branch: name }));
  };

  const openNewWorktreeModal = () => {
    ctx.openModal({
      kind: "input",
      title: "New worktree (branch, remote branch, or new name)",
      placeholder: "branch",
      initial: "",
      onSubmit: (value) => {
        ctx.closeModal();
        const trimmed = value.trim();
        if (trimmed !== "") {
          routeNewWorktree(trimmed);
        }
      },
    });
  };

  const confirmRemove = (worktree: Worktree) => {
    // lazygit's same two refusals; everything else is at worst a force away.
    if (worktree.isMain) {
      ctx.showNotice("cannot remove the main worktree");
      return;
    }
    if (worktree.isCurrent) {
      ctx.showNotice("cannot remove the current worktree");
      return;
    }
    const branch = worktree.branch;
    ctx.openModal({
      kind: "menu",
      title: `Remove worktree ${worktree.name}`,
      selectedIndex: 0,
      items: [
        { label: "remove worktree", danger: true },
        ...(branch !== undefined
          ? [{ label: `remove + delete branch ${branch}`, danger: true }]
          : []),
      ],
      onPick: (index) => {
        ctx.closeModal();
        void confirmRemoveFlow(worktree, index === 1);
      },
    });
  };

  const confirmRemoveFlow = async (worktree: Worktree, alsoBranch: boolean) => {
    // Plumbing pre-checks (never stderr sniffing): does the remove need
    // force — dirty OR populated submodule, review-caught: the submodule
    // case is clean by status yet git refuses without -f, which made such
    // worktrees un-removable — and would the branch delete lose commits?
    const blocker = await worktreeRemoveBlocker(worktree);
    const branch = alsoBranch ? worktree.branch : undefined;
    const merged = branch !== undefined ? await isBranchMerged(ctx.repo.root, branch) : true;
    // Warnings FIRST and no absolute path (the modal body is one fitText line
    // — a long path pushed the force warning clean off screen, flow-caught;
    // the path is already on the panel row and the main-pane title).
    const warnings = [
      blocker === "dirty" ? "has modified or untracked files (lost on remove)" : "",
      blocker === "submodules" ? "contains a submodule (git requires a forced remove)" : "",
      branch !== undefined && !merged ? `${branch} is NOT fully merged` : "",
    ].filter(Boolean);
    ctx.openModal({
      kind: "confirm",
      title: "Remove worktree?",
      message: `${warnings.length > 0 ? `${worktree.name} ${warnings.join("; ")} — ` : ""}remove ${
        worktree.name
      }${branch !== undefined ? ` and delete ${branch}` : ""}.`,
      // Reached through a menu pick — a repeat Enter must not blow through
      // (the customCommands double-Enter class).
      requireYes: true,
      action: () =>
        ctx.runAction(
          `removing worktree ${worktree.name}`,
          `removed worktree ${worktree.name}`,
          async () => {
            await removeWorktree(ctx.repo.root, worktree.path, { force: blocker !== null });
            if (branch !== undefined) {
              await deleteBranch(ctx.repo.root, branch, { force: !merged });
            }
          },
        ),
    });
  };

  const openInEditor = async (worktree: Worktree) => {
    if (worktree.pathMissing) {
      ctx.showNotice("worktree directory is missing");
      return;
    }
    const editor = await guessEditorCommand(ctx.repo.root);
    const cmd = editFileCommand(editor, worktree.path);
    await deps.runExternal(cmd.command, { suspend: cmd.suspend });
  };

  const handlers: BindingHandlers = {
    "worktrees.new": () => openNewWorktreeModal(),
    "worktrees.delete": () => {
      const worktree = deps.selectedWorktree();
      if (worktree) {
        confirmRemove(worktree);
      }
    },
    "worktrees.open": () => {
      const worktree = deps.selectedWorktree();
      if (worktree) {
        void openInEditor(worktree);
      }
    },
  };

  return { handlers };
}
