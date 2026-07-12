/** Repo-wide states that change which operations make sense (drives keymaps later). */
export type RepoActivity =
  | "normal"
  | "merging"
  | "rebasing"
  | "cherry-picking"
  | "reverting"
  | "bisecting";

export interface RepoInfo {
  /** Absolute path to the working-tree root. */
  root: string;
  /** Absolute path to the .git directory (worktree-aware). */
  gitDir: string;
  /**
   * Absolute path to the shared .git directory. Equals gitDir except in linked
   * worktrees, where refs live here while HEAD/index live under gitDir.
   */
  commonDir: string;
}

export interface BranchHeader {
  head: string;
  detached: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
}

/** One working-tree entry parsed from `git status --porcelain=v2 -z`. */
export interface StatusEntry {
  path: string;
  /** Previous path for renames/copies. */
  origPath?: string;
  /** Single-letter index (staged) status, "." when unchanged. */
  index: string;
  /** Single-letter worktree (unstaged) status, "." when unchanged. */
  worktree: string;
  isUntracked: boolean;
  isUnmerged: boolean;
}

export interface FileStats {
  additions: number;
  deletions: number;
}

export interface StatusModel {
  branch: BranchHeader;
  entries: StatusEntry[];
  /** Combined staged+unstaged numstat per path, for hunk-style sidebar stats. */
  statsByPath: Map<string, FileStats>;
  /** Status records the parser could not read — nonzero must be surfaced. */
  droppedRecords: number;
}

export interface Branch {
  name: string;
  isHead: boolean;
  upstream?: string;
  /** Upstream divergence; unset when in sync (or no upstream). */
  track?: { ahead: number; behind: number; gone: boolean };
  date: string;
}

export interface Commit {
  hash: string;
  shortHash: string;
  date: string;
  subject: string;
}

export interface CommitDetails {
  hash: string;
  author: string;
  email: string;
  date: string;
  body: string;
}

export interface StashEntry {
  /** Reflog selector like "stash@{0}". */
  ref: string;
  summary: string;
}
