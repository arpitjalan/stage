/**
 * Non-interactive interactive-rebase: stage computes the todo list itself and
 * injects it through GIT_SEQUENCE_EDITOR (the same trick lazygit uses). The
 * "editor" is `cp <our-todo-file>` — git invokes it as `<editor> <todo-path>`,
 * so cp overwrites git's generated todo with ours. GIT_EDITOR is either `true`
 * (accept git's default message, e.g. the combined message of a squash) or
 * another `cp` when the caller supplies a message (reword).
 */

import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { peelFixupSubject } from "./fixup";
import { checkedRev, revArgs, runGit, runGitText, type GitResult } from "./gitRunner";
import { shellQuote } from "./shell";

export type HistoryAction = "reword" | "squash" | "fixup" | "drop";

/**
 * A planner refusal ("cannot edit a merge commit", …) — a domain rule, not a
 * git process failure. Distinct from GitError so nothing that inspects
 * argv/exitCode/stderr can mistake a refused plan for a failed spawn.
 */
export class PlanError extends Error {}

export interface RebasePlan {
  /** Either ["<base-sha>"] or ["--root"]. */
  baseArgs: string[];
  /** The full todo file contents (one instruction per line). */
  todo: string;
}

interface CommitWithParents {
  sha: string;
  parents: string[];
}

/** `git rev-list --parents` rows: "<sha> [parent...]" per line. */
async function revListParents(root: string, args: string[]): Promise<CommitWithParents[]> {
  const raw = await runGitText(["rev-list", "--parents", ...args], { cwd: root });
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, ...parents] = line.split(" ");
      return { sha: sha!, parents };
    });
}

/**
 * Plan the rebase that applies `action` to one commit: which base to rebase
 * onto and the todo that replays every commit from there to HEAD. Returns an
 * error string for plans git cannot execute. Merge commits are refused — a
 * flat pick-list todo without --rebase-merges would silently linearize them.
 */
export async function planCommitRebase(
  root: string,
  sha: string,
  action: HistoryAction,
): Promise<RebasePlan | { error: string }> {
  const target = await resolveRebaseTarget(root, sha, "cannot edit a merge commit");
  if ("error" in target) {
    return target;
  }

  let baseSha: string | undefined;
  if (action === "fixup" || action === "squash") {
    // The target melds INTO its parent, so the parent must be replayed too.
    const parentSha = target.parents[0];
    if (!parentSha) {
      return { error: "cannot squash the root commit into anything" };
    }
    const [parent] = await revListParents(root, ["--no-walk", parentSha]);
    if (parent && parent.parents.length > 1) {
      return { error: "cannot squash into a merge commit" };
    }
    baseSha = parent?.parents[0];
  } else {
    baseSha = target.parents[0];
  }

  const validated = await validatedReplayRange(root, sha, baseSha);
  if ("error" in validated) {
    return validated;
  }

  const todo = `${validated.range
    .map((entry) => (entry.sha === sha ? `${action} ${entry.sha}` : `pick ${entry.sha}`))
    .join("\n")}\n`;

  return { baseArgs: validated.baseArgs, todo };
}

/**
 * Plan the one-step move of `sha` toward HEAD ("up") or away from it ("down")
 * — lazygit's moveUp/moveDownCommit as a single planned rebase. "down" swaps
 * the target with its parent (the base becomes the grandparent); "up" swaps it
 * with its child (base = the target's parent). Refuses merges and the two ends
 * of history, and reuses validatedReplayRange's on-branch + merge-free
 * guarantees, so a refused plan touches nothing.
 */
export async function planMoveCommit(
  root: string,
  sha: string,
  direction: "up" | "down",
): Promise<RebasePlan | { error: string }> {
  const target = await resolveRebaseTarget(root, sha, "cannot move a merge commit");
  if ("error" in target) {
    return target;
  }

  let baseSha: string | undefined;
  if (direction === "down") {
    // Swapping with the parent replays the parent too, so the base is the
    // grandparent (undefined → --root). A merge parent needs no special check:
    // it sits inside the replay range, which validatedReplayRange refuses when
    // the range bears a merge.
    const parentSha = target.parents[0];
    if (!parentSha) {
      return { error: "already the oldest commit" };
    }
    const [parent] = await revListParents(root, ["--no-walk", parentSha]);
    baseSha = parent?.parents[0];
  } else {
    // Swapping with the child replays from the target's parent up (undefined →
    // --root, so moving the root commit up is legal).
    baseSha = target.parents[0];
  }

  const validated = await validatedReplayRange(root, sha, baseSha);
  if ("error" in validated) {
    return validated;
  }

  // The range is oldest-first, so up = toward the tail (higher index), down =
  // toward the head. Out-of-range partner means the target is already at that
  // end of history.
  const index = validated.range.findIndex((entry) => entry.sha === sha);
  const partner = direction === "up" ? index + 1 : index - 1;
  if (partner >= validated.range.length) {
    return { error: "already the newest commit" };
  }
  if (partner < 0) {
    return { error: "already the oldest commit" };
  }

  const order = validated.range.map((entry) => entry.sha);
  [order[index], order[partner]] = [order[partner]!, order[index]!];
  const todo = `${order.map((entrySha) => `pick ${entrySha}`).join("\n")}\n`;

  return { baseArgs: validated.baseArgs, todo };
}

/**
 * Resolve one commit and refuse merges — the shared prologue of every
 * planner, so target-resolution rules can never drift between actions.
 * `mergeError` names the refused action for the notice.
 */
async function resolveRebaseTarget(
  root: string,
  sha: string,
  mergeError: string,
): Promise<CommitWithParents | { error: string }> {
  const [target] = await revListParents(root, ["--no-walk", sha]);
  if (!target) {
    return { error: "commit not found" };
  }
  if (target.parents.length > 1) {
    return { error: mergeError };
  }
  return target;
}

/**
 * The base..HEAD replay range with the planner's shared validations: the
 * target must be on the current branch and the range must be merge-free (a
 * flat pick-list todo without --rebase-merges would silently linearize).
 */
async function validatedReplayRange(
  root: string,
  sha: string,
  baseSha: string | undefined,
): Promise<{ baseArgs: string[]; range: CommitWithParents[] } | { error: string }> {
  const baseArgs = baseSha ? [baseSha] : ["--root"];
  const range = await revListParents(
    root,
    baseSha ? ["--reverse", `${baseSha}..HEAD`] : ["--reverse", "HEAD"],
  );
  if (!range.some((entry) => entry.sha === sha)) {
    return { error: "commit is not on the current branch" };
  }
  if (range.some((entry) => entry.parents.length > 1)) {
    return { error: "history above the target contains a merge commit — not supported yet" };
  }
  return { baseArgs, range };
}

/**
 * Plan one rebase applying `action` to EVERY commit in `shas` (a range
 * selection). `shas` arrive in PANEL order (newest first) — the oldest
 * anchors the base — but the plan self-validates: every sha must sit in the
 * replay range, so a mis-ordered call fails honestly instead of rebasing the
 * wrong span. Semantics match lazygit's range verbs:
 *  · drop — any set of commits (a filtered panel can select non-adjacent
 *    rows; dropping them in one todo is still well-defined);
 *  · squash/fixup — the whole span melds into the commit directly BELOW the
 *    oldest selected, so the selection must be CONTIGUOUS in history (a
 *    squash line folds into whatever precedes it in the todo — gaps would
 *    silently meld into the wrong commit).
 */
export async function planRangeRebase(
  root: string,
  shas: readonly string[],
  action: "squash" | "fixup" | "drop",
): Promise<RebasePlan | { error: string }> {
  if (shas.length === 0) {
    return { error: "nothing selected" };
  }
  const oldest = shas[shas.length - 1]!;
  const target = await resolveRebaseTarget(root, oldest, `cannot ${action} a merge commit`);
  if ("error" in target) {
    return target;
  }

  let baseSha: string | undefined;
  if (action === "squash" || action === "fixup") {
    // The span melds INTO the commit below it, which must be replayed too.
    const belowSha = target.parents[0];
    if (!belowSha) {
      return { error: "cannot squash the root commit into anything" };
    }
    const [below] = await revListParents(root, ["--no-walk", belowSha]);
    if (below && below.parents.length > 1) {
      return { error: "cannot squash into a merge commit" };
    }
    baseSha = below?.parents[0];
  } else {
    baseSha = target.parents[0];
  }

  const validated = await validatedReplayRange(root, oldest, baseSha);
  if ("error" in validated) {
    return validated;
  }
  const selected = new Set(shas);
  if (selected.size !== shas.length) {
    return { error: "selection contains a duplicate commit" };
  }
  const indexBySha = new Map(validated.range.map((entry, index) => [entry.sha, index]));
  // Positions in the CALLER's order, so the newest-first contract is checked
  // directly (strictly descending below). The base derivation only gives drop
  // zero headroom — a mis-ordered squash/fixup call would otherwise pass the
  // membership check and emit a todo STARTING with `squash`, which git
  // refuses mid-rebase ("cannot 'squash' without a previous commit"), leaving
  // the repo detached in an in-progress rebase instead of untouched.
  const positions = shas.map((sha) => indexBySha.get(sha) ?? -1);
  if (positions.some((position) => position < 0)) {
    // A selected commit below the base or off the branch.
    return { error: "selection is not a range on the current branch" };
  }
  if (positions.some((position, index) => index > 0 && position >= positions[index - 1]!)) {
    return { error: "selection is not in newest-first order" };
  }
  if (
    (action === "squash" || action === "fixup") &&
    positions.some((position, index) => index > 0 && position !== positions[index - 1]! - 1)
  ) {
    return { error: "squash/fixup needs adjacent commits — clear the filter and reselect" };
  }
  if (action === "drop" && !baseSha && selected.size === validated.range.length) {
    // Dropping EVERY commit down to the root: git's --root rebase then
    // manufactures a phantom empty, message-less root commit and exits 0 —
    // "success" that leaves junk history. Refuse; emptying a branch is a
    // reset's job.
    return { error: "cannot drop every commit on the branch" };
  }

  const todo = `${validated.range
    .map((entry) => (selected.has(entry.sha) ? `${action} ${entry.sha}` : `pick ${entry.sha}`))
    .join("\n")}\n`;

  return { baseArgs: validated.baseArgs, todo };
}

/** A validated amend replay: everything but the fixup commit's sha, which
 *  only exists after the caller commits the index (see amendRebaseTodo). */
export interface AmendPlan {
  baseArgs: string[];
  range: CommitWithParents[];
}

/**
 * Plan melding the staged changes into `targetSha` (lazygit's amend-into):
 * validate BEFORE the caller creates the temporary fixup commit, so a refused
 * plan leaves the repository completely untouched.
 */
export async function planAmendRebase(
  root: string,
  targetSha: string,
): Promise<AmendPlan | { error: string }> {
  const target = await resolveRebaseTarget(root, targetSha, "cannot amend into a merge commit");
  if ("error" in target) {
    return target;
  }
  return validatedReplayRange(root, targetSha, target.parents[0]);
}

/**
 * The executable plan for an amend: replay the pre-fixup range with the fixup
 * commit (now at HEAD) placed directly after its target. An explicit
 * sha-addressed todo like every other history edit — NOT `--autosquash`,
 * whose subject-string matching would work here (the target is always first
 * in this range) but couples correctness to message semantics (e.g. targets
 * whose subjects are themselves "fixup!"-prefixed).
 */
export function amendRebaseTodo(plan: AmendPlan, targetSha: string, fixupSha: string): RebasePlan {
  const todo = `${plan.range
    .flatMap((entry) =>
      entry.sha === targetSha ? [`pick ${entry.sha}`, `fixup ${fixupSha}`] : [`pick ${entry.sha}`],
    )
    .join("\n")}\n`;
  return { baseArgs: plan.baseArgs, todo };
}

/** `baseSha..HEAD` (or all of HEAD) with parent counts and subjects.
 *  %P (parents) flags merges; %s is one line (no embedded newlines), and \x1f
 *  separates fields the way the commit parser does. sha/parents come first so
 *  merge detection is exact; the subject is rejoined in case it (very rarely)
 *  contains a literal \x1f. Default log order is newest-first = display order. */
async function logRangeRows(
  root: string,
  baseSha: string | undefined,
): Promise<{ sha: string; parentCount: number; subject: string }[]> {
  const raw = await runGitText(
    [
      "log",
      "--format=%H%x1f%P%x1f%s",
      ...revArgs(baseSha ? `${checkedRev(baseSha)}..HEAD` : "HEAD"),
    ],
    { cwd: root },
  );
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, parents, ...subjectParts] = line.split("\x1f");
      return {
        sha: sha!,
        parentCount: parents ? parents.split(" ").filter(Boolean).length : 0,
        subject: subjectParts.join("\x1f"),
      };
    });
}

export interface AutosquashPlan {
  /** Either ["<base-sha>"] or ["--root"]. */
  baseArgs: string[];
  /** fixup!/squash!/amend! commits in the range (the confirm's honesty check —
   *  zero is refused before any rebase starts). */
  fixupCount: number;
}

/**
 * Plan squashing every fixup!/squash!/amend! commit in `sha^..HEAD` onto its
 * target (lazygit's squash-all-above-fixup-commits). The base is the SELECTED
 * commit's parent, so fixups targeting the selection itself get applied.
 * Refuses the shapes every planner refuses (merge in range, off-branch
 * target) plus a range with no fixup commits at all — running that rebase
 * would rewrite nothing but still churn every sha.
 */
export async function planAutosquash(
  root: string,
  sha: string,
): Promise<AutosquashPlan | { error: string }> {
  const target = await resolveRebaseTarget(root, sha, "cannot autosquash above a merge commit");
  if ("error" in target) {
    return target;
  }
  const baseSha = target.parents[0];
  const rows = await logRangeRows(root, baseSha);
  if (!rows.some((row) => row.sha === sha)) {
    return { error: "commit is not on the current branch" };
  }
  if (rows.some((row) => row.parentCount > 1)) {
    return { error: "the range contains a merge commit — not supported yet" };
  }
  const fixupCount = rows.filter((row) => peelFixupSubject(row.subject).isFixup).length;
  if (fixupCount === 0) {
    return { error: "no fixup! commits above the selected commit" };
  }
  return { baseArgs: baseSha ? [baseSha] : ["--root"], fixupCount };
}

/**
 * Execute an autosquash plan. The ONE rebase that uses `--autosquash` instead
 * of a hand-built todo: the user is explicitly invoking git's subject-matching
 * semantics (a fixup! whose target subject matches nothing stays a plain
 * pick), so the coupling to message text that amendRebaseTodo avoids is the
 * feature here. GIT_SEQUENCE_EDITOR=true accepts git's generated todo;
 * GIT_EDITOR=true accepts the combined message a squash! line proposes.
 * Same --autostash/--empty=keep contract as runTodoRebase — callers inspect
 * the result the same way (a conflicting replay throws leaving "rebasing").
 */
export function runAutosquashRebase(root: string, plan: AutosquashPlan): Promise<GitResult> {
  return runGit(
    ["rebase", "--interactive", "--autosquash", "--autostash", "--empty=keep", ...plan.baseArgs],
    { cwd: root, env: { GIT_SEQUENCE_EDITOR: "true", GIT_EDITOR: "true" } },
  );
}

// ── interactive plan (the rebase-plan editor) ─────────────────────────────────

/** One todo step. `reword` carries the new message; the rest just a sha.
 *  `edit` stops the rebase at that commit so the user can amend its content. */
export type PlanStep =
  | { action: "pick" | "squash" | "fixup" | "drop" | "edit"; sha: string }
  | { action: "reword"; sha: string; message: string };

export interface InteractivePlan {
  /** Either ["<base-sha>"] or ["--root"]. */
  baseArgs: string[];
  /** Steps in git-todo order (oldest first). */
  steps: PlanStep[];
}

/** Message-file directory name under the git dir. */
const REBASE_MSG_DIR = "stage-rebase-msgs";

/** One commit as the plan editor shows it. */
export interface PlanCommit {
  sha: string;
  subject: string;
}

/**
 * Resolve the plan spanning `fromSha`..HEAD: the base to rebase onto and the
 * commits (newest first, matching the commits panel) the editor will let the
 * user reorder/retag. Refuses the same shapes every planner refuses — a merge
 * anywhere in the range (a flat todo without --rebase-merges would silently
 * linearize it) and a target off the current branch — so a refused plan opens
 * no editor and touches nothing.
 */
export async function planRebaseRange(
  root: string,
  fromSha: string,
): Promise<{ baseArgs: string[]; commits: PlanCommit[] } | { error: string }> {
  const target = await resolveRebaseTarget(
    root,
    fromSha,
    "cannot start a rebase at a merge commit",
  );
  if ("error" in target) {
    return target;
  }
  const baseSha = target.parents[0];
  const rows = await logRangeRows(root, baseSha);
  if (!rows.some((row) => row.sha === fromSha)) {
    return { error: "commit is not on the current branch" };
  }
  if (rows.some((row) => row.parentCount > 1)) {
    return { error: "the range contains a merge commit — not supported yet" };
  }
  return {
    baseArgs: baseSha ? [baseSha] : ["--root"],
    commits: rows.map((row) => ({ sha: row.sha, subject: row.subject })),
  };
}

/**
 * Resolve the range the rebase menu's INTERACTIVE item edits: `base..HEAD`
 * (base = fromBase ?? target), same editable-rows shape as planRebaseRange.
 * Distinct from planRebaseRange in two ways the design turns on: `target` is a
 * branch NAME, not a commit on the current branch, so the "target is on this
 * branch" membership check does NOT apply; and when `fromBase` is set the
 * range is EXCLUSIVE of it and `baseArgs` carries `--onto <target> <fromBase>`
 * (which runTodoRebase already spreads), transplanting the range onto target
 * rather than rebasing the whole branch. The merge-free rule DOES apply — a
 * flat pick-list todo without --rebase-merges would silently linearize a
 * merge, and the plan editor speaks only flat todos (the menu's SIMPLE item,
 * which passes --rebase-merges, handles merge ranges instead). An empty range
 * is refused here even though the UI guards it, so no caller runs a pointless
 * rebase.
 */
export async function planBranchRebase(
  root: string,
  target: string,
  fromBase?: string,
): Promise<{ baseArgs: string[]; commits: PlanCommit[] } | { error: string }> {
  const rows = await logRangeRows(root, fromBase ?? target);
  if (rows.length === 0) {
    return { error: "nothing to rebase — already up to date with the target" };
  }
  if (rows.some((row) => row.parentCount > 1)) {
    return { error: "the range contains a merge commit — not supported yet" };
  }
  return {
    baseArgs: fromBase ? ["--onto", target, fromBase] : [target],
    commits: rows.map((row) => ({ sha: row.sha, subject: row.subject })),
  };
}

/**
 * Assemble an executable plan from the editor's rows. Rows are in DISPLAY
 * order (newest first); git's todo is oldest first, so they reverse. A `drop`
 * stays an explicit todo line — git removes it, and keeping it visible in the
 * todo matches the plan the user approved.
 */
export function planFromEntries(
  baseArgs: string[],
  displayRows: readonly PlanStep[],
): InteractivePlan {
  return { baseArgs, steps: [...displayRows].reverse() };
}

/**
 * Render the interactive todo. A `reword` becomes a `pick` followed by
 * `exec git commit --amend -F <file>`: the message binding lives INSIDE git's
 * own todo, so it survives a conflict pause → `--continue` — unlike a message
 * delivered through GIT_EDITOR, which dies with our process the moment the
 * rebase stops. `messagePath` maps a reword's index (in step order) to the
 * durable file runInteractivePlan wrote for it.
 */
export function renderInteractiveTodo(
  steps: readonly PlanStep[],
  messagePath: (rewordIndex: number) => string,
): string {
  const lines: string[] = [];
  let rewordIndex = 0;
  for (const step of steps) {
    if (step.action === "reword") {
      lines.push(`pick ${step.sha}`);
      // --no-verify: the reword rewrites a message the hooks already saw when
      // the commit was first made; re-running them would fold hook side
      // effects into the amend. --allow-empty: --empty=keep can leave the
      // just-picked commit empty (originally empty, or emptied by a reorder),
      // and a plain --amend refuses an empty commit — halting the rebase with
      // no conflict to resolve. --amend takes the message from -F, no editor.
      lines.push(
        `exec git commit --amend --no-verify --allow-empty -F ${shellQuote(messagePath(rewordIndex))}`,
      );
      rewordIndex += 1;
    } else {
      lines.push(`${step.action} ${step.sha}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Execute a full interactive plan. Reword messages are written to durable
 * files UNDER THE GIT DIR (never the per-run temp dir the finally deletes),
 * so an `exec` that only runs after a conflict pause → `--continue` still
 * finds its message. Clean-on-start reclaims files a prior aborted plan left
 * behind — and can only clobber a PAUSED plan's still-pending files if a
 * second rebase starts while one is in progress, which the in-progress guard
 * below refuses outright (belt to the UI's activity gate). Like every history
 * edit this uses --autostash (dirty tree) and --empty=keep (a becomes-empty
 * replayed commit must not stall demanding --skip; the reword exec passes
 * --allow-empty to match). Callers inspect the result: a conflicting replay
 * exits non-zero (throws) leaving the repo "rebasing".
 */
export async function runInteractivePlan(root: string, plan: InteractivePlan): Promise<GitResult> {
  // --absolute-git-dir is worktree-safe (the common dir for a linked
  // worktree); absolute so the exec's cwd (the repo top-level) never matters.
  const gitDir = (await runGitText(["rev-parse", "--absolute-git-dir"], { cwd: root })).trim();
  // Refuse if a rebase/merge sequencer is already in progress: starting one
  // would fail anyway, but the clean-on-start below runs FIRST and would
  // corrupt a paused plan's pending message files before git's own guard.
  if (
    existsSync(path.join(gitDir, "rebase-merge")) ||
    existsSync(path.join(gitDir, "rebase-apply"))
  ) {
    throw new Error("a rebase is already in progress — continue or abort it first");
  }

  const hasReword = plan.steps.some((step) => step.action === "reword");
  const msgDir = path.join(gitDir, REBASE_MSG_DIR);
  if (hasReword) {
    await fs.rm(msgDir, { recursive: true, force: true });
    await fs.mkdir(msgDir, { recursive: true });
    let rewordIndex = 0;
    for (const step of plan.steps) {
      if (step.action === "reword") {
        const message = step.message.endsWith("\n") ? step.message : `${step.message}\n`;
        await fs.writeFile(path.join(msgDir, `msg-${rewordIndex}`), message);
        rewordIndex += 1;
      }
    }
  }

  const todo = renderInteractiveTodo(plan.steps, (index) => path.join(msgDir, `msg-${index}`));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stage-rebase-"));
  const todoPath = path.join(dir, "todo");
  await fs.writeFile(todoPath, todo);
  try {
    const result = await runGit(
      ["rebase", "--interactive", "--autostash", "--empty=keep", ...plan.baseArgs],
      {
        cwd: root,
        // GIT_EDITOR=true: squash accepts git's combined message; reword never
        // reaches the editor (its exec supplies -F). GIT_SEQUENCE_EDITOR=cp
        // overwrites git's generated todo with ours.
        env: { GIT_SEQUENCE_EDITOR: `cp ${shellQuote(todoPath)}`, GIT_EDITOR: "true" },
      },
    );
    // Clean the message files only when the rebase truly FINISHED. An `edit`
    // stop exits 0 while the rebase is still in progress, and later reword
    // execs (after --continue) still need their files — so a lingering
    // rebase-merge dir means "keep them". A conflict PAUSE throws and skips
    // this entirely. Left-behind files are reclaimed by the next clean-on-start.
    if (hasReword && !existsSync(path.join(gitDir, "rebase-merge"))) {
      await fs.rm(msgDir, { recursive: true, force: true });
    }
    return result;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * Execute a planned rebase. `--autostash` lets history edits run over a dirty
 * working tree. Callers must inspect the result: git exits 0 even when the
 * autostash reapply conflicts (stderr says so), and exits non-zero leaving the
 * repo in "rebasing" state when the replay itself conflicts.
 */
export async function runTodoRebase(
  root: string,
  plan: RebasePlan,
  options: { message?: string } = {},
): Promise<GitResult> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stage-rebase-"));
  const todoPath = path.join(dir, "todo");
  await fs.writeFile(todoPath, plan.todo);

  const env: Record<string, string> = { GIT_SEQUENCE_EDITOR: `cp ${shellQuote(todoPath)}` };
  if (options.message !== undefined) {
    const messagePath = path.join(dir, "message");
    const message = options.message.endsWith("\n") ? options.message : `${options.message}\n`;
    await fs.writeFile(messagePath, message);
    env.GIT_EDITOR = `cp ${shellQuote(messagePath)}`;
  } else {
    env.GIT_EDITOR = "true";
  }

  try {
    // --empty=keep: a replayed commit whose changes the edit already absorbed
    // (e.g. an amend introducing what a later commit also adds) would
    // otherwise HALT the rebase demanding --skip — a stall the UI can only
    // misread as a conflict. Keeping the now-empty commit preserves history
    // shape and messages.
    return await runGit(
      ["rebase", "--interactive", "--autostash", "--empty=keep", ...plan.baseArgs],
      { cwd: root, env },
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
