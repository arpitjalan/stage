// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
export { parseDiffFromFile, parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
export { HUNK_DIFF_THEME_NAMES, type HunkDiffThemeName } from "./themes";
// STAGE: expose theme resolution so the host app can pass modified theme
// objects (transparent surfaces) through the components' theme prop.
export { resolveTheme, withTransparentSurfaces } from "../ui/themes";
export type { AppTheme } from "../ui/themes/types";
export { HunkDiffBody } from "./HunkDiffBody";
export { HunkDiffFileHeader } from "./HunkDiffFileHeader";
export { HunkDiffView } from "./HunkDiffView";
export { HunkFileNav } from "./HunkFileNav";
export { HunkReviewStream } from "./HunkReviewStream";
// STAGE: row-windowing surface (stream offsets for the shell's scroll math).
export {
  measureFocusLineTop,
  measureReviewStreamGeometry,
  type StreamGeometry,
  type StreamGeometryOptions,
} from "./streamGeometry";
export type { DiffViewportBounds } from "./types";
export { countHunkDiffStats, createHunkDiffFile, createHunkDiffFilesFromPatch } from "./model";
// STAGE: staging surface — stage's staging editor renders through the row primitives
// directly (cursor on our own PatchRow model), so the pieces below are public here.
export { toInternalDiffFile } from "./model";
// STAGE: single-file views suppress the in-stream file header and put its
// label in the pane title instead (mainContent's fileTitle) — through THIS
// function, so the title says exactly what the header would have.
export { fileLabelParts } from "../ui/lib/files";
export { DiffRowView } from "../ui/diff/renderRows";
// STAGE: select-mode surface — the main pane's line cursor yanks the
// renderer-accurate row text and addresses planned-row indexes. The mouse
// selection's clean re-render maps painted cells through the same layout.
export { renderCodeOnlyPlannedRowText, rowCodeOffsetAt } from "../ui/diff/renderRows";
export type { PlannedReviewRow } from "../ui/diff/reviewRenderPlan";
export type { DiagnosticSpan, IdentCursor, LineCursor } from "./types";
export {
  buildStackRows,
  stackHunkContent,
  type DiffRow,
  type HighlightedDiffCode,
  // STAGE: the inline review card's data shape — the stage layer projects its
  // comment model onto this and routes it per HunkDiffFile.id.
  type InlineNote,
  type InlineNotesByFile,
  // STAGE: the select model projects a row onto one side, and that projection
  // carries the cell's spans — so the span type has to be public too.
  type RenderSpan,
  type StackLineCell,
} from "../ui/diff/pierre";
// STAGE: the card's rendered lines and its placement, exported together so an
// invariant guard can pin measure and render to the same array. NOT the raw
// rail: it varies by card width now (narrow panes drop the indent, split docks
// to one pane), so anything deriving a width from a fixed prefix string would
// be wrong — ask noteCardLayout instead.
export { noteCardLayout, noteCardLines } from "../ui/diff/noteCard";
export { useHighlightedDiff } from "../ui/diff/useHighlightedDiff";
export {
  measureDiffSectionGeometry,
  type DiffSectionGeometry,
} from "../ui/diff/diffSectionGeometry";
export { findMaxLineNumber } from "../ui/diff/codeColumns";
// STAGE: the per-FILE layout rule. Rows and geometry apply it themselves; the
// shell needs it for the column arithmetic they cannot do for it (which pane
// an x lands in, which column a drag copies, whether `tab` has anywhere to go).
export { oneSidedFileSide, resolveFileLayout } from "../ui/diff/fileLayout";
// The internal review-file model that buildStackRows/measureDiffSectionGeometry consume
// (produced by toInternalDiffFile), aliased to avoid clashing with consumer DiffFile types.
export type { DiffFile as InternalDiffFile } from "../core/types";
export type {
  HunkDiffBodyProps,
  HunkDiffFile,
  HunkDiffFileHeaderProps,
  HunkDiffFileInput,
  HunkDiffLayout,
  HunkDiffSelection,
  HunkDiffStats,
  HunkDiffViewProps,
  HunkFileNavProps,
  HunkReviewStreamProps,
} from "./types";
