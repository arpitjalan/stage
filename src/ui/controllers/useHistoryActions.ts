import {
  amendIntoCommit,
  cherryPick,
  dropCommit,
  fixupCommit,
  resetToCommit,
  revertCommit,
  squashCommit,
  type ResetMode,
} from "../../core/mutations";
import type { Commit, RepoActivity, StatusModel } from "../../core/types";
import { copyToClipboard } from "../lib/clipboard";
import type { BindingHandlers, ControllerContext } from "./context";

/**
 * Commits-panel history editing plus cherry-pick. Every action rewrites
 * history, so all are refused while another operation is in progress.
 */
export function useHistoryActions(
  ctx: ControllerContext,
  deps: {
    selectedCommit: () => Commit | undefined;
    activity: () => RepoActivity;
    status: () => StatusModel | null;
    stagedCount: () => number;
    /** True while a custom patch is being built (blocks history rewrites). */
    patchActive?: () => boolean;
    openRewordModal: (target: Commit) => Promise<void>;
  },
) {
  const guardHistory = (action: () => void) => {
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (C continue · x abort)");
      return;
    }
    // lazygit's rule while a custom patch is active: history rewrites would
    // orphan the patch's commit — the builder's own verbs (or a reset) first.
    if (deps.patchActive?.()) {
      ctx.showNotice("custom patch active — use ctrl+p (or reset it) first");
      return;
    }
    action();
  };

  const confirmDrop = (target: Commit) => {
    ctx.confirm(
      "Drop commit?",
      `Remove ${target.shortHash} "${target.subject}" from history (rebase).`,
      () =>
        ctx.runAction(
          `dropping ${target.shortHash}`,
          `dropped ${target.shortHash}`,
          () => dropCommit(ctx.repo.root, target.hash),
          ctx.conflictInterceptor,
        ),
    );
  };

  const squashSelected = (target: Commit, mode: "squash" | "fixup") => {
    void ctx.runAction(
      `${mode === "squash" ? "squashing" : "fixing up"} ${target.shortHash}`,
      `${mode === "squash" ? "squashed" : "fixed up"} ${target.shortHash} into its parent`,
      () =>
        mode === "squash"
          ? squashCommit(ctx.repo.root, target.hash)
          : fixupCommit(ctx.repo.root, target.hash),
      ctx.conflictInterceptor,
    );
  };

  const confirmAmendInto = (target: Commit) => {
    if (deps.stagedCount() === 0) {
      ctx.showNotice("nothing staged — stage the changes to amend first");
      return;
    }
    ctx.confirm(
      "Amend into commit?",
      `Meld staged changes into ${target.shortHash} "${target.subject}".`,
      () =>
        ctx.runAction(
          `amending into ${target.shortHash}`,
          `amended staged changes into ${target.shortHash}`,
          () => amendIntoCommit(ctx.repo.root, target.hash),
          (error) => {
            if (!ctx.conflictInterceptor(error)) {
              return false;
            }
            // The staged changes already left the index — they sit in the
            // temporary fixup! commit the paused rebase is replaying, and
            // aborting keeps that commit at HEAD. The generic conflict notice
            // would undersell what x does here.
            ctx.showNotice(
              "conflict — resolve, then C · x abort keeps your change as a fixup! commit",
            );
            return true;
          },
        ),
    );
  };

  const confirmRevert = (target: Commit) => {
    ctx.confirm(
      "Revert commit?",
      `Create a new commit reverting ${target.shortHash} "${target.subject}".`,
      () =>
        ctx.runAction(
          `reverting ${target.shortHash}`,
          `reverted ${target.shortHash}`,
          () => revertCommit(ctx.repo.root, target.hash),
          ctx.conflictInterceptor,
        ),
    );
  };

  /**
   * Reset onto any commit-ish. Takes the two fields it uses rather than a whole
   * Commit, so a tag's peeled target passes straight in. Guards itself: every
   * caller needs the same gate.
   */
  const openResetMenu = (target: { hash: string; shortHash: string }) => {
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (C continue · x abort)");
      return;
    }
    // A reset moves HEAD off the custom patch's anchor — same rule as
    // guardHistory (this menu self-gates, so the guard repeats here).
    if (deps.patchActive?.()) {
      ctx.showNotice("custom patch active — use ctrl+p (or reset it) first");
      return;
    }
    const runReset = (mode: ResetMode) =>
      ctx.runAction(`resetting (${mode})`, `reset (${mode}) to ${target.shortHash}`, () =>
        resetToCommit(ctx.repo.root, target.hash, mode),
      );
    ctx.openModal({
      kind: "menu",
      title: `Reset ${deps.status()?.branch.head ?? "HEAD"} to ${target.shortHash}`,
      selectedIndex: 0,
      items: [
        { label: "soft", description: "keep changes staged" },
        { label: "mixed", description: "keep changes unstaged" },
        { label: "hard", description: "DISCARD all changes", danger: true },
      ],
      onPick: (index) => {
        ctx.closeModal();
        const mode: ResetMode = index === 0 ? "soft" : index === 1 ? "mixed" : "hard";
        if (mode === "hard") {
          ctx.confirm(
            "Hard reset?",
            `Permanently discard everything after ${target.shortHash}, including working-tree changes.`,
            () => runReset("hard"),
          );
          return;
        }
        void runReset(mode);
      },
    });
  };

  /** Cherry-pick one commit (from the branch-log view) onto the current branch. */
  const cherryPickCommit = (target: Commit, currentBranch: string) => {
    guardHistory(() =>
      ctx.confirm(
        "Cherry-pick commit?",
        `Apply ${target.shortHash} "${target.subject}" onto ${currentBranch}.`,
        () =>
          ctx.runAction(
            `cherry-picking ${target.shortHash}`,
            `cherry-picked ${target.shortHash}`,
            () => cherryPick(ctx.repo.root, target.hash),
            ctx.conflictInterceptor,
          ),
      ),
    );
  };

  const handlers: BindingHandlers = {
    "commits.amendInto": () =>
      guardHistory(() => {
        const target = deps.selectedCommit();
        if (target) {
          confirmAmendInto(target);
        }
      }),
    "commits.reword": () =>
      guardHistory(() => {
        const target = deps.selectedCommit();
        if (target) {
          void deps.openRewordModal(target);
        }
      }),
    "commits.squash": () =>
      guardHistory(() => {
        const target = deps.selectedCommit();
        if (target) {
          squashSelected(target, "squash");
        }
      }),
    "commits.fixup": () =>
      guardHistory(() => {
        const target = deps.selectedCommit();
        if (target) {
          squashSelected(target, "fixup");
        }
      }),
    "commits.drop": () =>
      guardHistory(() => {
        const target = deps.selectedCommit();
        if (target) {
          confirmDrop(target);
        }
      }),
    "commits.revert": () =>
      guardHistory(() => {
        const target = deps.selectedCommit();
        if (target) {
          confirmRevert(target);
        }
      }),
    "commits.yank": () => {
      const target = deps.selectedCommit();
      if (target) {
        copyToClipboard(target.hash);
        ctx.showNotice(`yanked ${target.shortHash}`);
      }
    },
    // openResetMenu guards itself.
    "commits.reset": () => {
      const target = deps.selectedCommit();
      if (target) {
        openResetMenu(target);
      }
    },
  };

  return { handlers, cherryPickCommit, openResetMenu };
}
