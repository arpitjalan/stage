import fs from "node:fs";
import path from "node:path";

/** A detached HEAD stores the raw object id; anything else in HEAD is garbage. */
const OBJECT_ID = /^[0-9a-f]{7,64}$/i;

/**
 * The branch a repository at `root` is on, for DISPLAY only — "" when
 * unknowable. lazygit's getCurrentBranch (repos_helper.go), read straight off
 * `.git` rather than spawned: the recent-repos picker labels ~20 roots at once
 * on a keypress, and 20 `git branch --show-current` spawns for a decoration
 * would be felt. `readRepoActivity` already reads `.git` marker files this way.
 *
 * Deliberately NOT part of RepoInfo: `detectRepo` runs a real rev-parse and is
 * the truth source for a repo we are ENTERING; this is a cheap label for one we
 * are only listing. Never throws — a recorded repo that has since been deleted
 * must not fail the whole picker.
 *
 * ASYNC on purpose, unlike readRepoActivity's sync reads: those touch the
 * CURRENT repo, a path detectRepo already proved reachable, while these are
 * recorded roots that are unverified by construction — one of them on a stale
 * NFS/SMB mount makes `stat` block for the mount timeout, and on the render
 * thread that freezes the whole TUI with no way to cancel.
 */
export async function readRepoHeadLabel(root: string): Promise<string> {
  try {
    let gitDir = path.join(root, ".git");
    // A FILE here is a linked worktree or a submodule: its content points at
    // the real git dir. git accepts a relative gitdir (submodules record one),
    // so resolve against the root rather than reading it literally.
    if (!(await fs.promises.stat(gitDir)).isDirectory()) {
      const pointer = (await fs.promises.readFile(gitDir, "utf8")).trim();
      if (!pointer.startsWith("gitdir:")) {
        return "";
      }
      gitDir = path.resolve(root, pointer.slice("gitdir:".length).trim());
    }
    const head = (await fs.promises.readFile(path.join(gitDir, "HEAD"), "utf8")).trim();
    if (head.startsWith("ref: refs/heads/")) {
      return head.slice("ref: refs/heads/".length);
    }
    return OBJECT_ID.test(head) ? head.slice(0, 7) : "";
  } catch {
    return "";
  }
}
