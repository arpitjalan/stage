// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import type { MouseEvent } from "@opentui/core"; // STAGE: onCodeClick event type
import type { FileDiffMetadata } from "@pierre/diffs";
import type { FileViewStyle } from "../ui/diff/pierre";
import type { HunkDiffThemeName } from "./themes";
// STAGE: theme props also accept a pre-resolved AppTheme (transparency etc.).
import type { AppTheme } from "../ui/themes/types";

export type HunkDiffLayout = "split" | "stack";

/** Line stats shown by public Hunk OpenTUI primitives. */
export interface HunkDiffStats {
  additions: number;
  deletions: number;
}

/** Input accepted by public OpenTUI components before defaults are normalized. */
export interface HunkDiffFileInput {
  id: string;
  metadata: FileDiffMetadata;
  language?: string;
  path?: string;
  previousPath?: string;
  patch?: string;
  stats?: HunkDiffStats;
  isBinary?: boolean;
  isTooLarge?: boolean;
  isUntracked?: boolean;
  statsTruncated?: boolean;
}

/** Normalized diff file returned by createHunkDiffFile and patch helpers. */
export interface HunkDiffFile extends Omit<HunkDiffFileInput, "stats"> {
  stats: HunkDiffStats;
}

export interface HunkDiffSelection {
  fileId: string;
  hunkIndex: number;
}

/** Public props shared by single-file diff body and view components. */
// STAGE: row windowing — one visible interval in body-local row units.
export interface DiffViewportBounds {
  top: number;
  height: number;
}

export interface HunkDiffBodyProps {
  file?: HunkDiffFileInput;
  layout?: HunkDiffLayout;
  width: number;
  theme?: HunkDiffThemeName | AppTheme;
  showLineNumbers?: boolean;
  showHunkHeaders?: boolean;
  wrapLines?: boolean;
  horizontalOffset?: number;
  highlight?: boolean;
  selectedHunkIndex?: number;
  // STAGE: when set, only rows intersecting this body-local interval mount;
  // the skipped height renders as spacer boxes (row windowing).
  visibleBodyBounds?: DiffViewportBounds;
  // STAGE: stage's file-view presentation (single gutter / gutter hints).
  fileViewStyle?: FileViewStyle;
  // STAGE: paint one NEW-side line's row with this background (the search
  // preview's focus line). Stack rows only — file views always stack.
  focusLine?: { line: number; query: string; bg: string };
  // STAGE: the main-pane select mode's cursor/range, in PLANNED-ROW indexes
  // (the same positional space measureDiffSectionGeometry addresses). Rows in
  // [rangeStart, rangeEnd] paint rangeBg; the cursor row's rail paints
  // cursorColor. Also mounts a second window slice around the cursor so
  // far jumps land on real rows, not spacers.
  lineCursor?: LineCursor;
  // STAGE: review comments — paint the row background of every NEW-side line
  // in `lines`. Matched in the mount loop by row.cell.newLineNumber, like
  // focusLine. Resolved into lineRangeBg, which is a SINGLE slot, so the
  // cursor range always wins (see resolveLineRangeBg). Stack rows only.
  markedLines?: MarkedLines;
  // STAGE: in-view content search — every mounted row's occurrences of `query`
  // paint matchBg; the CURRENT match's occurrences paint current.bg instead
  // (two-tier, no row band — bands mean cursors, occurrence bg means matches).
  // Coexists with focusLine (separate props). Stack rows only.
  searchOverlay?: SearchOverlay;
  // STAGE: the code-nav cursor — paint ONE new-side line's identifier span with
  // `bg`. Matched in the mount loop by row.cell.newLineNumber === line (exactly
  // like focusLine); start/end are RENDERED-text offsets (the host mapped raw→
  // rendered). Applied after search overlays so the cursor wins. Stack rows only.
  identCursor?: IdentCursor;
  // STAGE: LSP diagnostics — underline runs painted in the severity color,
  // matched in the mount loop by row.cell.newLineNumber === line (like
  // identCursor). start/end are RENDERED-text offsets. Applied BEFORE search
  // and identCursor so a cursor/match bg still wins on a collision. Stack rows
  // only; errors must come first in the list (first covering mark wins).
  diagnostics?: DiagnosticSpan[];
  // STAGE: a click on the diff body — forwarded raw (global x/y + isDragging)
  // so the stage layer (MainPane) resolves it to a file line + column and
  // places the code-nav cursor. The renderer only delivers the event; it never
  // resolves or drives focus.
  onCodeClick?: (event: MouseEvent) => void;
}

// STAGE: one underlined diagnostic run on one new-side line.
export interface DiagnosticSpan {
  line: number;
  start: number;
  end: number;
  fg: string;
}

// STAGE: shared code-nav cursor span (see HunkDiffBodyProps.identCursor).
export interface IdentCursor {
  line: number;
  start: number;
  end: number;
  bg: string;
}

// STAGE: one body's commented new-side lines, as inclusive [start, end] RANGES
// (see HunkDiffBodyProps.markedLines). Ranges, not a line list: a comment may
// legitimately span a whole file (anchor + `>`), and materializing one integer
// per line would allocate per line AND rebuild on every unrelated comment edit.
// Row testing is O(comments), which is a handful, against O(1) with no
// allocation at all.
export interface MarkedLines {
  ranges: readonly (readonly [number, number])[];
  bg: string;
}

// STAGE: a multi-file stream's marks, keyed by HunkDiffFile.id. Routing by id
// (not path) is load-bearing: one stream can render the same path twice — the
// working tree's unstaged and staged sections — whose new-side line numbers
// address different blobs.
export interface MarkedLinesByFile {
  byFileId: ReadonlyMap<string, readonly (readonly [number, number])[]>;
  bg: string;
}

// STAGE: shared select-mode cursor shape (see HunkDiffBodyProps.lineCursor).
export interface LineCursor {
  index: number;
  rangeStart: number;
  rangeEnd: number;
  cursorColor: string;
  rangeBg: string;
  // STAGE: which file body this descriptor addresses, for multi-file streams.
  // Ranges are file-local, so exactly one body ever receives it. Absent keeps
  // the pre-existing single-file behavior.
  fileId?: string;
}

// STAGE: the main-search overlay for one file body — a highlight query and,
// when the current match sits in THIS file, its {line, side} + the stronger
// occurrence bg its row paints instead of matchBg. Old-side lines (deletions)
// can be current; the current match keys on side, not just the new line
// number, so a deletion row can carry the strong tier.
export interface SearchOverlay {
  query: string;
  matchBg: string;
  current?: { line: number; side: "old" | "new"; bg: string };
}

/** Public props for the reusable OpenTUI diff convenience component. */
export interface HunkDiffViewProps extends Omit<HunkDiffBodyProps, "file"> {
  diff?: HunkDiffFileInput;
  scrollable?: boolean;
}

export interface HunkDiffFileHeaderProps {
  file: HunkDiffFileInput;
  width: number;
  theme?: HunkDiffThemeName | AppTheme;
  onSelect?: () => void;
}

export interface HunkReviewStreamProps {
  files: HunkDiffFileInput[];
  layout?: HunkDiffLayout;
  width: number;
  theme?: HunkDiffThemeName | AppTheme;
  selection?: HunkDiffSelection;
  showFileHeaders?: boolean;
  showFileSeparators?: boolean;
  showLineNumbers?: boolean;
  showHunkHeaders?: boolean;
  wrapLines?: boolean;
  horizontalOffset?: number;
  highlight?: boolean;
  onSelectionChange?: (selection: HunkDiffSelection) => void;
  // STAGE: row windowing — the scrollbox viewport (content coordinates) and
  // this stream's own starting row within that content. When present, each
  // file body mounts only its visible rows and offscreen files collapse to
  // spacers; highlight loading is gated to near-viewport files.
  viewport?: DiffViewportBounds;
  contentOffset?: number;
  // STAGE: stage's file-view presentation (single gutter / gutter hints).
  fileViewStyle?: FileViewStyle;
  // STAGE: paint one NEW-side line's row with this background (the search
  // preview's focus line). Stack rows only — file views always stack.
  focusLine?: { line: number; query: string; bg: string };
  // STAGE: the main-pane select mode's cursor/range. Routed to the body whose
  // file.id matches lineCursor.fileId; without one, only a single-file stream
  // receives it (the pre-existing rule).
  lineCursor?: LineCursor;
  // STAGE: the code-nav cursor's identifier span (single-file streams only).
  identCursor?: IdentCursor;
  // STAGE: LSP diagnostic underlines (single-file streams only — the marks
  // address ONE file's new-side line space).
  diagnostics?: DiagnosticSpan[];
  // STAGE: review comments across the whole stream, forwarded PER BODY by
  // file.id (unlike focusLine, which hands one value to every body).
  markedLines?: MarkedLinesByFile;
  // STAGE: a diff-body click (single-file streams only — the resolver needs one
  // navTarget). Forwarded raw to the stage layer; see HunkDiffBodyProps.
  onCodeClick?: (event: MouseEvent) => void;
  // STAGE: in-view content search. The highlight query paints on every file's
  // rows; the current match's strong tier is scoped by fileIndex to that one
  // file's body.
  searchOverlay?: {
    query: string;
    matchBg: string;
    current?: { fileIndex: number; line: number; side: "old" | "new"; bg: string };
  };
}

export interface HunkFileNavProps {
  files: HunkDiffFileInput[];
  selectedFileId?: string;
  width: number;
  theme?: HunkDiffThemeName | AppTheme;
  onSelectFile?: (fileId: string) => void;
}
