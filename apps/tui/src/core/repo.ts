import fs from "node:fs";
import path from "node:path";
import { GitError, runGit } from "./gitRunner";
import type { RepoActivity, RepoInfo } from "./types";

/** Locate the repository containing cwd, or null when outside any work tree. */
export async function detectRepo(cwd: string): Promise<RepoInfo | null> {
  // A cwd we cannot spawn INTO is "not a repository", not a crash: posix_spawn
  // fails BEFORE git runs — ENOENT (removed), ENOTDIR (a file took the name),
  // EACCES (unsearchable dir) — with a raw error that is not a GitError and
  // would escape the catch below. Probed for all three. Kept as an explicit
  // pre-check rather than a broadened catch: a MISSING git binary also spawns
  // ENOENT, and that must stay a crash, not read as "not a repository".
  try {
    if (!fs.statSync(cwd).isDirectory()) {
      return null;
    }
    fs.accessSync(cwd, fs.constants.X_OK);
  } catch {
    return null;
  }
  try {
    const result = await runGit(
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--absolute-git-dir",
        "--git-common-dir",
      ],
      { cwd },
    );
    const [root, gitDir, commonDir] = result.stdout.trim().split("\n");
    if (!root || !gitDir) {
      return null;
    }
    return { root, gitDir, commonDir: commonDir || gitDir };
  } catch (error) {
    if (error instanceof GitError) {
      // --path-format=absolute needs git ≥ 2.31; older gits fail with "unknown
      // option", which must not read as "not a git repository". Fall back and
      // resolve the (cwd-relative) common dir ourselves.
      return detectRepoLegacy(cwd);
    }
    throw error;
  }
}

async function detectRepoLegacy(cwd: string): Promise<RepoInfo | null> {
  try {
    const result = await runGit(
      ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
      { cwd },
    );
    const [root, gitDir, commonDirRaw] = result.stdout.trim().split("\n");
    if (!root || !gitDir) {
      return null;
    }
    const commonDir = commonDirRaw
      ? path.isAbsolute(commonDirRaw)
        ? commonDirRaw
        : path.resolve(cwd, commonDirRaw)
      : gitDir;
    return { root, gitDir, commonDir };
  } catch (error) {
    if (error instanceof GitError) {
      return null;
    }
    throw error;
  }
}

export interface RebaseStop {
  /** The commit the rebase is parked at (its pre-rebase sha), or null. */
  sha: string | null;
  /** True at a clean `edit` stop — git picked the commit and parked so it can
   *  be amended (HEAD is that commit). Needs BOTH signals: git writes the
   *  `amend` marker whenever it is amending HEAD (edit, fixup, squash), and the
   *  last `done` command says WHICH. `amend` + a `edit` done-line = parked at an
   *  edit. A conflicting edit-pick writes no `amend` marker (any phase); a
   *  fixup/squash conflict has `amend` but a non-`edit` done-line. So this
   *  never needs an index check. */
  editing: boolean;
}

/**
 * Read why an interactive rebase is parked. Both edit stops and conflict stops
 * leave a stopped-sha (the parked commit's pre-rebase sha). Returns
 * editing:false and sha:null when not mid-rebase.
 */
export function readRebaseStop(gitDir: string): RebaseStop {
  const dir = path.join(gitDir, "rebase-merge");
  const read = (name: string) => {
    try {
      return fs.readFileSync(path.join(dir, name), "utf8");
    } catch {
      return "";
    }
  };
  const sha = read("stopped-sha").trim() || null;
  const lastDone = read("done").split("\n").filter(Boolean).at(-1) ?? "";
  const editing = fs.existsSync(path.join(dir, "amend")) && /^edit\s/.test(lastDone);
  return { sha, editing };
}

/**
 * Whether a squash merge is pending (`merge --squash`, conflicted OR awaiting
 * its commit). Deliberately NOT a RepoActivity: git writes no MERGE_HEAD for
 * squash (probed — only SQUASH_MSG), there is no --continue/--abort pair, and
 * the way out is the ordinary resolve→stage→commit flow. The marker means
 * "this run's squash" only for the caller that just ran it: git clears it on
 * commit and any reset, so it can't linger past those.
 */
export function hasSquashMessage(gitDir: string): boolean {
  return fs.existsSync(path.join(gitDir, "SQUASH_MSG"));
}

/** Detect in-progress multi-step operations from .git marker files, like lazygit does. */
export function readRepoActivity(gitDir: string): RepoActivity {
  const exists = (...parts: string[]) => fs.existsSync(path.join(gitDir, ...parts));

  if (exists("rebase-merge") || exists("rebase-apply")) {
    return "rebasing";
  }
  if (exists("MERGE_HEAD")) {
    return "merging";
  }
  if (exists("CHERRY_PICK_HEAD")) {
    return "cherry-picking";
  }
  if (exists("REVERT_HEAD")) {
    return "reverting";
  }
  if (exists("BISECT_LOG")) {
    return "bisecting";
  }
  return "normal";
}

/** HEAD's commit, or null on an unborn branch (128) — a "did this write land?"
 *  probe for the paths that hand git the terminal and get no error back. */
export async function headHash(root: string): Promise<string | null> {
  const result = await runGit(["rev-parse", "HEAD"], {
    cwd: root,
    acceptExitCodes: [0, 128], // 128 = unborn HEAD
  });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}
