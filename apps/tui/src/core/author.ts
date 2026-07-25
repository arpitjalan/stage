import { runGit, runGitText } from "./gitRunner";
import { readRepoActivity } from "./repo";
import { planFromEntries, planRebaseRange, runInteractivePlan, type PlanStep } from "./rebase";

/**
 * Author editing, ported from lazygit's amendAttribute machinery
 * (pkg/commands/git_commands/commit.go ResetAuthor/SetAuthor/AddCoAuthor and
 * rebase.go GenericAmend @080da5c). HEAD alone amends directly; anything else
 * runs ONE interactive rebase with an edit stop at every selected commit,
 * amending at each stop (their exact loop). Author-only amends leave trees
 * untouched, so replaying descendants cannot conflict — pinned by golden test.
 *
 * Every amend carries --only (without it, STAGED changes get swept into the
 * rewritten commit — lazygit's flag, load-bearing) and --no-verify (the house
 * choreography rule, Niko-approved divergence: lazygit runs hooks here, and a
 * commit-msg hook could mangle the co-author trailer mid-rebase).
 */

export type AuthorChange =
  | { kind: "reset" }
  | { kind: "set"; author: string }
  | { kind: "coauthor"; author: string };

/**
 * lazygit's AddCoAuthorToMessage, rule for rule: subject, blank line, body;
 * a trailing Co-authored-by line stacks WITHOUT a blank line between
 * trailers, anything else gets a separating blank line first.
 */
export function addCoAuthorToMessage(message: string, author: string): string {
  const cut = message.indexOf("\n");
  const subject = cut === -1 ? message : message.slice(0, cut);
  const body = cut === -1 ? "" : message.slice(cut + 1);
  return `${subject.trim()}\n\n${addCoAuthorToDescription(body.trim(), author)}`;
}

function addCoAuthorToDescription(description: string, author: string): string {
  let out = description.replace(/\n+$/, "");
  if (out !== "") {
    const lines = out.split("\n");
    out += lines[lines.length - 1]!.startsWith("Co-authored-by:") ? "\n" : "\n\n";
  }
  return `${out}Co-authored-by: ${author}`;
}

/** Amend HEAD's author metadata (or message, for a co-author) in place. */
async function amendHeadAuthor(root: string, change: AuthorChange): Promise<void> {
  const base = ["commit", "--amend", "--only", "--allow-empty", "--no-verify"];
  if (change.kind === "coauthor") {
    // The message is the thing being edited, so -m replaces --no-edit. %B is
    // the raw full message; the final newline git appends is not part of it.
    const message = await runGitText(["log", "-1", "--format=%B", "HEAD"], { cwd: root });
    await runGit([...base, "-m", addCoAuthorToMessage(message.replace(/\n$/, ""), change.author)], {
      cwd: root,
    });
    return;
  }
  await runGit(
    [
      ...base,
      "--no-edit",
      "--allow-empty-message",
      change.kind === "reset" ? "--reset-author" : `--author=${change.author}`,
    ],
    { cwd: root },
  );
}

async function isRebasing(root: string): Promise<boolean> {
  const gitDir = (await runGitText(["rev-parse", "--absolute-git-dir"], { cwd: root })).trim();
  return readRepoActivity(gitDir) === "rebasing";
}

/**
 * Rewrite author metadata across a span of commits (panel order, newest
 * first). The raw choreography — mutations.ts wraps it in enqueue (the
 * patchBuild split). ATOMIC: a failure mid-loop ABORTS the rebase before
 * rethrowing, because the realistic failure is not a conflict (author-only
 * amends leave trees untouched) but a BAD --author VALUE — git's "matches no
 * existing author" — which used to strand a paused rebase behind a
 * misleading conflict notice (review-caught MED). All-or-nothing beats a
 * half-amended span behind a fake conflict banner.
 */
export async function runRewriteAuthors(
  root: string,
  span: ReadonlyArray<{ sha: string; isHead: boolean }>,
  change: AuthorChange,
): Promise<void> {
  if (span.length === 0) {
    return;
  }
  // lazygit's IsHeadCommit shortcut: the top commit alone needs no rebase.
  if (span.length === 1 && span[0]!.isHead) {
    await amendHeadAuthor(root, change);
    return;
  }

  const stops = span.map((entry) => entry.sha);
  const oldest = stops[stops.length - 1]!;
  const plan = await planRebaseRange(root, oldest);
  if ("error" in plan) {
    throw new Error(plan.error);
  }
  // Every stop must be a real plan step: a stale sha (external rewrite since
  // the keypress) must fail BEFORE the rebase starts, not mid-flight.
  const planShas = new Set(plan.commits.map((commit) => commit.sha));
  for (const stop of stops) {
    if (!planShas.has(stop)) {
      throw new Error("selection no longer matches history — refresh and retry");
    }
  }
  const stopSet = new Set(stops);
  const steps: PlanStep[] = plan.commits.map((commit) => ({
    action: stopSet.has(commit.sha) ? "edit" : "pick",
    sha: commit.sha,
  }));
  await runInteractivePlan(root, planFromEntries(plan.baseArgs, steps));

  // One amend+continue per stop, oldest to newest (lazygit's GenericAmend
  // loop). Each continue either parks at the next stop or finishes.
  try {
    for (let i = 0; i < stops.length; i++) {
      if (!(await isRebasing(root))) {
        throw new Error("rebase did not stop at the target commit");
      }
      await amendHeadAuthor(root, change);
      await runGit(["rebase", "--continue"], { cwd: root, env: { GIT_EDITOR: "true" } });
    }
  } catch (error) {
    // See header: abort back to the starting point, then surface the real
    // error (typically git's own "--author ... matches no existing author").
    try {
      await runGit(["rebase", "--abort"], { cwd: root });
    } catch {
      // Nothing to abort (the throw came from the isRebasing check) or the
      // abort itself failed — the original error is the one that matters.
    }
    throw error;
  }
  if (await isRebasing(root)) {
    // Unreachable if the loop's accounting is right — bail honestly rather
    // than leave a silent paused rebase behind a success notice.
    await runGit(["rebase", "--abort"], { cwd: root });
    throw new Error("rebase did not finish as planned — aborted");
  }
}
