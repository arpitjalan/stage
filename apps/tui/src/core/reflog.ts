import { runGit } from "./gitRunner";

/**
 * Reflog-based undo/redo, lazygit's algorithm (undo_controller.go) ported
 * verbatim: walk HEAD's reflog newest-first, classify each entry's message
 * into a typed user action, and maintain a skip counter fed by the entries
 * our own undos/redos wrote (they run under GIT_REFLOG_ACTION, so they tag
 * themselves). Pressing undo N times unwinds N user actions; redo walks back.
 *
 * Reflog messages are written by git's plumbing and never localized, so the
 * message regexes are stable — the same reasoning that lets lazygit ship
 * them. They are ported EXACTLY; loosening one would classify actions git
 * never meant.
 */

export interface ReflogEntry {
  sha: string;
  /** Abbreviated commit hash (%h) — the reflog VIEW's row identity/label. */
  shortHash: string;
  /** The COMMIT's subject (%s), distinct from %gs the reflog subject. The
   *  action confirms embed it, so a reflog row must show the commit's subject
   *  there or the confirm text lies. */
  subject: string;
  /** Parent hashes (%P), oldest-branch-first; empty for a root commit. Carried
   *  so a merge copied from the reflog panel cherry-picks with -m1 — without it
   *  the adapted Commit reports no parents and git refuses the merge (128). */
  parents: string[];
  message: string;
}

export type ReflogActionKind = "checkout" | "commit" | "rebase" | "currentRebase";

/** One undoable user action: `from` = where HEAD was before it, `to` = after. */
export interface ReflogAction {
  kind: ReflogActionKind;
  from: string;
  to: string;
}

/** Our undo/redo reflog tags (lazygit's `[lazygit undo]` shape). The
 *  mutations set GIT_REFLOG_ACTION to these, which git prefixes verbatim. */
export const UNDO_REFLOG_ACTION = "[stage undo]";
export const REDO_REFLOG_ACTION = "[stage redo]";

const UNDO_TAG = /^\[stage undo\]/;
const REDO_TAG = /^\[stage redo\]/;
// A finished OR aborted rebase closes a start..end span. An aborted one
// yields from === to (HEAD returned where it started), which the walk skips —
// aborted rebases are correctly non-actions.
const REBASE_END = /^rebase (-i )?\((abort|finish)\)/;
const REBASE_START = /^rebase (-i )?\(start\)/;
const CHECKOUT = /^checkout: moving from (\S+) to (\S+)/;
// Everything that MOVES the branch tip forward-ish and undoes as a soft
// reset: commits (incl. amend), resets, pulls — lazygit's exact class.
const COMMIT_ISH = /^commit|^reset: moving to|^pull/;

/**
 * Branch names in the order HEAD last moved to them, newest first — lazygit's
 * branch "recency" (branch_loader.go obtainReflogBranches). Subjects only, so
 * it stays one cheap spawn next to loadReflog's richer per-commit parse; 128
 * (unborn HEAD, no reflog) is simply "no recency data".
 */
export async function loadCheckoutOrder(root: string, limit = 500): Promise<string[]> {
  const result = await runGit(["reflog", "--format=%gs", "-n", String(limit)], {
    cwd: root,
    acceptExitCodes: [0, 128],
  });
  if (result.exitCode !== 0) {
    return [];
  }
  const seen = new Set<string>();
  for (const line of result.stdout.split("\n")) {
    const target = CHECKOUT.exec(line)?.[2];
    // A detached checkout records a sha as the target; it is simply never a
    // branch name, so the caller's membership test drops it.
    if (target) {
      seen.add(target);
    }
  }
  return [...seen];
}

/**
 * The HEAD reflog, newest first. 128 tolerated: an unborn HEAD has no reflog
 * yet ("does not have any commits"), which is simply "nothing to undo".
 */
export async function loadReflog(root: string, limit = 500): Promise<ReflogEntry[]> {
  // `git reflog` is `git log -g`, so the commit placeholders resolve per entry
  // (zero extra spawns). Fields split at the FIRST FOUR NULs: %H/%h/%P are
  // fixed-charset (hex, spaces) and %s CANNOT hold a NUL (git refuses NUL in
  // commit objects) or a newline (%s IS the first line), so only %gs —
  // free-form, a commit entry embeds the commit subject — can carry stray
  // bytes, which is why it stays LAST. Records are newline-separated (reflog
  // messages are single-line by construction).
  const result = await runGit(
    ["reflog", `--format=%H%x00%h%x00%s%x00%P%x00%gs`, "-n", String(limit)],
    { cwd: root, acceptExitCodes: [0, 128] },
  );
  if (result.exitCode !== 0) {
    return [];
  }
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const nul1 = line.indexOf("\0");
      const nul2 = nul1 < 0 ? -1 : line.indexOf("\0", nul1 + 1);
      const nul3 = nul2 < 0 ? -1 : line.indexOf("\0", nul2 + 1);
      const nul4 = nul3 < 0 ? -1 : line.indexOf("\0", nul3 + 1);
      if (nul4 < 0) {
        return [];
      }
      const parents = line.slice(nul3 + 1, nul4);
      return [
        {
          sha: line.slice(0, nul1),
          shortHash: line.slice(nul1 + 1, nul2),
          subject: line.slice(nul2 + 1, nul3),
          parents: parents === "" ? [] : parents.split(" "),
          message: line.slice(nul4 + 1),
        },
      ];
    });
}

/**
 * The counter walk (lazygit's parseReflogForActions): yields each USER action
 * with the number of unconsumed undo tags seen above it. `[stage undo]`
 * entries increment the counter, `[stage redo]` decrement, and every user
 * action visited decrements it once consumed — so `counter === 0` marks the
 * newest not-yet-undone action, `counter === 1` the most recently undone one.
 * A rebase start..end span collapses into ONE action; a start with no end
 * above it means we are INSIDE a rebase (kind currentRebase).
 */
function* walkUserActions(
  entries: readonly ReflogEntry[],
): Generator<{ counter: number; action: ReflogAction }> {
  let counter = 0;
  let rebaseEndSha = "";
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    // `from` = the sha HEAD sat on before this action = the NEXT (older) entry.
    const from = entries[index + 1]?.sha ?? "";
    let action: ReflogAction | null = null;

    if (rebaseEndSha === "") {
      if (UNDO_TAG.test(entry.message)) {
        counter += 1;
      } else if (REDO_TAG.test(entry.message)) {
        counter -= 1;
      } else if (REBASE_END.test(entry.message)) {
        rebaseEndSha = entry.sha;
      } else {
        const checkout = CHECKOUT.exec(entry.message);
        if (checkout) {
          action = { kind: "checkout", from: checkout[1]!, to: checkout[2]! };
        } else if (COMMIT_ISH.test(entry.message)) {
          action = { kind: "commit", from, to: entry.sha };
        } else if (REBASE_START.test(entry.message)) {
          // A start with no finish/abort above it: we are inside this rebase.
          // `to` stays empty like lazygit's — the kind is refused, never run.
          action = { kind: "currentRebase", from, to: "" };
        }
      }
    } else if (REBASE_START.test(entry.message)) {
      action = { kind: "rebase", from, to: rebaseEndSha };
      rebaseEndSha = "";
    }

    if (action !== null) {
      // From === to is a non-action (an aborted rebase, a same-ref checkout).
      if (action.kind !== "currentRebase" && action.from === action.to) {
        continue;
      }
      yield { counter, action };
      counter -= 1;
    }
  }
}

/** The action `z` would invert: the newest user action not already undone. */
export function nextUndoAction(entries: readonly ReflogEntry[]): ReflogAction | null {
  for (const { counter, action } of walkUserActions(entries)) {
    if (counter === 0) {
      return action;
    }
  }
  return null;
}

/** The action `Z` would replay: the most recently undone one — null when the
 *  newest user action was never undone (nothing to redo). */
export function nextRedoAction(entries: readonly ReflogEntry[]): ReflogAction | null {
  for (const { counter, action } of walkUserActions(entries)) {
    if (counter === 0) {
      return null;
    }
    if (counter === 1) {
      return action;
    }
  }
  return null;
}
