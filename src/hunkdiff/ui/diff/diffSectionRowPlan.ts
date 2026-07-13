// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked CHUNK:.
import type { DiffFile, LayoutMode } from "../../core/types";
// CHUNK: VisibleAgentNote import excised (agent notes feature removed)
import type { AppTheme } from "../themes";
import { findMaxLineNumber, findMaxLineNumberInRows } from "./codeColumns";
import { expandCollapsedRows, type FileSourceStatus } from "./expandCollapsedRows";
import {
  buildSplitRows,
  buildStackRows,
  type FileViewStyle,
  type HighlightedDiffCode,
  type RenderSpan,
} from "./pierre";
import { buildReviewRenderPlan, type PlannedReviewRow } from "./reviewRenderPlan";

const EMPTY_EXPANDED_GAP_KEYS: ReadonlySet<string> = new Set();
// CHUNK: EMPTY_VISIBLE_AGENT_NOTES excised (agent notes feature removed)

export interface DiffSectionRowPlan {
  lineNumberDigits: number;
  plannedRows: PlannedReviewRow[];
}

export interface BuildDiffSectionRowPlanOptions {
  expandedKeys?: ReadonlySet<string>;
  file: DiffFile | undefined;
  highlightedDiff?: HighlightedDiffCode | null;
  layout: Exclude<LayoutMode, "auto">;
  showHunkHeaders: boolean;
  sourceLineSpans?: (line: string | undefined, sourceLineNumber: number) => RenderSpan[];
  sourceStatus?: FileSourceStatus | undefined;
  theme: AppTheme;
  // CHUNK: chunk's file-view presentation (single gutter / gutter hints).
  fileViewStyle?: FileViewStyle;
}

/** Build Pierre rows for one file using the selected terminal diff layout. */
function buildBaseRows(
  file: DiffFile,
  layout: Exclude<LayoutMode, "auto">,
  highlightedDiff: HighlightedDiffCode | null | undefined,
  theme: AppTheme,
  // CHUNK: stack-only — file views force the stack layout.
  fileViewStyle?: FileViewStyle,
) {
  return layout === "split"
    ? buildSplitRows(file, highlightedDiff ?? null, theme)
    : buildStackRows(file, highlightedDiff ?? null, theme, fileViewStyle);
}

/** Build the shared file-level diff plan consumed by rendering and geometry measurement. */
export function buildDiffSectionRowPlan({
  expandedKeys = EMPTY_EXPANDED_GAP_KEYS,
  file,
  highlightedDiff = null,
  layout,
  showHunkHeaders,
  sourceLineSpans,
  sourceStatus,
  theme,
  fileViewStyle,
}: BuildDiffSectionRowPlanOptions): DiffSectionRowPlan {
  if (!file) {
    return {
      lineNumberDigits: 1,
      plannedRows: [],
    };
  }

  const baseRows = buildBaseRows(file, layout, highlightedDiff, theme, fileViewStyle);
  const expansionSide = file.metadata.type === "deleted" ? "old" : "new";
  const rows = expandCollapsedRows(baseRows, {
    layout,
    expandedKeys,
    sourceLineSpans,
    sourceStatus,
    side: expansionSide,
  });

  return {
    lineNumberDigits: String(findMaxLineNumberInRows(rows, findMaxLineNumber(file))).length,
    plannedRows: buildReviewRenderPlan({
      fileId: file.id,
      rows,
      showHunkHeaders,
    }),
  };
}
