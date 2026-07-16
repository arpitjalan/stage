import { useRef } from "react";
import { logAction } from "../../core/cmdlog";
import { commit, commitMessage, headCommitMessage, rewordCommit } from "../../core/mutations";
import type { Commit } from "../../core/types";
import type { ControllerContext } from "./context";

export type CommitKind = "commit" | "amend" | "reword";

/** Per-kind copy in one place instead of scattered ternaries. */
export const COMMIT_KIND_META: Record<CommitKind, { cta: string; doneVerb: string }> = {
  commit: { cta: "commit", doneVerb: "committed" },
  amend: { cta: "amend", doneVerb: "amended" },
  reword: { cta: "reword", doneVerb: "reworded" },
};

/**
 * Owns the commit-message modal lifecycle: opening (commit / amend / reword
 * prefills) and submission. The message editor itself is the CommitModal
 * component; the shell renders it from the active-modal union.
 */
export function useCommitController(
  ctx: ControllerContext,
  deps: {
    stagedCount: () => number;
    hasCommits: () => boolean;
    /** Reload the staging editor when a commit consumed its content. */
    onCommitted: () => Promise<void>;
  },
) {
  const openBusyRef = useRef(false);
  const submitBusyRef = useRef(false);

  const openCommitModal = async (amend: boolean) => {
    if (openBusyRef.current) {
      return;
    }
    if (!amend && deps.stagedCount() === 0) {
      ctx.showNotice("nothing staged to commit");
      return;
    }
    if (amend && !deps.hasCommits()) {
      ctx.showNotice("no commit to amend");
      return;
    }
    openBusyRef.current = true;
    try {
      const initial = amend ? await headCommitMessage(ctx.repo.root) : "";
      ctx.openModal({ kind: "commit", mode: amend ? "amend" : "commit", initial });
    } catch (error) {
      // Prefill failed (commitMessage throws on non-missing-ref errors): a
      // notice, not a BLANK editor that invites overwriting the real message.
      ctx.reportError(error);
    } finally {
      openBusyRef.current = false;
    }
  };

  /** lazygit's `w` (HandleWIPCommitPress): prefill "WIP", skip hooks. */
  const openWipCommitModal = () => {
    if (deps.stagedCount() === 0) {
      ctx.showNotice("nothing staged to commit");
      return;
    }
    ctx.openModal({ kind: "commit", mode: "commit", initial: "WIP", skipHooks: true });
  };

  const openRewordModal = async (target: Commit) => {
    if (openBusyRef.current) {
      return;
    }
    openBusyRef.current = true;
    try {
      const initial = await commitMessage(ctx.repo.root, target.hash);
      ctx.openModal({ kind: "commit", mode: "reword", sha: target.hash, initial });
    } catch (error) {
      ctx.reportError(error);
    } finally {
      openBusyRef.current = false;
    }
  };

  // Close the modal only after git succeeds: a failed commit (pre-commit hook,
  // gpg) must keep the editor open so the typed message survives. The busy
  // guard stops a second Ctrl+S from double-committing while the first runs.
  const submitCommit = async (
    mode: CommitKind,
    sha: string | undefined,
    message: string,
    skipHooks = false,
  ) => {
    if (submitBusyRef.current) {
      return;
    }
    submitBusyRef.current = true;
    // Submits bypass runAction (the modal owns the notice flow), so the
    // command log's action line is written here.
    logAction(mode === "reword" ? "rewording" : mode === "amend" ? "amending" : "committing");
    try {
      if (mode === "reword" && sha) {
        await rewordCommit(ctx.repo.root, sha, message);
      } else {
        await commit(ctx.repo.root, message, { amend: mode === "amend", skipHooks });
      }
      ctx.closeModal();
      ctx.showNotice(`${COMMIT_KIND_META[mode].doneVerb}: ${message.split("\n")[0]!.slice(0, 60)}`);
      ctx.bumpRefresh();
      await deps.onCommitted();
    } catch (error) {
      // Never dismiss on failure: the typed message must survive.
      ctx.reportError(error);
    } finally {
      submitBusyRef.current = false;
    }
  };

  return { openCommitModal, openWipCommitModal, openRewordModal, submitCommit };
}
