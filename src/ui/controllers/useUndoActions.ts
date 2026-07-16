import { undoCheckout, undoHardReset, undoSoftReset } from "../../core/mutations";
import { loadReflog, nextRedoAction, nextUndoAction, type ReflogAction } from "../../core/reflog";
import type { RepoActivity } from "../../core/types";
import type { BindingHandlers, ControllerContext } from "./context";

/**
 * Reflog undo/redo (lazygit's z): read the reflog fresh at keypress, walk it
 * for the target action (core/reflog.ts), and invert it behind a TYPED
 * confirm — the modal says exactly which mechanism will run. Undos tag
 * themselves in the reflog (GIT_REFLOG_ACTION), which is what makes repeated
 * z unwind action by action.
 */
export function useUndoActions(
  ctx: ControllerContext,
  deps: {
    activity: () => RepoActivity;
    /** True while a custom patch is being built (a hard reset would orphan it). */
    patchActive?: () => boolean;
  },
) {
  const shortHash = (sha: string) => sha.slice(0, 7);

  /** What inverting `action` will do, as (title, message, mutation). Undo
   *  moves toward `from`; redo replays toward `to` — and a redone commit
   *  must HARD reset (the soft-undone changes are already back in the
   *  index/worktree; lazygit's split). */
  const inversion = (action: ReflogAction, tag: "undo" | "redo") => {
    const target = tag === "undo" ? action.from : action.to;
    if (action.kind === "checkout") {
      return {
        message: `Check out ${target}.`,
        run: () => undoCheckout(ctx.repo.root, target, tag),
      };
    }
    if (action.kind === "commit" && tag === "undo") {
      return {
        message: `Soft-reset to ${shortHash(target)} — the changes return to the index.`,
        run: () => undoSoftReset(ctx.repo.root, target, tag),
      };
    }
    // Undoing a rebase, or redoing a commit/rebase: a hard reset, with dirty
    // tracked files autostashed around it.
    return {
      message: `Hard-reset to ${shortHash(target)} (uncommitted changes are autostashed).`,
      run: () => undoHardReset(ctx.repo.root, target, tag),
    };
  };

  const run = async (tag: "undo" | "redo") => {
    // Same gate as every history rewrite: mid-operation the reflog shows the
    // operation's own intermediate states. lazygit refuses rebase/merge/
    // cherry-pick/revert; our activity gate ALSO covers bisecting — stricter
    // on purpose. A hard reset would orphan an active custom patch.
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (C continue · x abort)");
      return;
    }
    if (deps.patchActive?.()) {
      ctx.showNotice("custom patch active — use ctrl+p (or reset it) first");
      return;
    }
    const entries = await loadReflog(ctx.repo.root);
    const action = tag === "undo" ? nextUndoAction(entries) : nextRedoAction(entries);
    if (!action || action.kind === "currentRebase") {
      // currentRebase should be unreachable past the activity gate; refusing
      // beats guessing if a stale marker ever lets it through.
      ctx.showNotice(`nothing to ${tag}`);
      return;
    }
    const target = tag === "undo" ? action.from : action.to;
    if (target === "") {
      // The oldest reflog entry has no "before" — the walk ran off the end.
      ctx.showNotice(`nothing to ${tag}`);
      return;
    }
    const { message, run: mutate } = inversion(action, tag);
    const done = tag === "undo" ? "undone" : "redone";
    ctx.confirm(tag === "undo" ? "Undo?" : "Redo?", message, () =>
      ctx.runAction(`${tag}ing`, done, mutate, (error) => {
        // The pop-conflict is a "done, but" — the reset landed and only the
        // restore conflicted. The ⚠ tone (runAction's autostash idiom), not
        // the ✗ error glyph, which would contradict "done".
        if (error instanceof Error && error.message.includes("original kept in stash")) {
          ctx.showNotice(`⚠ ${error.message}`);
          return true;
        }
        return false;
      }),
    );
  };

  const handlers: BindingHandlers = {
    "global.undo": () => void run("undo"),
    "global.redo": () => void run("redo"),
  };

  return { handlers };
}
