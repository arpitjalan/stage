import fs from "node:fs";
import path from "node:path";
import { runGitText } from "./gitRunner";
import type { Worktree } from "./types";

/**
 * Worktree listing, the read half of lazygit's WorktreeLoader
 * (pkg/commands/git_commands/worktree_loader.go @080da5c). `--porcelain -z`
 * (git 2.36+) NUL-terminates every attribute so a path containing a newline
 * cannot fracture parsing — the separator rule every other parser here
 * follows. A git too old for `-z` (or any other failure) yields [] and every
 * worktree guard stays inert, which is exactly the behavior before this
 * feature existed.
 */
export async function loadWorktrees(root: string): Promise<Worktree[]> {
  let raw: string;
  try {
    raw = await runGitText(["worktree", "list", "--porcelain", "-z"], { cwd: root });
  } catch {
    return [];
  }

  // realpath both sides of the isCurrent comparison: macOS /tmp is a symlink,
  // so the path git prints and the root detectRepo resolved can differ while
  // naming the same directory.
  const realRoot = tryRealpath(root);

  interface Record {
    path: string;
    head: string;
    branch?: string;
    bare: boolean;
  }
  const records: Record[] = [];
  let current: Record | null = null;
  for (const attr of raw.split("\0")) {
    if (attr === "") {
      // Empty attribute = record separator (and the trailing NUL).
      if (current) {
        records.push(current);
        current = null;
      }
      continue;
    }
    if (attr.startsWith("worktree ")) {
      current = { path: attr.slice("worktree ".length), head: "", bare: false };
    } else if (current && attr === "bare") {
      current.bare = true;
    } else if (current && attr.startsWith("HEAD ")) {
      current.head = attr.slice("HEAD ".length);
    } else if (current && attr.startsWith("branch ")) {
      current.branch = attr.slice("branch ".length).replace(/^refs\/heads\//, "");
    }
    // "detached", "locked", "prunable" carry nothing the model needs: detached
    // = no branch attribute, and pathMissing is checked directly on disk.
  }
  if (current) {
    records.push(current);
  }

  // A bare main repo's own record is not a worktree (lazygit skips it too) —
  // but its presence means NO record is the main worktree.
  const sawBare = records.some((record) => record.bare);
  const worktrees = records
    .filter((record) => !record.bare)
    .map(
      (record, index): Worktree => ({
        path: record.path,
        name: path.basename(record.path),
        head: record.head,
        branch: record.branch,
        // git lists the main worktree first (documented order).
        isMain: !sawBare && index === 0,
        isCurrent: tryRealpath(record.path) === realRoot,
        pathMissing: !fs.existsSync(record.path),
      }),
    );

  recoverPausedBranches(worktrees, records);
  // Current worktree first (lazygit's order): running FROM a linked worktree
  // still puts "you are here" on top of the panel.
  worktrees.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));
  return worktrees;
}

/**
 * A worktree paused mid-rebase or mid-bisect reports `detached` while its git
 * dir still names the branch — head-name under rebase-merge/ OR rebase-apply/
 * (the --apply backend writes the latter; review-caught), BISECT_START for a
 * bisect (lazygit's rebasedBranch + bisectedBranch chain). Without this, the
 * branch would lose every checked-out-elsewhere guard exactly while it's most
 * in use. Pure fs reads against the COMMON git dir's worktrees/<id>/ folders
 * (each `gitdir` file names its worktree's path), no subprocesses — lazygit
 * spawns a rev-parse per worktree for the same mapping.
 */
function recoverPausedBranches(
  worktrees: Worktree[],
  records: ReadonlyArray<{ path: string; bare: boolean }>,
) {
  const detached = worktrees.filter((worktree) => worktree.branch === undefined);
  if (detached.length === 0) {
    return;
  }
  // The common dir is the main worktree's .git (or the bare repo itself).
  const mainRecord = records.find((record) => record.bare) ?? records[0];
  if (!mainRecord) {
    return;
  }
  const commonDir = mainRecord.bare ? mainRecord.path : path.join(mainRecord.path, ".git");
  let ids: string[];
  try {
    ids = fs.readdirSync(path.join(commonDir, "worktrees"));
  } catch {
    return; // No linked worktrees registered (or unreadable) — nothing to map.
  }
  // The main worktree itself has no worktrees/<id> entry; if it's detached
  // that's a REAL detached HEAD, never a hidden rebase (git runs the main
  // worktree's rebase state under .git directly — covered by readRepoActivity).
  for (const id of ids) {
    const wtDir = path.join(commonDir, "worktrees", id);
    let gitdirTarget: string;
    try {
      gitdirTarget = fs.readFileSync(path.join(wtDir, "gitdir"), "utf8").trim();
    } catch {
      continue;
    }
    const wtPath = path.dirname(gitdirTarget); // "<path>/.git" → "<path>"
    const worktree = detached.find(
      (candidate) =>
        candidate.path === wtPath || tryRealpath(candidate.path) === tryRealpath(wtPath),
    );
    if (!worktree) {
      continue;
    }
    const recovered = pausedBranchName(wtDir);
    if (recovered !== undefined) {
      worktree.branch = recovered;
    }
  }
}

/** The branch a paused operation is holding in this worktree's git dir, if any. */
function pausedBranchName(wtGitDir: string): string | undefined {
  for (const dir of ["rebase-merge", "rebase-apply"]) {
    try {
      const headName = fs.readFileSync(path.join(wtGitDir, dir, "head-name"), "utf8").trim();
      if (headName.startsWith("refs/heads/")) {
        return headName.slice("refs/heads/".length);
      }
    } catch {
      // Not paused in this backend; try the next signal.
    }
  }
  try {
    // BISECT_START holds the short branch name bisect started from; when the
    // bisect began detached it holds a sha, which then matches no branch name
    // and the guards correctly stay quiet (lazygit-identical).
    const start = fs.readFileSync(path.join(wtGitDir, "BISECT_START"), "utf8").trim();
    return start === "" ? undefined : start;
  } catch {
    return undefined;
  }
}

/**
 * Why `worktree remove` will demand --force, or null when plain remove works.
 * Two probed cases: ANY status output — modified or untracked — refuses; and
 * a POPULATED submodule (gitlink entry whose dir contains .git) refuses even
 * when status is clean ("working trees containing submodules cannot be
 * moved or removed"), while an uninitialized one removes fine. Plumbing
 * pre-checks, never stderr sniffing (lazygit sniffs both messages and
 * retries). A missing path returns null — plain remove deregisters it.
 */
export async function worktreeRemoveBlocker(
  worktree: Worktree,
): Promise<"dirty" | "submodules" | null> {
  if (worktree.pathMissing) {
    return null;
  }
  try {
    const status = await runGitText(["status", "--porcelain", "-z"], { cwd: worktree.path });
    if (status.length > 0) {
      return "dirty";
    }
    const index = await runGitText(["ls-files", "--stage", "-z"], { cwd: worktree.path });
    for (const entry of index.split("\0")) {
      if (entry.startsWith("160000 ")) {
        const subPath = entry.slice(entry.indexOf("\t") + 1);
        if (fs.existsSync(path.join(worktree.path, subPath, ".git"))) {
          return "submodules";
        }
      }
    }
    return null;
  } catch {
    return null; // Unreadable → let the remove itself report why.
  }
}

/**
 * The branch `checkout -` would return to, or null (no previous checkout, or
 * it was detached). A READ — the `-` handler pre-checks the worktree guard
 * with it before checkoutPreviousBranch mutates anything (review-caught: the
 * bare `checkout -` path bypassed checkoutSelected's guard entirely).
 */
export async function previousBranchName(root: string): Promise<string | null> {
  try {
    const ref = (
      await runGitText(["rev-parse", "--symbolic-full-name", "@{-1}"], { cwd: root })
    ).trim();
    return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
  } catch {
    return null;
  }
}

/** The worktree holding `branchName` checked out, if any (lazygit's
 *  WorktreeForBranch). The caller decides whether "current" counts. */
export function worktreeForBranch(
  branchName: string,
  worktrees: readonly Worktree[],
): Worktree | undefined {
  return worktrees.find((worktree) => worktree.branch === branchName);
}

function tryRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}
