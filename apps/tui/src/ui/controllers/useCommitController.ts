import { useRef } from "react";
import { logAction } from "../../core/cmdlog";
import { commit, commitMessage, headCommitMessage, rewordCommit } from "../../core/mutations";
import { headHash } from "../../core/repo";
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
    /** Terminal handover (the shell's runExternal): suspends, blocks, resumes.
     *  REQUIRED: optional would make a forgotten wiring a silent dead key. */
    runInTerminal: (command: string, options: { suspend: boolean }) => Promise<void>;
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

  /**
   * lazygit's C: commit through $EDITOR instead of the modal. git owns the
   * message from here — which is the point, since commit.template and the
   * prepare-commit-msg hook's output only ever reach a human this way.
   *
   * lazygit cannot tell whether the commit happened (its own comment in
   * working_tree_helper.go); we can, so we do: HEAD before and after is the
   * only honest answer when the editor's exit code says nothing about git.
   *
   * Runs OUTSIDE the mutation queue, the second sanctioned exception to that
   * invariant (see runCustomShellCommand): runExternal drains the queue first,
   * and spawnSync blocks the JS thread for as long as the editor is open, so
   * no watcher refresh or keypress can enqueue a write underneath it.
   */
  const commitInEditor = async () => {
    if (deps.stagedCount() === 0) {
      ctx.showNotice("nothing staged to commit");
      return;
    }
    if (openBusyRef.current) {
      return;
    }
    openBusyRef.current = true;
    try {
      const before = await headHash(ctx.repo.root);
      logAction("committing");
      await deps.runInTerminal("git commit", { suspend: true });
      const after = await headHash(ctx.repo.root);
      if (after !== null && after !== before) {
        const message = await commitMessage(ctx.repo.root, "HEAD");
        ctx.showNotice(`committed: ${message.split("\n")[0]!.slice(0, 60)}`);
      } else {
        // An empty message, :cq, or a failing hook all land here; git already
        // said which on the terminal it had.
        ctx.showNotice("commit aborted — nothing committed");
      }
      ctx.bumpRefresh();
      await deps.onCommitted();
    } catch (error) {
      ctx.reportError(error);
    } finally {
      openBusyRef.current = false;
    }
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

  return { openCommitModal, openWipCommitModal, commitInEditor, openRewordModal, submitCommit };
}
