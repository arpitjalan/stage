/**
 * Non-interactive interactive-rebase: stage computes the todo list itself and
 * injects it through GIT_SEQUENCE_EDITOR (the same trick lazygit uses). The
 * "editor" is `cp <our-todo-file>` — git invokes it as `<editor> <todo-path>`,
 * so cp overwrites git's generated todo with ours. GIT_EDITOR is either `true`
 * (accept git's default message, e.g. the combined message of a squash) or
 * another `cp` when the caller supplies a message (reword).
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runGit, runGitText, type GitResult } from "./gitRunner";

export type HistoryAction = "reword" | "squash" | "fixup" | "drop";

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
  const [target] = await revListParents(root, ["--no-walk", sha]);
  if (!target) {
    return { error: "commit not found" };
  }
  if (target.parents.length > 1) {
    return { error: "cannot edit a merge commit" };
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

  const todo = `${range
    .map((entry) => (entry.sha === sha ? `${action} ${entry.sha}` : `pick ${entry.sha}`))
    .join("\n")}\n`;

  return { baseArgs, todo };
}

/** POSIX-shell single-quote so editor paths survive quotes/$/backticks in TMPDIR. */
function shellQuote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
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
    return await runGit(["rebase", "--interactive", "--autostash", ...plan.baseArgs], {
      cwd: root,
      env,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
