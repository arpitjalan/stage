import { getFiletypeFromFileName } from "@pierre/diffs";
import { createHunkDiffFilesFromPatch, type HunkDiffFile } from "../hunkdiff/opentui";
import { DIFF_PREFIX_ARGS, runGitText } from "./gitRunner";
import type { StatusEntry } from "./types";

/** Parse raw patch text into hunkdiff's public file model, with language detection. */
export function patchToDiffFiles(patchText: string, sourceId: string): HunkDiffFile[] {
  if (!patchText.trim()) {
    return [];
  }

  // createHunkDiffFilesFromPatch does not infer languages, and hunkdiff only syntax
  // highlights files whose `language` is set, so fill it from the path here.
  return createHunkDiffFilesFromPatch(patchText, sourceId).map((file) => ({
    ...file,
    language: file.language ?? languageForPath(file.path ?? file.metadata.name),
  }));
}

/** Shiki language id for a path (shared by hunkdiff files and the staging editor). */
export function languageForPath(path: string | undefined) {
  if (!path) {
    return undefined;
  }
  return getFiletypeFromFileName(path) ?? undefined;
}

const DIFF_BASE_ARGS = ["diff", "--no-ext-diff", "--no-color", "--find-renames"];

/**
 * `-U<n>` for view diffs; omitted = git's default. The staging editor MUST
 * load without it: the patch engine's hunk math is golden-tested against the
 * default context, and selections are built from those hunks.
 */
const contextArgs = (context?: number) => (context === undefined ? [] : [`-U${context}`]);

/** Raw unstaged patch text for one file (feeds both rendering and the patch engine). */
export function loadRawUnstagedPatch(root: string, path: string, context?: number) {
  return runGitText([...DIFF_PREFIX_ARGS, ...DIFF_BASE_ARGS, ...contextArgs(context), "--", path], {
    cwd: root,
  });
}

/** Raw staged patch text for one file. */
export function loadRawStagedPatch(
  root: string,
  path: string,
  origPath?: string,
  context?: number,
) {
  const paths = origPath ? [path, origPath] : [path];
  return runGitText(
    [...DIFF_PREFIX_ARGS, ...DIFF_BASE_ARGS, ...contextArgs(context), "--staged", "--", ...paths],
    { cwd: root },
  );
}

/** Load the unstaged patch for one tracked file. */
export async function loadUnstagedFileDiff(root: string, entry: StatusEntry, context?: number) {
  const patch = await loadRawUnstagedPatch(root, entry.path, context);
  return patchToDiffFiles(patch, `unstaged:${entry.path}`);
}

/** Load the staged patch for one file (includes both rename sides when needed). */
export async function loadStagedFileDiff(root: string, entry: StatusEntry, context?: number) {
  const patch = await loadRawStagedPatch(root, entry.path, entry.origPath, context);
  return patchToDiffFiles(patch, `staged:${entry.path}`);
}

const MAX_SYNTHESIZED_PATCH_BYTES = 1024 * 1024;

/**
 * Build the added-file patch for one untracked (or conflicted) worktree file
 * entirely in-process — the previous `git diff --no-index` approach cost one
 * subprocess per untracked file per refresh, which fans out badly.
 * The output matches git's format closely enough for @pierre/diffs.
 */
// The synthesized headers are line-oriented: a path carrying a newline (legal
// in git) would split them and corrupt the patch the renderer parses. Such
// paths render as the binary-style placeholder instead of garbage.
const headerBreaksLine = (filePath: string) => /[\n\r]/.test(filePath);

const addedFileHeader = (filePath: string) =>
  `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${filePath}\n`;

const binaryPlaceholder = (filePath: string) =>
  `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\nBinary files /dev/null and b/${filePath} differ\n`;

export async function synthesizeAddedFilePatch(root: string, filePath: string) {
  if (headerBreaksLine(filePath)) {
    return binaryPlaceholder(filePath.replaceAll("\n", "␤").replaceAll("\r", ""));
  }
  let bytes: Uint8Array;
  try {
    const file = Bun.file(`${root}/${filePath}`);
    if (file.size === 0) {
      return addedFileHeader(filePath); // Empty new file: headers only, like git.
    }
    if (file.size > MAX_SYNTHESIZED_PATCH_BYTES) {
      // Too large to inline; render the binary-style placeholder.
      return binaryPlaceholder(filePath);
    }
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return "";
  }

  // git's binary heuristic: a NUL in the first 8000 bytes.
  const probe = bytes.subarray(0, 8000);
  if (probe.includes(0)) {
    return binaryPlaceholder(filePath);
  }

  const text = new TextDecoder().decode(bytes);
  const endsWithNewline = text.endsWith("\n");
  const lines = endsWithNewline ? text.slice(0, -1).split("\n") : text.split("\n");
  const body = lines.map((line) => `+${line}`).join("\n");
  const marker = endsWithNewline ? "" : "\n\\ No newline at end of file";
  return `${addedFileHeader(filePath)}@@ -0,0 +1,${lines.length} @@\n${body}${marker}\n`;
}

/** Render one untracked file like an added file (hunk does the same). */
export async function loadUntrackedFileDiff(root: string, entry: StatusEntry) {
  const patch = await synthesizeAddedFilePatch(root, entry.path);
  return patchToDiffFiles(patch, `untracked:${entry.path}`);
}

/**
 * Conflicted (unmerged) files: git emits combined `diff --cc` output which
 * neither @pierre/diffs nor patch.ts understands (mislabelled paths, no hunks).
 * Show the current worktree content — conflict markers included — as an
 * added-file patch instead; resolving + whole-file staging is the real flow.
 */
export async function loadConflictedFileDiff(root: string, entry: StatusEntry) {
  const patch = await synthesizeAddedFilePatch(root, entry.path);
  return patchToDiffFiles(patch, `conflicted:${entry.path}`);
}

/** Load the unstaged patch for the entire working tree (status-panel overview). */
export async function loadFullUnstagedDiff(root: string, context?: number) {
  // --diff-filter=u excludes unmerged paths: their combined `diff --cc` output
  // would mis-parse; the caller renders conflicts via loadConflictedFileDiff.
  const patch = await runGitText(
    [...DIFF_PREFIX_ARGS, ...DIFF_BASE_ARGS, ...contextArgs(context), "--diff-filter=u"],
    { cwd: root },
  );
  return patchToDiffFiles(patch, "worktree:unstaged");
}

/** Load the staged patch for the entire working tree (status-panel overview). */
export async function loadFullStagedDiff(root: string, context?: number) {
  const patch = await runGitText(
    [...DIFF_PREFIX_ARGS, ...DIFF_BASE_ARGS, ...contextArgs(context), "--staged"],
    { cwd: root },
  );
  return patchToDiffFiles(patch, "worktree:staged");
}

/** Load the full patch of one commit for the commit view. */
export async function loadCommitPatch(root: string, hash: string, context?: number) {
  const patch = await runGitText(
    [
      ...DIFF_PREFIX_ARGS,
      "show",
      "--format=",
      "--no-ext-diff",
      "--no-color",
      "--find-renames",
      ...contextArgs(context),
      hash,
    ],
    { cwd: root },
  );
  return patchToDiffFiles(patch, `commit:${hash}`);
}

/** Load the patch of one stash entry for the stash view. */
export async function loadStashPatch(root: string, ref: string, context?: number) {
  const patch = await runGitText(
    [
      ...DIFF_PREFIX_ARGS,
      "stash",
      "show",
      "-p",
      "--no-color",
      "--include-untracked",
      ...contextArgs(context),
      ref,
    ],
    { cwd: root },
  );
  return patchToDiffFiles(patch, `stash:${ref}`);
}
