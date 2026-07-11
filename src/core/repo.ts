import fs from "node:fs";
import path from "node:path";
import { GitError, runGit } from "./gitRunner";
import type { RepoActivity, RepoInfo } from "./types";

/** Locate the repository containing cwd, or null when outside any work tree. */
export async function detectRepo(cwd: string): Promise<RepoInfo | null> {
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
