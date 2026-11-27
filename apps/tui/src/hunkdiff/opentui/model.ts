// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
// Exact Git path handling and per-file recovery are adapted from hunk v0.25.0.
import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import { patchLooksBinary } from "../core/binary";
import { normalizeDiffMetadataPaths, normalizeDiffPath } from "../core/diffPaths";
import { countDiffStats } from "../core/diffFile";
import { splitPatchIntoFileChunks, findPatchChunk } from "../core/patch/chunks";
import type { SanitizedGitPatchFilePaths } from "../core/patch/gitFormat";
import { sanitizePatch } from "../core/patch/normalize";
import type { DiffFile } from "../core/types";
import type { HunkDiffFile, HunkDiffFileInput } from "./types";

const NORMALIZED_HUNK_DIFF_FILES = new WeakSet<HunkDiffFile>();

/** Count visible additions and deletions from Pierre metadata. */
export const countHunkDiffStats = countDiffStats;

/** Build the public file model, preserving exact paths from Git's quoted headers. */
function buildHunkDiffFile(input: HunkDiffFileInput, pathsAreExact: boolean): HunkDiffFile {
  const metadata = pathsAreExact ? input.metadata : normalizeDiffMetadataPaths(input.metadata);
  const path = (pathsAreExact ? input.path : normalizeDiffPath(input.path)) ?? metadata.name;
  const previousPath =
    (pathsAreExact ? input.previousPath : normalizeDiffPath(input.previousPath)) ??
    metadata.prevName;
  const normalized = {
    ...input,
    id: input.id,
    metadata,
    path,
    previousPath,
    stats: input.stats ?? countHunkDiffStats(metadata),
  } satisfies HunkDiffFile;

  NORMALIZED_HUNK_DIFF_FILES.add(normalized);
  return normalized;
}

export function createHunkDiffFile(input: HunkDiffFileInput): HunkDiffFile {
  return buildHunkDiffFile(input, false);
}

/** Return an already-normalized public file as-is, or normalize a raw input shape. */
function resolveHunkDiffFile(input: HunkDiffFileInput) {
  if (NORMALIZED_HUNK_DIFF_FILES.has(input as HunkDiffFile)) {
    return input as HunkDiffFile;
  }

  return createHunkDiffFile(input);
}

// STAGE: one internal file per (already-normalized) public file. The section
// geometry cache is a WeakMap keyed by the INTERNAL file object, so every
// caller building its own internal file (HunkDiffBody's useMemo, stream
// geometry, the select-mode cursor) measured the same file into separate
// cache entries. Raw input shapes are not cached — only normalized files
// have the stable identity the cache needs.
const INTERNAL_FILE_CACHE = new WeakMap<HunkDiffFile, DiffFile>();

/** Adapt the public OpenTUI file shape into Hunk's internal review file model. */
export function toInternalDiffFile(diff: HunkDiffFileInput): DiffFile {
  const cached = NORMALIZED_HUNK_DIFF_FILES.has(diff as HunkDiffFile)
    ? INTERNAL_FILE_CACHE.get(diff as HunkDiffFile)
    : undefined;
  if (cached) {
    return cached;
  }
  const normalized = resolveHunkDiffFile(diff);
  const patch = normalized.patch ?? "";

  const internal: DiffFile = {
    // STAGE: agent field excised from DiffFile (agent notes feature removed)
    id: normalized.id,
    isBinary: normalized.isBinary ?? patchLooksBinary(patch),
    isUnparseable: normalized.isUnparseable,
    isTooLarge: normalized.isTooLarge,
    isUntracked: normalized.isUntracked,
    language: normalized.language,
    metadata: normalized.metadata,
    patch,
    path: normalized.path ?? normalized.metadata.name,
    previousPath: normalized.previousPath,
    stats: normalized.stats,
    statsTruncated: normalized.statsTruncated,
  };
  INTERNAL_FILE_CACHE.set(normalized, internal);
  return internal;
}

function skippedPatchMetadata(patch: string, index: number): FileDiffMetadata {
  const name =
    patch.match(/^\+\+\+ (?:b\/)?([^\t\n]+)/m)?.[1] ??
    patch.match(/^diff --git a\/.*? b\/(.+)$/m)?.[1] ??
    `unparseable-file-${index + 1}`;
  return {
    name,
    type: "change",
    hunks: [],
    splitLineCount: 0,
    unifiedLineCount: 0,
    isPartial: true,
    additionLines: [],
    deletionLines: [],
  };
}

/** Parse unified diff text into Hunk's public OpenTUI file model. */
export function createHunkDiffFilesFromPatch(patchText: string, sourceId = "patch") {
  const sanitized = sanitizePatch(patchText);
  const chunks = splitPatchIntoFileChunks(sanitized.text);
  const toFile = (metadata: FileDiffMetadata | undefined, patch: string, index: number) => {
    const paths: SanitizedGitPatchFilePaths | undefined = sanitized.filePaths[index];
    const parsed = metadata ?? skippedPatchMetadata(patch, index);
    return buildHunkDiffFile(
      {
        id: `${sourceId}:${index}:${paths?.path ?? normalizeDiffPath(parsed.name)}`,
        metadata: paths ? { ...parsed, name: paths.path, prevName: paths.previousPath } : parsed,
        patch,
        isUnparseable: metadata === undefined ? true : undefined,
      },
      paths !== undefined,
    );
  };

  try {
    return parsePatchFiles(sanitized.text, sourceId, true)
      .flatMap((entry) => entry.files)
      .map((metadata, index) => toFile(metadata, findPatchChunk(metadata, chunks, index), index));
  } catch (error) {
    if (chunks.length === 0) {
      throw error;
    }
    // Hunk v0.25.0 retries each file so one malformed chunk cannot hide the rest.
    // Keep the original chunk index and report failures as hunk-free placeholders.
    return chunks.map((chunk, index) => {
      let metadata: FileDiffMetadata | undefined;
      try {
        metadata = parsePatchFiles(chunk, `${sourceId}:${index}`, true)[0]?.files[0];
      } catch {
        // The incomplete chunk stays visible as a placeholder.
      }
      return toFile(metadata, chunk, index);
    });
  }
}

/** Adapt a list of public OpenTUI files into Hunk's internal review file model. */
export function toInternalDiffFiles(files: HunkDiffFileInput[]) {
  return files.map(toInternalDiffFile);
}
