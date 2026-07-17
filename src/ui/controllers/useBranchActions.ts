import { logAction } from "../../core/cmdlog";
import { previousBranchName } from "../../core/worktrees";
import {
  checkoutBranch,
  checkoutPreviousBranch,
  createBranch,
  deleteBranch,
  fastForwardBranch,
  isBranchMerged,
  isPushRejection,
  mergeBranch,
  pull,
  push,
  rebaseBranch,
  renameBranch,
  stashApply,
  stashDrop,
  stashDropMany,
  stashPop,
} from "../../core/mutations";
import type { Branch, RepoActivity, StashEntry, StatusModel, Worktree } from "../../core/types";
import type { BindingHandlers, ControllerContext } from "./context";

/** Branches-panel actions plus remotes (pull/push/fetch). */
export function useBranchActions(
  ctx: ControllerContext,
  deps: {
    selectedBranch: () => Branch | undefined;
    /** Range selection (panel order); null = none active. */
    selectedRangeBranches?: () => Branch[] | null;
    /** Drop the active range (called when a range verb actually runs). */
    clearRange?: () => void;
    status: () => StatusModel | null;
    activity: () => RepoActivity;
    /** True while a custom patch is being built (blocks history rewrites). */
    patchActive?: () => boolean;
    /** The OTHER worktree holding this branch checked out, if any — gates
     *  checkout (incl. `-`), delete, and fast-forward (lazygit's
     *  CheckedOutByOtherWorktree). Takes a NAME: the `-` path only has one. */
    otherWorktree?: (branchName: string) => Worktree | undefined;
    /** The worktree controller's guarded switch — checkout of a held branch
     *  offers it (lazygit's promptToCheckoutWorktree). */
    switchToWorktree?: (worktree: Worktree) => void;
  },
) {
  // Same gate as the commits panel's guardHistory: starting a merge, rebase,
  // or pull while another operation is paused would fail — and the failure
  // would be MASKED by conflictInterceptor (a GitError while markers exist
  // reads as "the conflict"), lying to the user about what happened.
  const guardOperation = (action: () => void) => {
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (C continue · x abort)");
      return;
    }
    // Merges/rebases/pulls rewrite what a custom patch is anchored to.
    if (deps.patchActive?.()) {
      ctx.showNotice("custom patch active — use ctrl+p (or reset it) first");
      return;
    }
    action();
  };
  const checkoutSelected = (branch: Branch) => {
    if (branch.isHead) {
      ctx.showNotice(branch.detached ? "already on this detached HEAD" : "already on that branch");
      return;
    }
    // lazygit's promptToCheckoutWorktree: the branch lives in another
    // worktree, so offer to switch the session there instead of checking out
    // (git's own error for a bare attempt is a raw "already used by
    // worktree"). A missing dir keeps the plain refusal — nothing to enter.
    const worktree = deps.otherWorktree?.(branch.name);
    if (worktree) {
      if (worktree.pathMissing || !deps.switchToWorktree) {
        ctx.showNotice(`checked out in worktree ${worktree.name}`);
        return;
      }
      const switchTo = deps.switchToWorktree;
      ctx.confirm(
        "Switch worktree?",
        `${branch.name} is checked out in worktree ${worktree.name} — switch there?`,
        () => switchTo(worktree),
      );
      return;
    }
    void ctx.runAction(`checking out ${branch.name}`, `checked out ${branch.name}`, () =>
      checkoutBranch(ctx.repo.root, branch.name),
    );
  };

  const openNewBranchModal = (from: Branch | undefined) => {
    // The unborn stand-in's name is not a rev: `checkout -b x <name>` would
    // surface a raw "not a valid object name" instead of anything actionable.
    if (from?.unborn) {
      ctx.showNotice("no commits yet — nothing to branch from");
      return;
    }
    const status = deps.status();
    // On a detached HEAD the porcelain head field is the literal "(detached)",
    // which is not a revision — branch from HEAD itself instead.
    const base = from?.name ?? (status && !status.branch.detached ? status.branch.head : "HEAD");
    ctx.openModal({
      kind: "input",
      title: `New branch off ${base}`,
      placeholder: "branch name",
      initial: "",
      onSubmit: (name) => {
        ctx.closeModal();
        void ctx.runAction(`creating ${name}`, `switched to new branch ${name}`, () =>
          createBranch(ctx.repo.root, name, base),
        );
      },
    });
  };

  const confirmDelete = (branch: Branch) => {
    if (branch.isHead) {
      ctx.showNotice(
        branch.detached
          ? "not a branch — nothing to delete"
          : "cannot delete the checked-out branch",
      );
      return;
    }
    const worktree = deps.otherWorktree?.(branch.name);
    if (worktree) {
      // git refuses this anyway ("used by worktree"); saying it up front
      // beats surfacing the ✗ after two confirms.
      ctx.showNotice(`cannot delete — checked out in worktree ${worktree.name}`);
      return;
    }
    ctx.confirm("Delete branch?", `Delete ${branch.name} (asks again if unmerged).`, async () => {
      // merge-base --is-ancestor is the locale-independent "is it merged?"
      // signal; never sniff git's translated "not fully merged" prose.
      if (!(await isBranchMerged(ctx.repo.root, branch.name))) {
        ctx.confirm(
          "Branch not fully merged",
          `Force delete ${branch.name}? Its unmerged commits will be lost.`,
          () =>
            ctx.runAction(`force deleting ${branch.name}`, `deleted ${branch.name}`, () =>
              deleteBranch(ctx.repo.root, branch.name, { force: true }),
            ),
        );
        return;
      }
      await ctx.runAction(`deleting ${branch.name}`, `deleted ${branch.name}`, () =>
        deleteBranch(ctx.repo.root, branch.name),
      );
    });
  };

  /** Delete a whole span of branches: one confirm (naming the unmerged ones,
   *  which get -D) and one serialized action. HEAD/synthetic rows refuse the
   *  span outright — silently skipping them would delete a DIFFERENT set than
   *  the highlight shows. */
  const confirmDeleteRange = async (targets: Branch[]) => {
    if (targets.some((branch) => branch.isHead || branch.detached || branch.unborn)) {
      ctx.showNotice("range includes the checked-out row — shrink the selection");
      return;
    }
    // Same whole-span refusal as the HEAD row: silently skipping a
    // worktree-held branch would delete a DIFFERENT set than the highlight.
    const held = targets.find((branch) => deps.otherWorktree?.(branch.name));
    if (held) {
      ctx.showNotice(
        `range includes ${held.name} (checked out in a worktree) — shrink the selection`,
      );
      return;
    }
    const merged = await Promise.all(
      targets.map((branch) => isBranchMerged(ctx.repo.root, branch.name)),
    );
    const unmergedNames = targets.filter((_, index) => !merged[index]).map((b) => b.name);
    // Name a few, count the rest — a long span must not overflow the modal.
    const named =
      unmergedNames.length > 3
        ? `${unmergedNames.slice(0, 3).join(", ")} +${unmergedNames.length - 3} more`
        : unmergedNames.join(", ");
    ctx.confirm(
      "Delete branches?",
      unmergedNames.length === 0
        ? `Delete ${targets.length} branches.`
        : `Delete ${targets.length} branches — ${named} ${
            unmergedNames.length === 1 ? "is" : "are"
          } NOT fully merged and will lose commits.`,
      () => {
        deps.clearRange?.();
        return ctx.runAction(
          `deleting ${targets.length} branches`,
          `deleted ${targets.length} branches`,
          async () => {
            for (const [index, branch] of targets.entries()) {
              await deleteBranch(ctx.repo.root, branch.name, { force: !merged[index] });
            }
          },
        );
      },
    );
  };

  const openRenameModal = (branch: Branch) => {
    // The detached stand-in is not a ref: `git branch -m <sha>` would just fail.
    if (branch.detached) {
      ctx.showNotice("not a branch — nothing to rename");
      return;
    }
    ctx.openModal({
      kind: "input",
      title: `Rename ${branch.name}`,
      placeholder: "new name",
      initial: branch.name,
      onSubmit: (name) => {
        ctx.closeModal();
        if (name === branch.name) {
          return;
        }
        void ctx.runAction(`renaming to ${name}`, `renamed to ${name}`, () =>
          renameBranch(ctx.repo.root, branch.name, name),
        );
      },
    });
  };

  const confirmMerge = (branch: Branch) => {
    if (branch.isHead) {
      ctx.showNotice("cannot merge a branch into itself");
      return;
    }
    const current = deps.status()?.branch.head ?? "HEAD";
    ctx.confirm("Merge branch?", `Merge ${branch.name} into ${current}.`, () =>
      ctx.runAction(
        `merging ${branch.name}`,
        `merged ${branch.name} into ${current}`,
        () => mergeBranch(ctx.repo.root, branch.name),
        ctx.conflictInterceptor,
      ),
    );
  };

  const confirmRebase = async (branch: Branch) => {
    if (branch.isHead) {
      ctx.showNotice("cannot rebase onto the checked-out branch");
      return;
    }
    const status = deps.status();
    // Null status (still loading) blocks too: "unknown" must not fall through
    // to rebasing a literal HEAD past the detached guard.
    if (!status || status.branch.detached) {
      ctx.showNotice("no branch to rebase (detached HEAD)");
      return;
    }
    const current = status.branch.head;
    // Plumbing-based no-op check (never sniff "up to date" prose): the target
    // already contained in HEAD means git would do nothing — say so instead
    // of confirming a rebase that "rewrites" nothing.
    if (await isBranchMerged(ctx.repo.root, branch.name)) {
      ctx.showNotice(`already up to date with ${branch.name}`);
      return;
    }
    ctx.confirm("Rebase branch?", `Replay ${current}'s commits on top of ${branch.name}.`, () =>
      ctx.runAction(
        `rebasing ${current} onto ${branch.name}`,
        `rebased ${current} onto ${branch.name}`,
        () => rebaseBranch(ctx.repo.root, branch.name),
        ctx.conflictInterceptor,
      ),
    );
  };

  const pushCurrent = (forceWithLease = false) => {
    const branch = deps.status()?.branch;
    if (!branch || branch.detached) {
      ctx.showNotice("no branch to push (detached HEAD)");
      return;
    }
    void (async () => {
      ctx.showNotice(forceWithLease ? "force pushing…" : "pushing…");
      // Push bypasses runAction (it owns the rejection re-prompt flow), so
      // the command log's action line is written here.
      logAction(forceWithLease ? "force pushing" : "pushing");
      try {
        await push(ctx.repo.root, branch.head, {
          hasUpstream: Boolean(branch.upstream),
          forceWithLease,
        });
        ctx.showNotice(`pushed ${branch.head}`);
      } catch (error) {
        if (!forceWithLease && isPushRejection(error)) {
          ctx.confirm("Push rejected", "Remote has diverged. Push with --force-with-lease?", () => {
            pushCurrent(true);
          });
          return;
        }
        ctx.reportError(error);
      }
      ctx.bumpRefresh();
    })();
  };

  const handlers: BindingHandlers = {
    "branches.checkout": () => {
      const branch = deps.selectedBranch();
      if (branch) {
        checkoutSelected(branch);
      }
    },
    "branches.new": () => openNewBranchModal(deps.selectedBranch()),
    "branches.delete": () => {
      const range = deps.selectedRangeBranches?.() ?? null;
      if (range && range.length > 1) {
        void confirmDeleteRange(range);
        return;
      }
      if (range) {
        deps.clearRange?.(); // a one-row range collapses to the single path
      }
      const branch = deps.selectedBranch();
      if (branch) {
        confirmDelete(branch);
      }
    },
    "branches.rename": () => {
      const branch = deps.selectedBranch();
      if (branch) {
        openRenameModal(branch);
      }
    },
    "branches.merge": () =>
      guardOperation(() => {
        const branch = deps.selectedBranch();
        if (branch) {
          confirmMerge(branch);
        }
      }),
    "branches.rebase": () =>
      guardOperation(() => {
        const branch = deps.selectedBranch();
        if (branch) {
          void confirmRebase(branch);
        }
      }),
    "branches.pull": () =>
      guardOperation(
        () =>
          void ctx.runAction(
            "pulling",
            "pulled",
            () => pull(ctx.repo.root),
            ctx.conflictInterceptor,
          ),
      ),
    "branches.push": () => pushCurrent(),
    // lazygit's -: like checkoutSelected, no operation guard — git itself
    // refuses a checkout mid-rebase and the error surfaces honestly.
    "branches.previous": () => {
      void (async () => {
        // Pre-resolve @{-1} for the worktree guard (a READ, so no queue slot);
        // null (no previous / detached previous) falls through to the mutation,
        // whose own fallback handles those cases.
        const previous = await previousBranchName(ctx.repo.root);
        const worktree = previous ? deps.otherWorktree?.(previous) : undefined;
        if (worktree) {
          ctx.showNotice(`checked out in worktree ${worktree.name}`);
          return;
        }
        let name = "previous branch";
        void ctx.runAction(
          "checking out previous branch",
          "checked out previous branch",
          async () => {
            name = await checkoutPreviousBranch(ctx.repo.root);
          },
          undefined,
          () => `checked out ${name}`,
        );
      })();
    },
    // lazygit's branches f: fast-forward WITHOUT checkout. All guards are
    // plumbing-data checks (Branch.track from for-each-ref) — never stderr.
    "branches.fastForward": () => {
      const branch = deps.selectedBranch();
      if (!branch) {
        return;
      }
      if (branch.detached || branch.unborn) {
        ctx.showNotice("not a branch — nothing to fast-forward");
        return;
      }
      if (!branch.upstream) {
        ctx.showNotice("no upstream to fast-forward from");
        return;
      }
      // Also covers lazygit's separate RemoteBranchStoredLocally guard: a
      // never-fetched upstream reports [gone] in %(upstream:track).
      if (branch.track?.gone) {
        ctx.showNotice("upstream is gone — nothing to fast-forward from");
        return;
      }
      if ((branch.track?.ahead ?? 0) > 0) {
        // Ahead (or diverged): a fast-forward is impossible by definition.
        ctx.showNotice(`${branch.name} has commits to push — not fast-forwardable`);
        return;
      }
      if ((branch.track?.behind ?? 0) === 0) {
        ctx.showNotice(`${branch.name} is already up to date`);
        return;
      }
      // The non-checked-out path runs `fetch refs/heads/…` which git refuses
      // for a branch checked out ANYWHERE — this retires the recorded batch-#2
      // delta (we used to key only on isHead and let git's raw error surface).
      const worktree = deps.otherWorktree?.(branch.name);
      if (worktree) {
        ctx.showNotice(`checked out in worktree ${worktree.name} — fast-forward it there`);
        return;
      }
      // upstream:short is "<remote>/<branch>"; remote names cannot contain
      // "/" (git refuses them), so the first slash splits reliably.
      const slash = branch.upstream.indexOf("/");
      const remote = branch.upstream.slice(0, slash);
      const remoteBranch = branch.upstream.slice(slash + 1);
      void ctx.runAction(
        `fast-forwarding ${branch.name}`,
        `fast-forwarded ${branch.name} to ${branch.upstream}`,
        () => fastForwardBranch(ctx.repo.root, branch, remote, remoteBranch),
      );
    },
  };

  return { handlers };
}

/** Stash-panel actions. */
export function useStashActions(
  ctx: ControllerContext,
  deps: {
    selectedStash: () => StashEntry | undefined;
    /** Range selection (panel order); null = none active. */
    selectedRangeStashes?: () => StashEntry[] | null;
    /** Drop the active range (called when a range verb actually runs). */
    clearRange?: () => void;
  },
) {
  const handlers: BindingHandlers = {
    "stash.apply": () => {
      const stash = deps.selectedStash();
      if (stash) {
        void ctx.runAction(`applying ${stash.ref}`, `applied ${stash.ref}`, () =>
          stashApply(ctx.repo.root, stash.ref),
        );
      }
    },
    "stash.pop": () => {
      const stash = deps.selectedStash();
      if (stash) {
        void ctx.runAction(`popping ${stash.ref}`, `popped ${stash.ref}`, () =>
          stashPop(ctx.repo.root, stash.ref),
        );
      }
    },
    "stash.drop": () => {
      const range = deps.selectedRangeStashes?.() ?? null;
      if (range && range.length > 1) {
        ctx.confirm(
          "Drop stashes?",
          `Permanently delete ${range.length} stashes (${range[0]!.ref}‥${range[range.length - 1]!.ref}).`,
          () => {
            deps.clearRange?.();
            return ctx.runAction(
              `dropping ${range.length} stashes`,
              `dropped ${range.length} stashes`,
              // ref AND summary: the mutation verifies each positional ref
              // still means the stash the panel showed before dropping any.
              () => stashDropMany(ctx.repo.root, range),
            );
          },
        );
        return;
      }
      if (range) {
        deps.clearRange?.(); // a one-row range collapses to the single path
      }
      const stash = deps.selectedStash();
      if (stash) {
        ctx.confirm("Drop stash?", `Permanently delete ${stash.ref}: ${stash.summary}`, () =>
          ctx.runAction(`dropping ${stash.ref}`, `dropped ${stash.ref}`, () =>
            stashDrop(ctx.repo.root, stash.ref),
          ),
        );
      }
    },
  };

  return { handlers };
}
