import { useMemo, useState } from "react";
import { cherryPickCommits, type CherryPickResult } from "../../core/mutations";
import type { Commit, RepoActivity } from "../../core/types";
import type { ControllerContext } from "./context";

/** Which commit-list surface the buffer was copied from. Copying from a
 *  different one silently resets first — order and positions matter across
 *  lists, so a mixed-source buffer would paste in a meaningless order. */
export type CherryPickSource = "commits" | "log" | "reflog";

interface CopyBuffer {
  /** Buffered commits in LIST order (git log order), not copy order. */
  commits: Commit[];
  source: CherryPickSource | null;
  /** True after a clean paste: the tint/count hide but V re-pastes the same
   *  set (lazygit's DidPaste, for multi-branch backports). The next C clears
   *  the stale buffer first; ctrl+r clears fully. */
  didPaste: boolean;
}

const EMPTY_BUFFER: CopyBuffer = { commits: [], source: null, didPaste: false };

const pluralCommits = (count: number) => `${count} commit${count === 1 ? "" : "s"}`;

/**
 * The cherry-pick copy buffer (lazygit's C copy · V paste · ctrl+r reset). Copy
 * commits from any commit-list surface into a buffer, then paste the whole set
 * onto HEAD from the commits panel. Buffer state lives here; the shell wires the
 * per-context copy/paste/reset keys to these functions (the log.pick idiom) and
 * reads `copiedHashes`/`count` for the sha tint and title count.
 */
export function useCherryPickBuffer(
  ctx: ControllerContext,
  deps: {
    activity: () => RepoActivity;
    /** True while a custom patch is being built (blocks the paste, like a
     *  history rewrite). */
    patchActive?: () => boolean;
    /** The branch the paste lands on, for the confirm message. */
    currentBranch: () => string;
  },
) {
  const [buffer, setBuffer] = useState<CopyBuffer>(EMPTY_BUFFER);

  /**
   * Toggle a selection into the buffer. If every commit in `selection` is
   * already buffered, they are removed; otherwise they are all added. The
   * result is re-filtered against `fullList` so the buffer stays in list order
   * regardless of copy order (lazygit re-filters against the current list on
   * every Add). Copying from a different source, or after a paste, starts fresh.
   */
  const copy = (source: CherryPickSource, selection: Commit[], fullList: Commit[]) => {
    if (selection.length === 0) {
      return;
    }
    setBuffer((prev) => {
      const fresh = prev.didPaste || (prev.source !== null && prev.source !== source);
      const hashes = fresh ? new Set<string>() : new Set(prev.commits.map((c) => c.hash));
      const selHashes = selection.map((c) => c.hash);
      const allBuffered = selHashes.every((h) => hashes.has(h));
      for (const h of selHashes) {
        if (allBuffered) {
          hashes.delete(h);
        } else {
          hashes.add(h);
        }
      }
      const commits = fullList.filter((c) => hashes.has(c.hash));
      return { commits, source: commits.length > 0 ? source : null, didPaste: false };
    });
  };

  const reset = () => {
    if (buffer.commits.length > 0 || buffer.didPaste) {
      setBuffer(EMPTY_BUFFER);
    }
  };

  /** Esc's last step (after range/filter): clear a VISIBLE buffer only. Returns
   *  whether it consumed the key — a hidden (didPaste) or empty buffer does not,
   *  so esc keeps peeling the panel. */
  const clearForEsc = (): boolean => {
    if (buffer.commits.length > 0 && !buffer.didPaste) {
      setBuffer(EMPTY_BUFFER);
      return true;
    }
    return false;
  };

  const paste = () => {
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (C continue · x abort)");
      return;
    }
    if (deps.patchActive?.()) {
      ctx.showNotice("custom patch active — use ctrl+p (or reset it) first");
      return;
    }
    const picks = buffer.commits;
    if (picks.length === 0) {
      ctx.showNotice("nothing copied — C copies commits, then V pastes");
      return;
    }
    const branch = deps.currentBranch();
    const top = picks[0]!;
    const message =
      picks.length === 1
        ? `Apply ${top.shortHash} "${top.subject}" onto ${branch}.`
        : `Apply ${pluralCommits(picks.length)} (${top.shortHash} "${top.subject}" …) onto ${branch}.`;
    ctx.confirm(`Cherry-pick ${pluralCommits(picks.length)}?`, message, () => {
      const hasMerge = picks.some((c) => c.parents.length > 1);
      // Buffer is newest-first (panel order); git replays in argument order, so
      // reverse to oldest-first to reproduce the source history.
      const shas = picks.map((c) => c.hash).reverse();
      let result: CherryPickResult | null = null;
      return ctx
        .runAction(
          `cherry-picking ${pluralCommits(picks.length)}`,
          `cherry-picked ${pluralCommits(picks.length)}`,
          async () => {
            result = await cherryPickCommits(ctx.repo.root, shas, { hasMerge });
          },
          ctx.conflictInterceptor,
          () =>
            result?.outcome === "popConflict"
              ? `cherry-picked ${pluralCommits(picks.length)} — stash pop conflicted, stash kept`
              : null,
        )
        .then(() => {
          // The picks LANDED (clean or pop-conflict) — hide the buffer but keep
          // it pastable (didPaste). A PICK conflict throws inside runAction, so
          // `result` stays null and the buffer is kept visible for a re-paste
          // after abort.
          if (result !== null) {
            setBuffer((prev) => ({ ...prev, didPaste: true }));
          }
        });
    });
  };

  /** Copied shas for the row tint — empty while hidden (didPaste). */
  const copiedHashes = useMemo(
    () => (buffer.didPaste ? new Set<string>() : new Set(buffer.commits.map((c) => c.hash))),
    [buffer],
  );
  /** Buffer size for the panel title — 0 while hidden (didPaste). */
  const count = buffer.didPaste ? 0 : buffer.commits.length;

  return { copy, paste, reset, clearForEsc, copiedHashes, count };
}
