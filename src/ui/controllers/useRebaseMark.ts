import { useState } from "react";
import type { Commit } from "../../core/types";
import type { ControllerContext } from "./context";

interface Mark {
  hash: string;
  shortHash: string;
}

/**
 * The rebase-base mark (lazygit's B mark-base-commit). One commit on the current
 * branch is marked as the EXCLUSIVE lower bound of a branch rebase: the range
 * strictly ABOVE it replays onto the target (`rebase --onto <target> <mark>`),
 * the only route to `--onto` in this UI. State lives here (the useCherryPickBuffer
 * shape); the shell wires B to `toggle`, reads `hash`/`shortHash` for the row
 * banner and title indicator, and joins `clearForEsc` to the esc peel stack. The
 * branch rebase menu reads the mark via getters and clears it on clean success.
 */
export function useRebaseMark(ctx: ControllerContext) {
  const [mark, setMark] = useState<Mark | null>(null);

  /** Toggle the mark onto `commit`: the SAME commit unmarks; a different one
   *  moves the mark. Marking HEAD is refused — an empty `mark..HEAD` range would
   *  reset the branch to the target, which is reset territory, not rebase. */
  const toggle = (commit: Commit, isHead: boolean) => {
    if (mark?.hash === commit.hash) {
      setMark(null);
      return;
    }
    if (isHead) {
      ctx.showNotice("nothing above HEAD to rebase");
      return;
    }
    setMark({ hash: commit.hash, shortHash: commit.shortHash });
  };

  const reset = () => setMark(null);

  /** Esc's peel step (after the copy buffer, before the path filter): clear a
   *  VISIBLE mark. Returns whether it consumed the key (the clearForEsc
   *  contract) — no mark declines, so esc keeps peeling the panel. */
  const clearForEsc = (): boolean => {
    if (mark !== null) {
      setMark(null);
      return true;
    }
    return false;
  };

  return {
    hash: mark?.hash ?? null,
    shortHash: mark?.shortHash ?? null,
    toggle,
    reset,
    clearForEsc,
  };
}
