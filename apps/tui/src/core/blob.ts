/**
 * Blob plumbing: read one file's content from the worktree, from a revision
 * (`REF:path`), or from a merge stage (`:1|2|3:path`), plus the repo file
 * listing. Feeds the file viewer and, later, the conflict 3-way view.
 *
 * Design rules:
 * - Size is checked BEFORE content is read (`git cat-file -s` / fs.stat), so
 *   a multi-GB blob never gets piped into the process just to be refused.
 * - Binary detection is git's own heuristic: a NUL byte within the first
 *   8000 bytes (buffer_is_binary) — this view agrees with `git diff`'s
 *   "Binary files differ" verdict.
 * - Revision reads return the RAW blob (no smudge filters, no EOL
 *   conversion) — exactly what git stores; worktree reads return what's on
 *   disk. Non-UTF-8 text decodes lossily (U+FFFD) — this is a viewer, not a
 *   round-tripping editor.
 * - A failed revision lookup reads as `missing`, not an error: revs come
 *   from our own log/branch/stage data, so "path absent at that rev" is the
 *   overwhelmingly common cause, and cat-file's exit codes cannot separate
 *   the others without matching stderr prose (which the parsers never do).
 *
 * KNOWN divergences a consumer comparing the two views must handle:
 * - EOL conversion (core.autocrlf / text attr): the worktree file may be
 *   CRLF while the stored blob is LF — a naive worktree-vs-rev comparison
 *   sees every line changed. Normalize EOLs before diffing these views.
 * - working-tree-encoding (e.g. UTF-16): the worktree bytes are full of
 *   NULs (reads "binary") while the stored blob is UTF-8 (reads "text").
 */

import fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { runGit, runGitBytes, runGitText } from "./gitRunner";

/** Refuse to load blobs past this size (the windowed viewer caps rows, but
 *  the JS-side string would still hold the whole file). */
export const BLOB_VIEW_MAX_BYTES = 10 * 1024 * 1024;

/** Git's buffer_is_binary window: a NUL in the first 8000 bytes = binary. */
const BINARY_SNIFF_BYTES = 8000;

export type BlobRead =
  | { kind: "text"; text: string; size: number }
  | { kind: "binary"; size: number }
  | { kind: "too-large"; size: number }
  | { kind: "missing" };

function classify(bytes: Uint8Array): BlobRead {
  const window = bytes.subarray(0, BINARY_SNIFF_BYTES);
  if (window.includes(0)) {
    return { kind: "binary", size: bytes.byteLength };
  }
  return { kind: "text", text: new TextDecoder().decode(bytes), size: bytes.byteLength };
}

/** Read a repo-relative file from the worktree. Directories, broken
 *  symlinks, and absent paths all read as `missing`. A SYMLINK reads as its
 *  target path string — that is the blob git stores (mode 120000), so this
 *  view agrees with readBlobAt for the same path and never follows a link
 *  out of the repo. */
export async function readWorktreeFile(
  root: string,
  filePath: string,
  maxBytes = BLOB_VIEW_MAX_BYTES,
): Promise<BlobRead> {
  // This is the module's one path-assembly point: repo-relative only. An
  // absolute path or a `..` component would read outside the repo the
  // moment a caller ever passes user/config-derived input.
  if (path.isAbsolute(filePath) || filePath.split("/").includes("..")) {
    return { kind: "missing" };
  }
  const absolute = path.join(root, filePath);
  try {
    const stat = await fs.lstat(absolute);
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(absolute);
      return { kind: "text", text: target, size: Buffer.byteLength(target) };
    }
    if (!stat.isFile()) {
      return { kind: "missing" };
    }
    if (stat.size > maxBytes) {
      return { kind: "too-large", size: stat.size };
    }
    // The file can shrink/vanish between stat and read; the catch handles
    // vanish, and a read racing a rewrite just returns that moment's bytes.
    return classify(new Uint8Array(await fs.readFile(absolute)));
  } catch {
    return { kind: "missing" };
  }
}

async function readObject(root: string, spec: string, maxBytes: number): Promise<BlobRead> {
  let size: number;
  try {
    size = Number.parseInt(await runGitText(["cat-file", "-s", spec], { cwd: root }), 10);
  } catch {
    return { kind: "missing" };
  }
  if (size > maxBytes) {
    return { kind: "too-large", size };
  }
  try {
    // THIS is where non-blob specs get refused: `-s` above happily reports
    // sizes for trees and gitlinks, but `blob` errors on them.
    return classify(await runGitBytes(["cat-file", "blob", spec], { cwd: root }));
  } catch {
    return { kind: "missing" };
  }
}

/** Read `rev:path` — the file's content at a commit, branch, or tag. */
export function readBlobAt(
  root: string,
  rev: string,
  filePath: string,
  maxBytes = BLOB_VIEW_MAX_BYTES,
): Promise<BlobRead> {
  return readObject(root, `${rev}:${filePath}`, maxBytes);
}

/** Read a merge stage of a conflicted path: 1 = base, 2 = ours, 3 = theirs.
 *  A stage that does not exist (non-conflicted path, add/add without a base)
 *  reads as `missing`. */
export function readStageBlob(
  root: string,
  stage: 1 | 2 | 3,
  filePath: string,
  maxBytes = BLOB_VIEW_MAX_BYTES,
): Promise<BlobRead> {
  return readObject(root, `:${stage}:${filePath}`, maxBytes);
}

/**
 * Every file the repo "contains" for browsing purposes: tracked (even when
 * deleted from the worktree — the index still has it) plus untracked files
 * that .gitignore does not exclude. `-z` keeps paths literal (no C-quoting),
 * matching the parsers' unquoted-path invariant. Deduped in JS: `--cached`
 * emits one row PER INDEX STAGE, so every conflicted path would otherwise
 * appear 2-3 times mid-merge (git's own --deduplicate flag is too new to
 * rely on).
 */
export async function listRepoFiles(root: string): Promise<string[]> {
  const output = await runGitText(
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root },
  );
  return [...new Set(output.split("\0").filter((entry) => entry !== ""))];
}

/**
 * The explorer's IGNORED layer: untracked-and-ignored entries, with
 * --directory collapsing a FULLY-ignored dir to one "dir/" entry without
 * enumerating its contents (the laziness the whole design rests on). A dir
 * containing negated/kept files comes back UNcollapsed — git's semantics,
 * never our parsing. Tracked files are never here (--others), so a
 * force-added file inside an ignored dir stays a normal entry.
 */
export async function listIgnoredEntries(
  root: string,
): Promise<{ dirs: string[]; files: string[] }> {
  const output = await runGitText(
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    { cwd: root },
  );
  const dirs: string[] = [];
  const files: string[] = [];
  for (const entry of new Set(output.split("\0"))) {
    if (entry === "") {
      continue;
    }
    if (entry.endsWith("/")) {
      dirs.push(entry.slice(0, -1));
    } else {
      files.push(entry);
    }
  }
  return { dirs, files };
}

/**
 * One LEVEL of an ignored dir's contents, read on expand (fs, not git — the
 * contents are invisible to git by definition). Symlinks list as files (the
 * blob reader renders their target path, the existing convention). Sorted so
 * the rows interleave deterministically.
 */
export async function listIgnoredDirChildren(
  root: string,
  dir: string,
): Promise<{ dirs: string[]; files: string[] }> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(path.join(root, dir), { withFileTypes: true });
  } catch {
    return { dirs: [], files: [] }; // vanished between listing and expand
  }
  const dirs: string[] = [];
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    (entry.isDirectory() ? dirs : files).push(`${dir}/${entry.name}`);
  }
  return { dirs, files };
}

/** Whether a rev still names a commit — the lens's liveness probe (a branch
 *  lens keys on a MUTABLE name; deleting/renaming the branch must drop the
 *  lens, not impersonate an empty repo). Plumbing exit code, no prose. */
export async function revExists(root: string, rev: string): Promise<boolean> {
  const result = await runGit(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], {
    cwd: root,
    acceptExitCodes: [0, 1],
  });
  return result.exitCode === 0;
}

/**
 * Every file in the TREE at a revision (commit, branch, tag) — the explorer's
 * revision lens. Same failure convention as the blob reads: a bad rev lists
 * as empty rather than matching stderr prose.
 */
export async function listTreeFiles(root: string, rev: string): Promise<string[]> {
  try {
    const output = await runGitText(["ls-tree", "-r", "--name-only", "-z", rev], { cwd: root });
    return output.split("\0").filter((entry) => entry !== "");
  } catch {
    return [];
  }
}
