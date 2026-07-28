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
  /** Explorer-only: an untracked-and-gitignored entry (grey, no git verbs).
   *  Never set on entries that reach the files panel or staging. */
  isIgnored?: boolean;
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
  /**
   * Set only on the SYNTHETIC row standing in for a detached HEAD — git reports
   * no ref as HEAD then, so without it the current-branch marker just vanishes.
   * `name` holds the resolved label (a tag name or short sha), which keeps it a
   * usable rev; actions needing a real branch check this and refuse. Distinct
   * from BranchHeader.detached, which describes porcelain's HEAD line.
   */
  detached?: true;
  /**
   * Set only on the SYNTHETIC row for an UNBORN current branch (fresh init, or
   * `checkout --orphan`) — the ref does not exist yet, so for-each-ref omits it
   * entirely. Unlike the detached stand-in this IS a branch (rename works; git
   * special-cases the checked-out unborn branch), but `name` is NOT a usable
   * rev — there is no commit — so anything that would resolve it must refuse.
   */
  unborn?: true;
}

export interface Tag {
  /** refname:short — may contain "/" ("release/1.0"). */
  name: string;
  /** True for tag OBJECTS (git tag -a/-s); false for lightweight refs. */
  annotated: boolean;
  /**
   * The annotation's subject; "" for lightweight tags, whose ref contents are
   * the TARGET COMMIT's message rather than a tag message of their own.
   */
  message: string;
  /** creatordate:relative — the same key the list is sorted by. */
  date: string;
  /**
   * The commit the tag peels to; undefined when it points straight at a tree or
   * blob, so checkout/reset/preview refuse instead of surfacing a raw git error.
   */
  commit?: { hash: string; shortHash: string };
}

/** One branch under refs/remotes/<remote>/ (the HEAD symref excluded). */
export interface RemoteBranch {
  /** Name without the remote prefix ("main" of "origin/main"). */
  name: string;
  /** The owning remote's name — kept so rows can rebuild the full ref. */
  remote: string;
  /** committerdate:relative — the same key the list is sorted by. */
  date: string;
}

export interface Remote {
  name: string;
  /** Fetch URLs (set-url --add allows several). */
  urls: string[];
  /** Push-specific URLs; empty when pushes use `urls`. */
  pushUrls: string[];
  /** This remote's tracking branches, most recently committed first. */
  branches: RemoteBranch[];
}

/** One entry from `git worktree list --porcelain -z`; bare records excluded. */
export interface Worktree {
  /** Absolute path of the worktree's root directory. */
  path: string;
  /** Last path segment — the display name (lazygit's Name, un-disambiguated). */
  name: string;
  /** HEAD sha; "" for an unborn HEAD. */
  head: string;
  /**
   * Checked-out branch (short name), undefined when detached. A worktree
   * paused mid-rebase (either backend) or mid-bisect reports detached but
   * still LOGICALLY holds its branch — recovered from head-name/BISECT_START
   * so guards keep firing (lazygit's WorktreeLoader does the same).
   */
  branch?: string;
  /** The main worktree (first record; absent entirely for a bare main repo). */
  isMain: boolean;
  /** The worktree this stage session is running in. */
  isCurrent: boolean;
  /** Directory vanished from disk (deleted without `worktree remove`). */
  pathMissing: boolean;
}

/** One entry from `.gitmodules`, joined with `git submodule status`. */
export interface Submodule {
  /** The `.gitmodules` section name (usually equals path, but may differ). */
  name: string;
  /** The gitlink path, relative to the superproject root. */
  path: string;
  /** The configured URL (fetch). */
  url: string;
  /**
   * `git submodule status` prefix: `-` uninitialized, ` ` clean, `+` the
   * checked-out sha differs from the recorded one, `U` merge conflict. A
   * `.gitmodules` entry with no status line reads uninitialized.
   */
  state: "uninitialized" | "clean" | "modified" | "conflict";
  /** The recorded/checked-out sha from the status line; "" when unparseable. */
  sha: string;
}

export interface Commit {
  hash: string;
  shortHash: string;
  date: string;
  subject: string;
  /** Parent hashes, oldest-branch-first (%P order); empty for a root commit. */
  parents: string[];
  /** Author name (%aN, .mailmap-resolved) — keys the graph lane color. */
  author: string;
}

/**
 * git's `%G?` verification status: G good, B bad, U good-but-untrusted-key,
 * X good-but-expired-signature, Y good-but-expired-key, R good-but-revoked-key,
 * E cannot check, N no signature.
 */
export type SignatureStatus = "G" | "B" | "U" | "X" | "Y" | "R" | "E" | "N";

export interface CommitDetails {
  hash: string;
  author: string;
  email: string;
  date: string;
  body: string;
  /** %G? verification status; "N" when the commit carries no signature. */
  signature: SignatureStatus;
  /** %GS — the signer's identity; EMPTY for several valid statuses (U, B). */
  signer: string;
}

export interface StashEntry {
  /** Reflog selector like "stash@{0}" — an INDEX: it names a different entry
   *  the moment anything pushes or drops a stash. */
  ref: string;
  summary: string;
  /** The stash commit. The entry's only stable identity: two no-message
   *  stashes on one base share a summary byte for byte, so a write that must
   *  hit the entry the panel showed verifies this, not the ref or the text. */
  hash: string;
}
