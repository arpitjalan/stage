// STAGE: stage-authored — the per-FILE half of the diff layout decision.
// Upstream hunk resolves ONE layout for a whole stream; a file whose
// counterpart side is empty by construction has nothing to put in the second
// column, so it stacks inside a split pane and takes the single gutter its one
// side needs.
import type { FileDiffMetadata } from "@pierre/diffs";
import type { LayoutMode } from "../../core/types";

/** The layouts a file can actually render under ("auto" is the shell's). */
export type ResolvedLayout = Exclude<LayoutMode, "auto">;

/** The one side a file's lines live on, or undefined when both are real. */
export type OneSidedFileSide = "old" | "new";

/** Enough of a file to decide: the public and internal models both satisfy it. */
export interface LayoutFile {
  metadata: FileDiffMetadata;
}

/**
 * The side a one-sided file's lines live on: a created file has no old lines,
 * a deleted one no new ones. Deliberately keyed on the file's STATUS, not on
 * "the patch has no deletions" — a modification's context lines populate both
 * columns, so an all-additions edit is still a two-sided file.
 */
export function oneSidedFileSide(file: LayoutFile): OneSidedFileSide | undefined {
  const type = file.metadata.type;
  return type === "new" ? "new" : type === "deleted" ? "old" : undefined;
}

/**
 * The layout ONE file renders under. Split spends half the pane on the old
 * column, and for a created or deleted file that column is blank down its whole
 * length — the content wraps into half a pane to make room for nothing. Such a
 * file stacks instead, and it overrides an EXPLICIT split too: the setting asks
 * for a comparison, and there is nothing here to compare against.
 *
 * Idempotent, and applied inside both the row builder and the geometry measure,
 * so a caller that hands either of them the pane's layout still gets the file's
 * own rows. What they cannot do for a caller is COLUMN arithmetic — which pane
 * an x lands in, which column a drag copies — so every site doing that must
 * resolve here too, per file.
 */
export function resolveFileLayout(file: LayoutFile, layout: ResolvedLayout): ResolvedLayout {
  return layout === "split" && oneSidedFileSide(file) !== undefined ? "stack" : layout;
}
