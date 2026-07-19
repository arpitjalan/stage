// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import { parsePatchFiles } from "@pierre/diffs";
import { patchLooksBinary } from "../core/binary";
import { normalizeDiffMetadataPaths, normalizeDiffPath } from "../core/diffPaths";
import { countDiffStats } from "../core/diffFile";
import { splitPatchIntoFileChunks, findPatchChunk } from "../core/patch/chunks";
import { normalizePatchText } from "../core/patch/normalize";
import type { DiffFile } from "../core/types";
import type { HunkDiffFile, HunkDiffFileInput } from "./types";

const NORMALIZED_HUNK_DIFF_FILES = new WeakSet<HunkDiffFile>();

/** Count visible additions and deletions from Pierre metadata. */
export const countHunkDiffStats = countDiffStats;

/** Build Hunk's public OpenTUI file model with normalized paths and default stats. */
export function createHunkDiffFile(input: HunkDiffFileInput): HunkDiffFile {
  const metadata = normalizeDiffMetadataPaths(input.metadata);
  const path = normalizeDiffPath(input.path) ?? metadata.name;
  const previousPath = normalizeDiffPath(input.previousPath) ?? metadata.prevName;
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

/** Parse unified diff text into Hunk's public OpenTUI file model. */
export function createHunkDiffFilesFromPatch(patchText: string, sourceId = "patch") {
  const normalizedPatchText = normalizePatchText(patchText);
  const chunks = splitPatchIntoFileChunks(normalizedPatchText);

  return parsePatchFiles(normalizedPatchText, sourceId, true)
    .flatMap((entry) => entry.files)
    .map((metadata, index) =>
      createHunkDiffFile({
        id: `${sourceId}:${index}:${normalizeDiffPath(metadata.name) ?? metadata.name}`,
        metadata,
        patch: findPatchChunk(metadata, chunks, index),
      }),
    );
}

/** Adapt a list of public OpenTUI files into Hunk's internal review file model. */
export function toInternalDiffFiles(files: HunkDiffFileInput[]) {
  return files.map(toInternalDiffFile);
}
