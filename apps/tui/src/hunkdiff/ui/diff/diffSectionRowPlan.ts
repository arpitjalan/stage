// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import type { DiffFile, LayoutMode } from "../../core/types";
// STAGE: VisibleAgentNote import excised (agent notes feature removed)
import type { AppTheme } from "../themes";
import { findMaxLineNumber, findMaxLineNumberInRows } from "./codeColumns";
import { expandCollapsedRows, type FileSourceStatus } from "./expandCollapsedRows";
// STAGE: per-file layout (a one-sided file stacks inside a split stream).
import { resolveFileLayout } from "./fileLayout";
import {
  buildSplitRows,
  buildStackRows,
  type FileViewStyle,
  type HighlightedDiffCode,
  type InlineNote,
  type RenderSpan,
} from "./pierre";
import { buildReviewRenderPlan, type PlannedReviewRow } from "./reviewRenderPlan";

const EMPTY_EXPANDED_GAP_KEYS: ReadonlySet<string> = new Set();
// STAGE: EMPTY_VISIBLE_AGENT_NOTES excised (agent notes feature removed)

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
  // STAGE: stage's file-view presentation (single gutter / gutter hints).
  fileViewStyle?: FileViewStyle;
  // STAGE: this file's inline review cards. The plumbing geometry reaches
  // buildStackRows through here — measureDiffSectionGeometry never calls the
  // builder directly, so a note that stops at this boundary would leave the
  // measured rows one short of the rendered ones.
  notes?: readonly InlineNote[];
}

/** Build Pierre rows for one file using the selected terminal diff layout.
 *  STAGE: resolveFileLayout has the last word — a one-sided file stacks
 *  inside a split stream, and the measure resolves identically, so rows and
 *  geometry cannot disagree about which builder ran. */
function buildBaseRows(
  file: DiffFile,
  paneLayout: Exclude<LayoutMode, "auto">,
  highlightedDiff: HighlightedDiffCode | null | undefined,
  theme: AppTheme,
  // STAGE: stack-only — file views force the stack layout.
  fileViewStyle?: FileViewStyle,
  // STAGE: inline review cards. BOTH builders take them — the plan must carry
  // the same rows the body mounts, or rowBounds and the rendered array stop
  // being the same length and windowing silently switches off.
  notes?: readonly InlineNote[],
) {
  return resolveFileLayout(file, paneLayout) === "split"
    ? buildSplitRows(file, highlightedDiff ?? null, theme, notes)
    : buildStackRows(file, highlightedDiff ?? null, theme, fileViewStyle, notes);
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
  notes,
}: BuildDiffSectionRowPlanOptions): DiffSectionRowPlan {
  if (!file) {
    return {
      lineNumberDigits: 1,
      plannedRows: [],
    };
  }

  const baseRows = buildBaseRows(file, layout, highlightedDiff, theme, fileViewStyle, notes);
  const expansionSide = file.metadata.type === "deleted" ? "old" : "new";
  const rows = expandCollapsedRows(baseRows, {
    // STAGE: the rows above, not the pane — expansion emits rows shaped like
    // the ones it is expanding into.
    layout: resolveFileLayout(file, layout),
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
