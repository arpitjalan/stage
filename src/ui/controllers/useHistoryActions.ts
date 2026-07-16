import {
  amendIntoCommit,
  cherryPick,
  dropCommit,
  editCommitRange,
  fixupCommit,
  resetToCommit,
  revertCommit,
  revertCommits,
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
    /** Range selection (panel order, newest first); null = none active. */
    selectedRangeCommits?: () => Commit[] | null;
    /** Drop the active range (called when a range verb actually runs). */
    clearRange?: () => void;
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

  /** The active multi-commit range, or null (no range / a one-row range —
   *  which falls through to the single-commit paths, anchor cleared). */
  const activeRange = (): Commit[] | null => {
    const range = deps.selectedRangeCommits?.() ?? null;
    if (range !== null && range.length <= 1) {
      deps.clearRange?.();
      return null;
    }
    return range;
  };

  /** "3 commits (abc1234‥def5678)" — ranges are contiguous panel rows, so
   *  first/last name the span. */
  const spanLabel = (targets: Commit[]) =>
    `${targets.length} commits (${targets[0]!.shortHash}‥${targets[targets.length - 1]!.shortHash})`;

  const confirmDropRange = (targets: Commit[]) => {
    ctx.confirm("Drop commits?", `Remove ${spanLabel(targets)} from history (one rebase).`, () => {
      deps.clearRange?.();
      return ctx.runAction(
        `dropping ${targets.length} commits`,
        `dropped ${targets.length} commits`,
        () =>
          editCommitRange(
            ctx.repo.root,
            targets.map((commit) => commit.hash),
            "drop",
          ),
        ctx.conflictInterceptor,
      );
    });
  };

  /** Meld the whole span into the commit below it — lazygit's range squash.
   *  Confirmed (unlike the single squash) because it rewrites N commits. */
  const confirmSquashRange = (targets: Commit[], mode: "squash" | "fixup") => {
    ctx.confirm(
      `${mode === "squash" ? "Squash" : "Fix up"} commits?`,
      `Meld ${spanLabel(targets)} into the commit below the selection${
        mode === "fixup" ? ", discarding their messages" : ""
      }.`,
      () => {
        deps.clearRange?.();
        return ctx.runAction(
          `${mode === "squash" ? "squashing" : "fixing up"} ${targets.length} commits`,
          `${mode === "squash" ? "squashed" : "fixed up"} ${targets.length} commits`,
          () =>
            editCommitRange(
              ctx.repo.root,
              targets.map((commit) => commit.hash),
              mode,
            ),
          ctx.conflictInterceptor,
        );
      },
    );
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

  /** lazygit reverts the whole span (its revert is range-capable); a `t`
   *  under a highlight that only reverted the cursor would lie. */
  const confirmRevertRange = (targets: Commit[]) => {
    ctx.confirm(
      "Revert commits?",
      `Create ${targets.length} new commits reverting ${spanLabel(targets)}, newest first.`,
      () => {
        deps.clearRange?.();
        return ctx.runAction(
          `reverting ${targets.length} commits`,
          `reverted ${targets.length} commits`,
          () =>
            revertCommits(
              ctx.repo.root,
              targets.map((commit) => commit.hash),
            ),
          ctx.conflictInterceptor,
        );
      },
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
    // Reset is single-target by nature; drop an active range so the menu
    // doesn't open under a highlight suggesting a multi-commit operation.
    deps.clearRange?.();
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
        const range = activeRange();
        if (range) {
          confirmSquashRange(range, "squash");
          return;
        }
        const target = deps.selectedCommit();
        if (target) {
          squashSelected(target, "squash");
        }
      }),
    "commits.fixup": () =>
      guardHistory(() => {
        const range = activeRange();
        if (range) {
          confirmSquashRange(range, "fixup");
          return;
        }
        const target = deps.selectedCommit();
        if (target) {
          squashSelected(target, "fixup");
        }
      }),
    "commits.drop": () =>
      guardHistory(() => {
        const range = activeRange();
        if (range) {
          confirmDropRange(range);
          return;
        }
        const target = deps.selectedCommit();
        if (target) {
          confirmDrop(target);
        }
      }),
    "commits.revert": () =>
      guardHistory(() => {
        const range = activeRange();
        if (range) {
          confirmRevertRange(range);
          return;
        }
        const target = deps.selectedCommit();
        if (target) {
          confirmRevert(target);
        }
      }),
    "commits.yank": () => {
      // Through activeRange so a one-row range collapses (anchor cleared)
      // exactly like every other range verb.
      const range = activeRange();
      if (range) {
        // Newline-joined, panel order — pasteable into `git rebase`/scripts.
        copyToClipboard(range.map((commit) => commit.hash).join("\n"));
        ctx.showNotice(`yanked ${range.length} shas`);
        return;
      }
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
