import {
  checkoutBranch,
  createBranch,
  deleteBranch,
  fetchAll,
  isBranchMerged,
  isPushRejection,
  mergeBranch,
  pull,
  push,
  renameBranch,
  stashApply,
  stashDrop,
  stashPop,
} from "../../core/mutations";
import type { Branch, StashEntry, StatusModel } from "../../core/types";
import type { BindingHandlers, ControllerContext } from "./context";

/** Branches-panel actions plus remotes (pull/push/fetch). */
export function useBranchActions(
  ctx: ControllerContext,
  deps: { selectedBranch: () => Branch | undefined; status: () => StatusModel | null },
) {
  const checkoutSelected = (branch: Branch) => {
    if (branch.isHead) {
      ctx.showNotice("already on that branch");
      return;
    }
    void ctx.runAction(`checking out ${branch.name}`, `checked out ${branch.name}`, () =>
      checkoutBranch(ctx.repo.root, branch.name),
    );
  };

  const openNewBranchModal = (from: Branch | undefined) => {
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
      ctx.showNotice("cannot delete the checked-out branch");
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

  const openRenameModal = (branch: Branch) => {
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

  const pushCurrent = (forceWithLease = false) => {
    const branch = deps.status()?.branch;
    if (!branch || branch.detached) {
      ctx.showNotice("no branch to push (detached HEAD)");
      return;
    }
    void (async () => {
      ctx.showNotice(forceWithLease ? "force pushing…" : "pushing…");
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
    "branches.merge": () => {
      const branch = deps.selectedBranch();
      if (branch) {
        confirmMerge(branch);
      }
    },
    "branches.pull": () =>
      void ctx.runAction("pulling", "pulled", () => pull(ctx.repo.root), ctx.conflictInterceptor),
    "branches.push": () => pushCurrent(),
    "branches.fetch": () =>
      void ctx.runAction("fetching", "fetched all remotes", () => fetchAll(ctx.repo.root)),
  };

  return { handlers };
}

/** Stash-panel actions. */
export function useStashActions(
  ctx: ControllerContext,
  deps: { selectedStash: () => StashEntry | undefined },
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
