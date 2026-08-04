// Geometry/mapping for the main pane's SELECT MODE (v in a file view): a line
// cursor over the read view's own planned rows. One module consumed by BOTH
// useMainSelect (strides, yank text, cursor placement) and MainPane (cursor
// render + scroll-follow) so the two sides can never derive different row
// bounds from the same inputs — the stagingView idiom, minus the alignment
// guards: the cursor addresses measureDiffSectionGeometry's OWN plannedRows,
// so a second row model (and its misalignment class) never exists.

import {
  measureDiffSectionGeometry,
  measureReviewStreamGeometry,
  renderCodeOnlyPlannedRowText,
  resolveFileLayout,
  rowCodeOffsetAt,
  toInternalDiffFile,
  type AppTheme,
  type DiffSectionGeometry,
  type HunkDiffFile,
  type InlineNotesByFile,
  type PlannedReviewRow,
  type RenderSpan,
  type StreamGeometry,
  type StreamGeometryOptions,
} from "../../hunkdiff/opentui";
// Not on the hunkdiff/opentui barrel (MainPane and codeNavView deep-import the
// renderer the same way): the split panes' widths are a render detail the
// column mapping has to reproduce, not part of the renderer's public surface.
import { resolveSplitPaneWidths } from "../../hunkdiff/ui/diff/codeColumns";
import { wrapText } from "../../lib/text";
import type { SignatureStatus } from "../../core/types";
import { commitHeaderRowCount } from "./commitSignature";
import type { AnchorLine } from "./reviewText";

/** Which column of the diff the cursor addresses. Stack rows carry both sides
 *  on one cell, so the value only picks which line number is authoritative
 *  there; in split it picks a pane. */
export type SelectSide = "old" | "new";

/**
 * The line a (row, side) pair addresses. Deliberately NOT StackLineCell: that
 * type carries singleGutter/hint/moveKind a SplitLineCell has no counterpart
 * for, and a projection that claimed them would invent presentation the split
 * renderer never applies.
 */
export interface SideCell {
  kind: "context" | "addition" | "deletion";
  sign: string;
  oldLineNumber?: number;
  newLineNumber?: number;
  spans: RenderSpan[];
  /** Feeds renderCodeOnlyPlannedRowText's existing `side` filter; undefined for
   *  stack, whose one cell IS the line. */
  textSide?: "left" | "right";
}

/**
 * THE single place layout enters the select model. A stack row is one line
 * carrying both numbers, so either side returns it verbatim; a split row is
 * two lines, so `old` reads the left cell and `new` the right, and an `empty`
 * filler returns null — there is nothing there to rest on, yank or comment.
 * Structural rows (hunk headers, collapsed gaps, review cards) are null on
 * both sides.
 *
 * This does NOT replace the text path: consumers still render through
 * renderCodeOnlyPlannedRowText with `side: cell.textSide`. What it supplies is
 * line numbers, sign, kind and selectability.
 */
export function sideCell(planned: PlannedReviewRow, side: SelectSide): SideCell | null {
  const row = planned.row;
  if (row.type === "stack-line") {
    return {
      kind: row.cell.kind,
      sign: row.cell.sign,
      oldLineNumber: row.cell.oldLineNumber,
      newLineNumber: row.cell.newLineNumber,
      spans: row.cell.spans,
    };
  }
  if (row.type !== "split-line") {
    return null;
  }
  const cell = side === "old" ? row.left : row.right;
  if (cell.kind === "empty") {
    return null;
  }
  const other = side === "old" ? row.right : row.left;
  // A CONTEXT row is ONE unchanged line rendered twice, so both numbers name it
  // and the counterpart is real — exactly what a stack row reports. Without it a
  // left-column context selection looks like a pure deletion to
  // selectRangeAnchor, which then files an unchanged line as an old-side comment
  // and jumps ABOVE it (review-caught). For a CHANGED row the two columns are
  // two different lines, so the other side stays undefined — which is what makes
  // selectRangeAnchor pick the right side there.
  const counterpart =
    cell.kind === "context" && other.kind === "context" ? other.lineNumber : undefined;
  return {
    kind: cell.kind,
    sign: cell.sign,
    oldLineNumber: side === "old" ? cell.lineNumber : counterpart,
    newLineNumber: side === "new" ? cell.lineNumber : counterpart,
    spans: cell.spans,
    textSide: side === "old" ? "left" : "right",
  };
}

/** The file-view presentation select mode operates over (mainContent.fileView). */
export type SelectFileViewStyle = "hints" | "inplace";

/** The MainContent fields eligibility reads (structural: ui/lib must not
 *  import controller types; MainContent satisfies this shape). */
export interface SelectableContent {
  kind: string;
  fileView?: SelectFileViewStyle;
  /** The pane title already names the one file every section shows, so
   *  MainPane renders no in-stream file headers — a row per file that this
   *  walk must not count either. See MainContent's own doc for the rule. */
  pathTitled?: true;
  sections?: Array<{ label?: string; files: HunkDiffFile[] }>;
  truncation?: unknown;
  note?: string;
}

/**
 * Whether the review stream renders a header row per file. `showChrome` is the
 * caller's file-view rule (a file view hides file AND hunk headers); pathTitled
 * additionally hides the FILE headers alone, and that half of the rule lives
 * here because FOUR callers measure or paint against it: MainPane's render
 * (one value, spent on both its measure and its mount), this module's
 * select/copy walk, this module's navTargetOf (code-nav's click-to-place
 * offset), and mainSearch's scroll math. A disagreement between any two puts
 * every file body a row off its measured top — a click that lands on the
 * wrong line, not a crash. Pinned by mainSelectView.test.ts.
 */
export function showFileHeadersFor(
  showChrome: boolean,
  // `kind` is carried only to keep this off TypeScript's weak-type path: a
  // parameter whose every member is optional rejects the content unions,
  // which have no other property in common with it.
  content: { kind: string; pathTitled?: true },
): boolean {
  return showChrome && content.pathTitled !== true;
}

/** The content select mode can operate on, plus its scroll-offset context. */
export interface SelectTarget {
  file: HunkDiffFile;
  fileViewStyle: SelectFileViewStyle;
  /** Rows between scroll-content top and the file body (banner/note/label). */
  offsetRows: number;
}

/**
 * File views only: single file, single section, forced-stack rendering — the
 * cursor's planned-row index space is exactly what HunkDiffBody mounts. THE
 * single eligibility/offset source: the controller (enter/yank) and MainPane
 * (render/scroll-follow) both resolve through here, so the two ends of the
 * cursor's index↔scroll mapping cannot drift. offsetRows mirrors MainPane's
 * streamOffsets: banner row, note row, section label; file views hide file
 * headers, so the body starts at the stream offset.
 */
export function selectTargetOf(content: SelectableContent): SelectTarget | null {
  if (content.kind !== "diff" || content.fileView === undefined) {
    return null;
  }
  const section = content.sections?.[0];
  const file = section?.files[0];
  if (content.sections?.length !== 1 || !section || section.files.length !== 1 || !file) {
    return null;
  }
  let offsetRows = content.truncation !== undefined ? 1 : 0;
  if (content.note !== undefined) {
    offsetRows += 1;
  }
  if (section.label) {
    offsetRows += 1;
  }
  return { file, fileViewStyle: content.fileView, offsetRows };
}

/** The nav-cursor target — file views AND single-section, single-file COMPACT
 *  diffs (fileView undefined). Its fileViewStyle may be undefined. */
export interface NavTarget {
  file: HunkDiffFile;
  /** undefined for a compact diff (rendered WITH hunk headers, and with file
   *  headers unless the content is pathTitled); else the file-view
   *  presentation. */
  fileViewStyle: SelectFileViewStyle | undefined;
  offsetRows: number;
}

/**
 * The code-nav cursor's target (used ONLY by useCodeNav + MainPane's
 * identCursor/diagnostics — NEVER copy or select mode, which stay on the
 * file-view-only selectTargetOf, A6). Accepts a single-section, single-file
 * COMPACT diff (fileView undefined) in addition to file views: added rows carry
 * new-side line numbers there just as in a file view, so the identifier cursor
 * is meaningful. A file with BOTH staged and unstaged changes is two sections
 * and stays rejected (single-section guard) — the cursor is unavailable there.
 * For file views this returns exactly what selectTargetOf does.
 */
export function navTargetOf(content: SelectableContent): NavTarget | null {
  if (content.kind !== "diff") {
    return null;
  }
  const section = content.sections?.[0];
  const file = section?.files[0];
  if (content.sections?.length !== 1 || !section || section.files.length !== 1 || !file) {
    return null;
  }
  let offsetRows = content.truncation !== undefined ? 1 : 0;
  if (content.note !== undefined) {
    offsetRows += 1;
  }
  if (section.label) {
    offsetRows += 1;
  }
  // A compact diff renders WITH the file header row above the body; file views
  // hide it, and so does a pathTitled one. Count that row where it is really
  // rendered or activate()'s top-line anchor and scroll-follow drift by one
  // (A7). The truncation/note/label terms stay.
  if (showFileHeadersFor(content.fileView === undefined, content)) {
    offsetRows += 1;
  }
  return { file, fileViewStyle: content.fileView, offsetRows };
}

/** The main pane's content width (PaneShell chrome), MainPane's own formula. */
export function mainSelectContentWidth(paneWidth: number) {
  return Math.max(20, paneWidth - 2);
}

/**
 * Measured geometry for one file view, with the EXACT parameters MainPane's
 * render path uses (stack layout, headers hidden) — the cursor's index space
 * is geometry.plannedRows, positionally aligned with what HunkDiffBody
 * mounts. toInternalDiffFile caches per normalized file, so this and
 * HunkDiffBody's own measurement share one section-geometry cache entry:
 * per-keypress calls are cache hits, never a re-measure.
 */
export function selectGeometry(
  file: HunkDiffFile,
  theme: AppTheme,
  contentWidth: number,
  wrap: boolean,
  fileViewStyle: SelectFileViewStyle | undefined,
  // Inline review cards for the WHOLE stream; this file's are looked up by id.
  // REQUIRED (not optional): a caller that forgets them measures a render that
  // never happens, and every row below a card resolves one card-height wrong.
  // Pass undefined only where no card can exist.
  notes: InlineNotesByFile | undefined,
  // The layout the pane actually renders. Defaults to stack because a file
  // view forces stack in any setting and most callers are file-view-only; a
  // caller over compact/multi-file content MUST pass the resolved layout, or
  // the cursor measures rows the reader is not looking at.
  layout: "split" | "stack" = "stack",
): DiffSectionGeometry {
  // A compact diff (fileViewStyle undefined) renders WITH hunk headers; file
  // views hide them (MainPane: showHunkHeaders={!fileView}). The geometry MUST
  // match, or the cursor's row lookups misalign by every header row — the
  // load-bearing correctness pass for the compact-diff cursor.
  const showHunkHeaders = fileViewStyle === undefined;
  return measureDiffSectionGeometry(
    toInternalDiffFile(file),
    layout,
    showHunkHeaders,
    theme,
    contentWidth,
    true,
    wrap,
    undefined,
    undefined,
    fileViewStyle,
    notes?.get(file.id),
  );
}

/**
 * True for rows the cursor may rest on IN THE GIVEN COLUMN: visible CONTENT
 * lines only. Both of the mode's outputs — yank and the review anchor — read
 * the addressed side's cell and skip everything else, so resting on a hunk
 * header, a collapsed gap or a split row whose column holds an `empty` filler
 * is a dead position that answers "nothing to yank"/"nothing to comment on".
 * File views are unaffected (their headers are already 0-high and they have no
 * gaps); the rule earns its keep on compact and multi-file diffs, where the
 * FIRST row of the stream is a `@@` header and would otherwise be where the
 * cursor opens.
 */
function selectable(geometry: DiffSectionGeometry, index: number, side: SelectSide) {
  const bounds = geometry.rowBounds[index];
  const planned = geometry.plannedRows[index];
  return (
    bounds !== undefined &&
    bounds.height > 0 &&
    planned !== undefined &&
    sideCell(planned, side) !== null
  );
}

/** Whether ANY row is selectable in `side`'s column — decision 7's per-column
 *  half of file eligibility, and what `tab` refuses on. */
export function hasSelectableRow(geometry: DiffSectionGeometry, side: SelectSide) {
  return firstSelectableRow(geometry, side) !== -1;
}

/**
 * A line number PLUS the column it is a line of. The pair is what makes a
 * layout flip re-findable: the number alone is ambiguous, because old line 4
 * and new line 4 are different lines the moment anything above them changed.
 */
export interface SelectedLine {
  line: number;
  side: SelectSide;
}

/**
 * The file line a cursor at (index, side) addresses, or null. Stored on the
 * select state so a LAYOUT FLIP can re-anchor by line: row indexes are
 * layout-specific (split pairs a deletion with an addition on one row, stack
 * sequences them), so the index alone means nothing across the flip.
 *
 * A stack deletion row under a "new"-side cursor has no new number; it falls
 * back to the old one rather than returning null, because the line the reader
 * is looking at is still a real, re-findable line — but it REPORTS that side,
 * because looking that number up in the other column silently lands on an
 * unrelated line (review-caught).
 */
export function selectedLineAt(
  geometry: DiffSectionGeometry,
  index: number,
  side: SelectSide,
): SelectedLine | null {
  const planned = geometry.plannedRows[index];
  const cell = planned ? sideCell(planned, side) : null;
  if (!cell) {
    return null;
  }
  const preferred = side === "new" ? cell.newLineNumber : cell.oldLineNumber;
  if (preferred !== undefined) {
    return { line: preferred, side };
  }
  if (cell.oldLineNumber !== undefined) {
    return { line: cell.oldLineNumber, side: "old" };
  }
  if (cell.newLineNumber !== undefined) {
    return { line: cell.newLineNumber, side: "new" };
  }
  return null;
}

/** First selectable row index, or -1 when the column has none. */
export function firstSelectableRow(geometry: DiffSectionGeometry, side: SelectSide = "new") {
  for (let index = 0; index < geometry.rowBounds.length; index += 1) {
    if (selectable(geometry, index, side)) {
      return index;
    }
  }
  return -1;
}

/** Last selectable row index, or -1 when the column has none. */
export function lastSelectableRow(geometry: DiffSectionGeometry, side: SelectSide = "new") {
  for (let index = geometry.rowBounds.length - 1; index >= 0; index -= 1) {
    if (selectable(geometry, index, side)) {
      return index;
    }
  }
  return -1;
}

/**
 * The selectable row at (or after) a body-local visual offset — where the
 * cursor materializes when select mode opens mid-scroll: the top visible line,
 * not row 0.
 */
export function selectableRowAtOffset(
  geometry: DiffSectionGeometry,
  bodyRow: number,
  side: SelectSide = "new",
) {
  const bounds = geometry.rowBounds;
  let low = 0;
  let high = bounds.length - 1;
  let candidate = bounds.length;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const entry = bounds[mid]!;
    if (entry.top + entry.height > bodyRow) {
      candidate = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  for (let index = candidate; index < bounds.length; index += 1) {
    if (selectable(geometry, index, side)) {
      return index;
    }
  }
  return lastSelectableRow(geometry, side);
}

/**
 * A stored cursor re-validated against CURRENT geometry: an in-range
 * selectable index passes through; anything else (content shrank under an
 * open mode — the same-title refresh keeps the cursor) snaps to the nearest
 * selectable row. -1 only when the view has no selectable rows at all.
 */
export function clampSelectableRow(
  geometry: DiffSectionGeometry,
  index: number,
  side: SelectSide = "new",
) {
  if (index >= 0 && index < geometry.rowBounds.length && selectable(geometry, index, side)) {
    return index;
  }
  if (index >= geometry.rowBounds.length) {
    return lastSelectableRow(geometry, side);
  }
  for (let candidate = Math.max(0, index); candidate < geometry.rowBounds.length; candidate += 1) {
    if (selectable(geometry, candidate, side)) {
      return candidate;
    }
  }
  return lastSelectableRow(geometry, side);
}

/**
 * Which column a cursor OPENS in: the preferred one, or the other when this
 * file has no line there at all (decision 7). A pure-deletion file has no
 * new-side row, and reporting "nothing to select" over a screen full of
 * visible deleted code is the bug this exists to prevent.
 */
export function entrySelectSide(
  geometry: DiffSectionGeometry,
  preferred: SelectSide = "new",
): SelectSide {
  if (hasSelectableRow(geometry, preferred)) {
    return preferred;
  }
  return preferred === "new" ? "old" : "new";
}

/**
 * `tab`: where the cursor lands in the OTHER column, or null to refuse because
 * that column holds no line to rest on (decision 7 — refusing beats parking
 * the cursor on an `empty` filler). Pure, and here rather than inline in the
 * controller, because its whole content is a geometry question and geometry is
 * what this module owns for both ends of the mapping.
 *
 * `clearedAnchor` reports that a live range was dropped: ranges are
 * column-scoped (decision 1), and losing one silently would be worse than not
 * moving at all, so the caller says so out loud.
 */
export function flipSelectSide(
  geometry: DiffSectionGeometry,
  state: { side: SelectSide; cursor: number; anchor: number | null },
): {
  side: SelectSide;
  cursor: number;
  cursorLine: SelectedLine | null;
  clearedAnchor: boolean;
} | null {
  const side: SelectSide = state.side === "new" ? "old" : "new";
  if (!hasSelectableRow(geometry, side)) {
    return null;
  }
  const cursor = clampSelectableRow(geometry, state.cursor, side);
  return {
    side,
    cursor,
    cursorLine: selectedLineAt(geometry, cursor, side),
    clearedAnchor: state.anchor !== null,
  };
}

/**
 * The planned-row index of a line number on `side`, or -1 — the search
 * preview's focus line, so select mode can open ON the match instead of the
 * viewport top (the stable `line:<hunk>:old|new:<n>` anchors, as
 * measureFocusLineTop reads them). Both anchors land on a split row's bounds,
 * which is what makes a left-column line addressable at all.
 */
export function selectableRowForLine(
  geometry: DiffSectionGeometry,
  line: number,
  side: SelectSide = "new",
) {
  const suffix = `:${side}:${line}`;
  for (const [index, bounds] of geometry.rowBounds.entries()) {
    if (
      bounds.height > 0 &&
      bounds.stableKeys.some((key) => key.startsWith("line:") && key.endsWith(suffix))
    ) {
      return index;
    }
  }
  return -1;
}

/** One selectable step from `from`, skipping hidden structural rows and rows
 *  whose column holds an `empty` filler; clamps. */
export function stepSelectableRow(
  geometry: DiffSectionGeometry,
  from: number,
  direction: 1 | -1,
  side: SelectSide = "new",
) {
  for (
    let index = from + direction;
    index >= 0 && index < geometry.rowBounds.length;
    index += direction
  ) {
    if (selectable(geometry, index, side)) {
      return index;
    }
  }
  return from;
}

/**
 * The selectable row ~`cells` of VISUAL height away — page strides stay one
 * screenful when wrapped rows are taller than one cell (staging's stride
 * semantics). Every row's height counts toward the distance travelled (a
 * collapsed gap or a `@@` header occupies the screen), but only SELECTABLE
 * rows are landed on: a stride that ends on a dead row would paint the cursor
 * where clampSelectableRow does not read it, and c/y would silently act on
 * the next content line instead (review-caught).
 */
export function strideSelectableRow(
  geometry: DiffSectionGeometry,
  from: number,
  direction: 1 | -1,
  cells: number,
  side: SelectSide = "new",
) {
  let travelled = 0;
  let index = from;
  let landed = from;
  while (travelled < cells) {
    index += direction;
    const bounds = geometry.rowBounds[index];
    if (!bounds) {
      break;
    }
    travelled += bounds.height;
    if (selectable(geometry, index, side)) {
      landed = index;
    }
  }
  return landed === from ? stepSelectableRow(geometry, from, direction, side) : landed;
}

/** One code-only logical line as rendered, or null for non-content rows.
 *  Blank lines are "" (a real line), hence the null/"" distinction. */
function rowCodeText(
  geometry: DiffSectionGeometry,
  index: number,
  contentWidth: number,
  theme: AppTheme,
  side: SelectSide = "new",
): string | null {
  const planned = geometry.plannedRows[index];
  const bounds = geometry.rowBounds[index];
  const cell = planned ? sideCell(planned, side) : null;
  if (!planned || !cell || !bounds || bounds.height <= 0) {
    return null;
  }
  return (
    renderCodeOnlyPlannedRowText(planned, {
      width: contentWidth,
      lineNumberDigits: geometry.lineNumberDigits,
      showLineNumbers: true,
      showHunkHeaders: false,
      wrapLines: false,
      codeHorizontalOffset: 0,
      theme,
      side: cell.textSide,
    })[0] ?? ""
  );
}

/** The first row at or after `from` that carries code text; -1 when none. */
function nextContentRow(
  geometry: DiffSectionGeometry,
  from: number,
  contentWidth: number,
  theme: AppTheme,
) {
  for (let index = Math.max(0, from); index < geometry.plannedRows.length; index += 1) {
    if (rowCodeText(geometry, index, contentWidth, theme) !== null) {
      return index;
    }
  }
  return -1;
}

/** A finished mouse selection's endpoint, in absolute screen cells. */
export interface SelectionEndpoint {
  x: number;
  y: number;
}

/** The main pane's scroll viewport, in the same screen-cell space. */
export interface PaneSelectionViewport {
  x: number;
  y: number;
  width: number;
  height: number;
  scrollTop: number;
}

/** The visible row containing a body-local visual offset, plus which wrapped
 *  sub-row the offset falls on. Exact containment — null off the content. */
export function rowAtBodyOffset(geometry: DiffSectionGeometry, bodyRow: number) {
  const bounds = geometry.rowBounds;
  let low = 0;
  let high = bounds.length - 1;
  let candidate = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (bounds[mid]!.top <= bodyRow) {
      candidate = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const entry = candidate >= 0 ? bounds[candidate] : undefined;
  if (!entry || entry.height <= 0 || bodyRow >= entry.top + entry.height) {
    return null;
  }
  return { index: candidate, subRow: bodyRow - entry.top };
}

/**
 * The CLEAN text for a finished mouse selection inside one file view — the
 * gutter-free re-render of the painted highlight, replacing the raw painted
 * cells. Matches the highlight's own extents (review-verified against the
 * native paint): a same-row selection covers [press, release) — EXCLUSIVE
 * of the cell under the release cursor (N columns dragged = N characters);
 * a multi-row selection takes the top row from its column to end of line,
 * interior rows whole, and the bottom row from its start to the release
 * column (exclusive) — falling back to the whole row when the release
 * landed off the content entirely. Whole rows are the full LOGICAL line
 * even when the no-wrap view clips it on screen (a deliberate divergence:
 * a clipped copy would be silently truncated code). Returns null when the
 * selection is not this view's to interpret (caller falls back to the
 * painted text) and "" when the highlight covers no code (caller copies
 * nothing).
 *
 * OWNERSHIP is the caller's job (the App resolver checks the selection's
 * renderables live in the main pane): coordinates cannot claim it, because
 * auto-scroll CONTENT-TRACKS the native anchor — after scrolling, anchor.y
 * legitimately sits above (negative) or below the pane rect, in the
 * CURRENT screen space. Both endpoints therefore map through the release
 * scrollTop, and out-of-range positions CLAMP: the anchor snaps into the
 * content (its row may have scrolled past the mounted range), and a
 * y-clamped focus goes boundary-complete (no meaningful release column) —
 * an auto-scrolled drag copies the full pressed-to-released range,
 * including rows never painted (the geometry knows them all).
 */
export function paintedSelectionText(
  geometry: DiffSectionGeometry,
  target: SelectTarget,
  pane: PaneSelectionViewport,
  anchor: SelectionEndpoint,
  focus: SelectionEndpoint,
  contentWidth: number,
  wrap: boolean,
  theme: AppTheme,
): string | null {
  // A plain click: the native zero-width selection copies nothing, and the
  // exclusive-release-cell rule below must not misbehave on it (an earlier
  // inclusive version was test-caught copying one character per click).
  if (anchor.x === focus.x && anchor.y === focus.y) {
    return "";
  }
  const toBodyRow = (point: SelectionEndpoint) =>
    point.y - pane.y + pane.scrollTop - target.offsetRows;
  const clampX = (x: number) => Math.max(pane.x, Math.min(x, pane.x + pane.width));

  // The content-tracked anchor may sit off the pane after auto-scroll;
  // snap it to the nearest content row (top/bottom overshoot included).
  const anchorBody = Math.max(0, toBodyRow(anchor));
  const anchorAt =
    rowAtBodyOffset(geometry, anchorBody) ??
    (() => {
      const snapped = selectableRowAtOffset(geometry, anchorBody);
      return snapped === -1 ? null : { index: snapped, subRow: 0 };
    })();
  if (anchorAt === null) {
    return null; // no content rows at all
  }
  // A focus y-clamp means the release row carries no meaningful column —
  // the far row goes boundary-complete, same as a release off the content.
  const yClamped = focus.y < pane.y || focus.y >= pane.y + pane.height;
  const clampedFocus = {
    x: clampX(focus.x),
    y: Math.max(pane.y, Math.min(focus.y, pane.y + pane.height - 1)),
  };
  const focusBody = Math.max(0, toBodyRow(clampedFocus));
  const resolvedFocus = rowAtBodyOffset(geometry, focusBody);
  const focusOffContent = yClamped || resolvedFocus === null;
  const focusAt = resolvedFocus ?? { index: lastSelectableRow(geometry), subRow: 0 };
  if (focusAt.index === -1) {
    return null;
  }

  interface RangePoint {
    at: { index: number; subRow: number };
    x: number;
    isFocus: boolean;
  }
  const points = [
    { at: anchorAt, x: clampX(anchor.x), isFocus: false },
    { at: focusAt, x: clampedFocus.x, isFocus: true },
  ].sort((a, b) => a.at.index - b.at.index || a.at.subRow - b.at.subRow || a.x - b.x) as [
    RangePoint,
    RangePoint,
  ];
  const [rawTop, bottom] = points;
  // A drag that STARTS on a non-content row — an inline review card, by far the
  // most likely one — would otherwise bail to the raw painted cells, copying
  // the card's ▎ rail and its comment text. Advance the top endpoint to the
  // next real code row instead, taken from its start: nothing above it was code.
  const advancedIndex =
    rowCodeText(geometry, rawTop.at.index, contentWidth, theme) === null
      ? nextContentRow(geometry, rawTop.at.index, contentWidth, theme)
      : rawTop.at.index;
  if (advancedIndex === -1 || advancedIndex > bottom.at.index) {
    return ""; // the selection covers no code at all
  }
  const advancedTop = advancedIndex !== rawTop.at.index;
  const top: RangePoint = advancedTop
    ? { at: { index: advancedIndex, subRow: 0 }, x: pane.x, isFocus: rawTop.isFocus }
    : rawTop;

  const offsetOptions = {
    width: contentWidth,
    lineNumberDigits: geometry.lineNumberDigits,
    showLineNumbers: true,
    showHunkHeaders: false,
    wrapLines: wrap,
    codeHorizontalOffset: 0,
    theme,
  };
  const offsetAt = (point: { at: { index: number; subRow: number }; x: number }) => {
    const planned = geometry.plannedRows[point.at.index];
    return planned
      ? rowCodeOffsetAt(planned, offsetOptions, point.at.subRow, point.x - pane.x)
      : null;
  };

  const firstText = rowCodeText(geometry, top.at.index, contentWidth, theme);
  if (firstText === null) {
    return null; // top point on a non-content row: fall back to painted
  }
  // A y-clamped focus that sorted to the TOP (upward auto-scroll) has no
  // meaningful column: its row starts from the line beginning. So does an
  // endpoint advanced off a card.
  const startOffset = advancedTop || (top.isFocus && focusOffContent) ? 0 : offsetAt(top);
  if (startOffset === null) {
    return null;
  }

  if (top.at.index === bottom.at.index) {
    // Same logical row: [press, release) — exclusive of the release cell,
    // exactly the columns the highlight painted (N dragged = N copied).
    const endOffset = offsetAt(bottom);
    if (endOffset === null) {
      return null;
    }
    return firstText.slice(startOffset, Math.max(startOffset, endOffset));
  }

  const lines: string[] = [firstText.slice(startOffset)];
  for (let index = top.at.index + 1; index < bottom.at.index; index += 1) {
    const text = rowCodeText(geometry, index, contentWidth, theme);
    if (text !== null) {
      lines.push(text);
    }
  }
  // The bottom row: start → release column (exclusive), like the paint;
  // whole when the release landed off the content or was y-clamped there
  // (no meaningful column exists). An ANCHOR at the bottom (upward drag)
  // always keeps its real column.
  const bottomText = rowCodeText(geometry, bottom.at.index, contentWidth, theme);
  if (bottomText !== null) {
    if (bottom.isFocus && focusOffContent) {
      lines.push(bottomText);
    } else {
      const bottomEnd = offsetAt(bottom);
      lines.push(bottomText.slice(0, Math.max(0, bottomEnd ?? bottomText.length)));
    }
  }
  return lines.join("\n");
}

/**
 * The yanked text for an inclusive planned-row range: the renderer-accurate
 * code text of every content row shown (no gutters/signs), one line per
 * logical row, trailing newline for line-wise paste (staging's convention).
 * Tabs arrive EXPANDED (stage's two-space policy is applied at span build,
 * before this reads them) — deliberate: select mode copies what the screen
 * shows. Staging's yank differs (raw patch text, real tabs) because its
 * model IS the patch. Returns "" when the range holds no content rows; a
 * blank line legitimately yields "\n". In split the range is column-scoped, so
 * this yields that ONE column's plain text (decision 4).
 */
export function selectRangeText(
  geometry: DiffSectionGeometry,
  start: number,
  end: number,
  contentWidth: number,
  theme: AppTheme,
  side: SelectSide = "new",
): string {
  const lines: string[] = [];
  const options = {
    width: contentWidth,
    lineNumberDigits: geometry.lineNumberDigits,
    showLineNumbers: true,
    showHunkHeaders: false,
    // Unwrapped: the clipboard wants the logical line once, not its visual
    // continuation rows.
    wrapLines: false,
    codeHorizontalOffset: 0,
    theme,
  };
  const first = Math.max(0, Math.min(start, end));
  const last = Math.min(geometry.plannedRows.length - 1, Math.max(start, end));
  for (let index = first; index <= last; index += 1) {
    const planned = geometry.plannedRows[index]!;
    const cell = sideCell(planned, side);
    if (!cell || !selectable(geometry, index, side)) {
      continue;
    }
    // renderCodeOnlyPlannedRowText filters empty strings (clipboard-noise
    // policy for multi-row extracts); a blank LINE here must stay a line.
    lines.push(renderCodeOnlyPlannedRowText(planned, { ...options, side: cell.textSide })[0] ?? "");
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/**
 * A review comment's anchor for an inclusive planned-row range: the line
 * numbers it addresses, plus up to `maxLines` captured code rows (captured
 * here, at comment time, so the handoff text survives the agent editing the
 * file underneath). NEW-side numbers win — a mixed +/- range is addressed by
 * its new lines, and only a pure-deletion selection falls back to the old side,
 * which is the sole case where no new-side number exists. Each anchor ROW still
 * prints its own side, so a deletion inside a mixed range reads correctly.
 * Returns null when the range holds no numbered content row (a collapsed gap,
 * a hunk header) — there is nothing to anchor to.
 */
/**
 * The new-side line nearest an all-deletion row range: scanning UP from its
 * top first (the line the deleted code used to follow — where a reader expects
 * to land), then DOWN from its bottom. -1 → null: the file has no new side.
 *
 * It deliberately does NOT take the cursor's side. Its whole job is finding a
 * new-side line for a range that has none, so scanning the cursor's column
 * would return undefined for every row while the cursor sits in the left
 * one — jumpLine would always be null, and every left-column split comment
 * would become un-openable (useReviewController refuses the jump and
 * suppresses the inline card without it).
 */
function nearestNewLine(geometry: DiffSectionGeometry, first: number, last: number): number | null {
  const newLineAt = (index: number) => {
    const planned = geometry.plannedRows[index];
    return planned ? sideCell(planned, "new")?.newLineNumber : undefined;
  };
  for (let index = first - 1; index >= 0; index -= 1) {
    const line = newLineAt(index);
    if (line !== undefined) {
      return line;
    }
  }
  for (let index = last + 1; index < geometry.plannedRows.length; index += 1) {
    const line = newLineAt(index);
    if (line !== undefined) {
      return line;
    }
  }
  return null;
}

export function selectRangeAnchor(
  geometry: DiffSectionGeometry,
  start: number,
  end: number,
  contentWidth: number,
  theme: AppTheme,
  maxLines: number,
  side: SelectSide = "new",
): {
  start: number;
  end: number;
  side: "new" | "old";
  anchor: AnchorLine[];
  hidden: number;
  jumpLine: number | null;
} | null {
  const options = {
    width: contentWidth,
    lineNumberDigits: geometry.lineNumberDigits,
    showLineNumbers: true,
    showHunkHeaders: false,
    // Unwrapped: the anchor wants the logical line once (and with wrapLines
    // false the renderer returns the code text verbatim).
    wrapLines: false,
    codeHorizontalOffset: 0,
    theme,
  };
  const anchor: AnchorLine[] = [];
  // Rows that could have been captured, so the dropped count is exact rather
  // than derived from the line-number span (see ReviewComment.hidden).
  let numbered = 0;
  let newLow = Number.MAX_SAFE_INTEGER;
  let newHigh = -1;
  let oldLow = Number.MAX_SAFE_INTEGER;
  let oldHigh = -1;
  const first = Math.max(0, Math.min(start, end));
  const last = Math.min(geometry.plannedRows.length - 1, Math.max(start, end));
  for (let index = first; index <= last; index += 1) {
    const planned = geometry.plannedRows[index]!;
    const cell = sideCell(planned, side);
    if (!cell || !selectable(geometry, index, side)) {
      continue;
    }
    if (cell.newLineNumber !== undefined) {
      newLow = Math.min(newLow, cell.newLineNumber);
      newHigh = Math.max(newHigh, cell.newLineNumber);
    }
    if (cell.oldLineNumber !== undefined) {
      oldLow = Math.min(oldLow, cell.oldLineNumber);
      oldHigh = Math.max(oldHigh, cell.oldLineNumber);
    }
    const line = cell.newLineNumber ?? cell.oldLineNumber;
    if (line !== undefined) {
      numbered += 1;
    }
    if (line !== undefined && anchor.length < maxLines) {
      anchor.push({
        line,
        side: cell.newLineNumber !== undefined ? "new" : "old",
        sign: cell.sign === "+" || cell.sign === "-" ? cell.sign : " ",
        code: renderCodeOnlyPlannedRowText(planned, { ...options, side: cell.textSide })[0] ?? "",
      });
    }
  }
  const hidden = numbered - anchor.length;
  if (newHigh >= 0) {
    return { start: newLow, end: newHigh, side: "new", anchor, hidden, jumpLine: newLow };
  }
  if (oldHigh >= 0) {
    // A pure-deletion selection: its numbers are OLD-side, so they name nothing
    // on disk. Walk OUT of the range for the nearest surviving new-side line —
    // backwards first, which puts the reader on the line the deleted code used
    // to follow. null when the file has no new side at all (wholly deleted).
    return {
      start: oldLow,
      end: oldHigh,
      side: "old",
      anchor,
      hidden,
      jumpLine: nearestNewLine(geometry, first, last),
    };
  }
  return null;
}

// ── diff-view mouse copies: the whole-content row map ───────────────────────
//
// File views resolve through selectTargetOf/paintedSelectionText above (one
// file, plain code). Every OTHER main content — files/status diffs, commit
// views, stash/branch diffs — resolves through this map: the same
// banner/note/label/meta/stream arithmetic MainPane renders with, re-derived
// here so a selection's screen rows locate (file, row) across sections.
//
// STACK copies PATCH-STYLE (Niko's call: signs stay, line numbers go): rows as
// `+code`/`-code`/` code`, hunk-header rows as their `@@ …` text, file headers
// crossed by the drag as the file's path. SPLIT copies ONE COLUMN as plain
// text (no signs, no `@@`) — a split row is two independent lines and there is
// no interleaved two-column clipboard format worth inventing.

/** The commit view's wrapped body lines — MainPane renders with THIS SAME
 *  function (imported there), so the meta-box height the map skips can
 *  never disagree with the rendered rows. */
export function commitBodyLines(body: string, wrap: boolean, contentWidth: number): string[] {
  return body
    .split("\n")
    .flatMap((line) =>
      wrap ? wrapText(line, Math.max(1, contentWidth - 2), { words: true }) : [line],
    );
}

/** Structural content shape for the mouse-copy map (MainContent satisfies). */
export interface CopyableMainContent extends SelectableContent {
  files?: HunkDiffFile[];
  details?: { body: string; signature?: SignatureStatus };
}

interface MappedChromeRow {
  row: number;
  text: string;
}

/** One rendered file within a stack-layout main content, absolutely placed. */
export interface StreamFile {
  file: HunkDiffFile;
  /** Repo-relative path (falls back to the id for pathless synthetic files). */
  path: string;
  /** HunkDiffFile.id — the stable identity across a rebuild, and the routing
   *  key for the per-body cursor/mark props. */
  fileId: string;
  geometry: DiffSectionGeometry;
  /** The layout THIS file renders under: the pane's, unless it is one-sided
   *  (created/deleted), which stacks inside a split pane — see
   *  hunkdiff resolveFileLayout. Every consumer doing column arithmetic (the
   *  cursor's side, a drag's column, click-to-place) must read it from here
   *  rather than assume the pane's, or it maps a split pane onto a body that
   *  renders full width. */
  layout: "split" | "stack";
  /** Which content section this file belongs to (commit content = section 0). */
  sectionIndex: number;
  /** Position WITHIN that section — the search match's own file coordinate
   *  (SearchMatch.fileIndex), so `v` can open on the match's file instead of
   *  the first file that happens to hold the same line number. */
  fileIndex: number;
  /** Absolute content row where this file's BODY starts. */
  bodyTop: number;
  bodyHeight: number;
}

interface ContentCopyMap {
  files: StreamFile[];
  /** Section labels + file headers, by absolute content row. */
  chrome: MappedChromeRow[];
  /** First/last absolute rows the map can interpret (headers included). */
  top: number;
  bottom: number;
}

/** One content section, absolutely placed within the scroll content. */
export interface SectionPlacement {
  /** The section's own label, when it renders one. */
  label: string | undefined;
  /** Absolute row of that label, or null when the section has none. */
  labelRow: number | null;
  /** Absolute row where the section's STREAM starts (label already counted). */
  top: number;
  /** The measured stream — bodyTop/bodyHeight are relative to `top`. */
  stream: StreamGeometry;
}

/**
 * Absolutely place every section of diff/commit content: the rows MainPane
 * renders above the first stream (truncation banner, inline note strip, the
 * commit meta box), then each section's label row and stream height in turn.
 *
 * THE single implementation of that walk. It had three — MainPane's windowing
 * offsets, the mouse-copy/select map, and mainSearch's scroll target — and
 * they agreed only by inspection; the moment inline review cards started
 * changing a section's height, every copy became a place to forget `notes`
 * and land the reader one card-height off. Callers get the offsets from here
 * or they do not get them.
 *
 * `options` must be the render's own (layout, chrome flags, fileViewStyle AND
 * notes): this measures what the pane actually mounts, not a plausible
 * neighbour of it.
 */
export function sectionPlacements(
  content: CopyableMainContent,
  options: StreamGeometryOptions,
): SectionPlacement[] {
  const sections =
    content.kind === "commit"
      ? [{ label: undefined as string | undefined, files: content.files ?? [] }]
      : (content.sections ?? []);
  let cursor = content.truncation !== undefined ? 1 : 0; // banner row
  if (content.note !== undefined) {
    cursor += 1;
  }
  if (content.kind === "commit") {
    // Meta box: header lines (the signature row is conditional) + 1 blank +
    // body lines + its bottom padding.
    cursor +=
      commitHeaderRowCount(content.details?.signature) +
      1 +
      commitBodyLines(content.details?.body ?? "", options.wrapLines === true, options.width)
        .length +
      1;
  }
  return sections.map((section) => {
    const labelRow = section.label ? cursor : null;
    if (section.label) {
      cursor += 1;
    }
    const top = cursor;
    const stream = measureReviewStreamGeometry(section.files, options);
    cursor += stream.totalHeight;
    return { label: section.label, labelRow, top, stream };
  });
}

/**
 * The absolute row map for stack-layout diff/commit content: every file's
 * placement plus the chrome rows between them, in the SAME coordinates
 * MainPane renders with. The option bag is parameterized by `fileViewStyle`
 * because a file view renders the opposite chrome from a compact diff
 * (headers hidden, hints transform applied) — measuring it with the compact
 * options would put every body one row low. Shared by the mouse-copy map
 * (compact only) and the select-mode cursor (both), so the two row models
 * cannot drift.
 */
function walkContentFiles(
  content: CopyableMainContent,
  contentWidth: number,
  wrap: boolean,
  theme: AppTheme,
  fileViewStyle: SelectFileViewStyle | undefined,
  notes: InlineNotesByFile | undefined,
  // The pane's RESOLVED layout. This is the walk select mode measures against
  // (streamFiles), so a hardcode here outranks anything selectGeometry is told
  // — every cursor row would be measured against a stack stream inside a split
  // render.
  layout: "split" | "stack",
): { files: StreamFile[]; chrome: MappedChromeRow[] } {
  const sections =
    content.kind === "commit"
      ? [{ label: undefined as string | undefined, files: content.files ?? [] }]
      : (content.sections ?? []);
  // File views hide diff chrome; MainPane's own showFileHeaders/showHunkHeaders.
  const showChrome = fileViewStyle === undefined;
  const showHeaders = showFileHeadersFor(showChrome, content);
  const options = {
    layout,
    width: contentWidth,
    theme,
    wrapLines: wrap,
    showFileHeaders: showHeaders,
    showFileSeparators: true,
    showLineNumbers: true,
    showHunkHeaders: showChrome,
    fileViewStyle,
    // Cards add rows, so every file AFTER a commented one starts lower.
    notes,
  };
  const files: StreamFile[] = [];
  const chrome: MappedChromeRow[] = [];
  sectionPlacements(content, options).forEach((placement, sectionIndex) => {
    if (placement.label !== undefined && placement.labelRow !== null) {
      chrome.push({ row: placement.labelRow, text: placement.label.toUpperCase() });
    }
    placement.stream.sections.forEach((placed, index) => {
      const file = sections[sectionIndex]?.files[index];
      if (!file) {
        return;
      }
      if (showHeaders) {
        // [separator?][header][body]: the header row is the body's neighbor.
        chrome.push({ row: placement.top + placed.bodyTop - 1, text: file.path ?? file.id });
      }
      files.push({
        file,
        path: file.path ?? file.id,
        fileId: file.id,
        geometry: selectGeometry(file, theme, contentWidth, wrap, fileViewStyle, notes, layout),
        layout: resolveFileLayout(file, layout),
        sectionIndex,
        fileIndex: index,
        bodyTop: placement.top + placed.bodyTop,
        bodyHeight: placed.bodyHeight,
      });
    });
  });
  return { files, chrome };
}

/**
 * Every file the given content renders, in reading order, absolutely placed —
 * the select-mode cursor's file axis. `fileViewStyle` must be the content's own
 * (`content.fileView`), or the geometry describes a render that never happens.
 */
export function streamFiles(
  content: CopyableMainContent,
  contentWidth: number,
  wrap: boolean,
  theme: AppTheme,
  fileViewStyle: SelectFileViewStyle | undefined,
  notes: InlineNotesByFile | undefined,
  layout: "split" | "stack" = "stack",
): StreamFile[] {
  return walkContentFiles(content, contentWidth, wrap, theme, fileViewStyle, notes, layout).files;
}

/** Build the absolute row map for compact diff/commit content. */
function contentCopyMap(
  content: CopyableMainContent,
  contentWidth: number,
  wrap: boolean,
  theme: AppTheme,
  notes: InlineNotesByFile | undefined,
  layout: "split" | "stack",
): ContentCopyMap | null {
  // Compact options ALWAYS: mainSelectionCopyText routes file views to
  // paintedSelectionText before this is ever reached. Cards still render on a
  // compact diff, so they participate in the row map.
  const { files, chrome } = walkContentFiles(
    content,
    contentWidth,
    wrap,
    theme,
    undefined,
    notes,
    layout,
  );
  const first = files[0];
  const last = files[files.length - 1];
  if (!first || !last) {
    return null;
  }
  return {
    files,
    chrome,
    // The first interpretable row: a leading section label when present, else
    // the first file's header (review-caught: a drag anchored on the first
    // label fell back to painted). Clamped at 0 — a pathTitled view with no
    // label has neither chrome row, and the body itself starts the content.
    top: Math.max(0, Math.min(first.bodyTop - 1, chrome[0]?.row ?? Number.MAX_SAFE_INTEGER)),
    bottom: last.bodyTop + last.bodyHeight - 1,
  };
}

/** One patch-style line for a planned row (sign + code, `@@ …`, collapsed). */
function patchStyleRowText(
  geometry: DiffSectionGeometry,
  index: number,
  contentWidth: number,
  theme: AppTheme,
): string | null {
  const planned = geometry.plannedRows[index];
  const bounds = geometry.rowBounds[index];
  if (!planned || !bounds || bounds.height <= 0) {
    return null;
  }
  const row = planned.row;
  if (row.type === "hunk-header") {
    return row.text.trimEnd(); // the parsed header keeps its newline
  }
  if (row.type === "collapsed") {
    return `··· ${row.text.trimEnd()} ···`;
  }
  if (row.type !== "stack-line") {
    return null;
  }
  const code =
    renderCodeOnlyPlannedRowText(planned, {
      width: contentWidth,
      lineNumberDigits: geometry.lineNumberDigits,
      showLineNumbers: true,
      showHunkHeaders: true,
      wrapLines: false,
      codeHorizontalOffset: 0,
      theme,
    })[0] ?? "";
  const sign = row.cell.sign === "+" || row.cell.sign === "-" ? row.cell.sign : " ";
  return `${sign}${code}`;
}

/**
 * The text for a finished selection over compact diff or commit content.
 * Endpoint semantics mirror paintedSelectionText (ownership is the caller's;
 * clamps, boundary-complete y-clamps, zero-width silence, content-tracked
 * anchors) generalized across the content map. An anchor ABOVE the first file
 * (commit meta text, banners) returns null — that text is gutter-free already,
 * so the painted fallback is exact there.
 *
 * `side` is the split COLUMN the drag copies, and undefined means stack: the
 * only two shapes this produces are stack's patch style and split's plain
 * column text (decision 4), and the flag that picks between them is the same
 * one that makes every offset pane-local.
 */
export function diffSelectionText(
  content: CopyableMainContent,
  pane: PaneSelectionViewport,
  anchor: SelectionEndpoint,
  focus: SelectionEndpoint,
  contentWidth: number,
  wrap: boolean,
  theme: AppTheme,
  notes: InlineNotesByFile | undefined,
  side?: SelectSide,
): string | null {
  if (anchor.x === focus.x && anchor.y === focus.y) {
    return "";
  }
  const map = contentCopyMap(
    content,
    contentWidth,
    wrap,
    theme,
    notes,
    side === undefined ? "stack" : "split",
  );
  if (!map) {
    return null;
  }
  const toContentRow = (point: SelectionEndpoint) => point.y - pane.y + pane.scrollTop;
  const clampX = (x: number) => Math.max(pane.x, Math.min(x, pane.x + pane.width));
  const yClamped = focus.y < pane.y || focus.y >= pane.y + pane.height;
  const clampedFocus = {
    x: clampX(focus.x),
    y: Math.max(pane.y, Math.min(focus.y, pane.y + pane.height - 1)),
  };
  const anchorRow = toContentRow(anchor);
  if (anchorRow < map.top) {
    return null; // meta/banner region: painted is already clean there
  }
  const focusRowRaw = toContentRow(clampedFocus);
  const focusBeyond = yClamped || focusRowRaw > map.bottom;
  const focusRow = Math.max(map.top, Math.min(focusRowRaw, map.bottom));
  const anchorClamped = Math.min(anchorRow, map.bottom);

  const points = [
    { row: anchorClamped, x: clampX(anchor.x), isFocus: false },
    { row: focusRow, x: clampedFocus.x, isFocus: true },
  ].sort((a, b) => a.row - b.row || a.x - b.x) as [
    { row: number; x: number; isFocus: boolean },
    { row: number; x: number; isFocus: boolean },
  ];
  const [top, bottom] = points;
  // Trims key on POSITION, not anchor/focus identity (review-caught: the
  // identity version copied whole endpoint rows on upward drags and never
  // trailing-trimmed same-row drags). isFocus only decides the
  // boundary-complete exceptions: a y-clamped focus carries no meaningful
  // column, so its row goes boundary-complete on whichever end it sorted to.
  const topComplete = top.isFocus && focusBeyond;
  const bottomComplete = bottom.isFocus && focusBeyond;

  const offsetOptionsFor = (geometry: DiffSectionGeometry) => ({
    width: contentWidth,
    lineNumberDigits: geometry.lineNumberDigits,
    showLineNumbers: true,
    showHunkHeaders: true,
    wrapLines: wrap,
    codeHorizontalOffset: 0,
    theme,
  });

  const lines: string[] = [];
  const emitChromeBetween = (fromRow: number, toRow: number) => {
    for (const item of map.chrome) {
      if (item.row >= fromRow && item.row <= toRow) {
        lines.push(item.text);
      }
    }
  };
  let emittedThrough = top.row - 1;
  for (const mapped of map.files) {
    const bodyEnd = mapped.bodyTop + mapped.bodyHeight - 1;
    if (bodyEnd < top.row || mapped.bodyTop > bottom.row) {
      continue;
    }
    // Chrome (labels/headers) between the last emitted row and this body.
    emitChromeBetween(
      Math.max(top.row, emittedThrough + 1),
      Math.min(bottom.row, mapped.bodyTop - 1),
    );
    // Advance even when this file contributes no rows (0-hunk files:
    // renames/binaries have an empty row plan) — a stale watermark
    // re-emitted their header before the NEXT file (review-caught).
    emittedThrough = Math.min(bottom.row, bodyEnd);

    const geometry = mapped.geometry;
    // Per FILE, not per pane: a one-sided file renders stacked inside a split
    // pane, so it has no columns to pick between and copies patch-style like
    // any stack row — with the sign cell back, and offsets measured from the
    // content's own left edge instead of a right pane that isn't there.
    const fileSide = mapped.layout === "split" ? side : undefined;
    const textSide = fileSide === undefined ? undefined : fileSide === "old" ? "left" : "right";
    // Patch style prefixes each row with a sign cell; a column copy does not, so
    // every code offset below is shifted by this and nothing else.
    const signWidth = fileSide === undefined ? 1 : 0;
    // The right column's code starts a whole pane in: an offset measured from
    // the CONTENT's left edge would land leftWidth characters past the token.
    const paneLeft = fileSide === "new" ? resolveSplitPaneWidths(contentWidth).leftWidth : 0;
    const localTop = Math.max(0, top.row - mapped.bodyTop);
    const localBottom = Math.min(mapped.bodyHeight - 1, bottom.row - mapped.bodyTop);
    const fromAt =
      rowAtBodyOffset(geometry, localTop) ??
      (() => {
        const snapped = selectableRowAtOffset(geometry, localTop);
        return snapped === -1 ? null : { index: snapped, subRow: 0 };
      })();
    const toResolved = rowAtBodyOffset(geometry, localBottom);
    const toAt = toResolved ?? { index: lastSelectableRow(geometry), subRow: 0 };
    if (!fromAt || toAt.index === -1) {
      continue;
    }
    const hasTopPoint = top.row >= mapped.bodyTop && top.row <= bodyEnd;
    const hasBottomPoint = bottom.row >= mapped.bodyTop && bottom.row <= bodyEnd;
    const codeOffsetAt = (index: number, subRow: number, x: number): number | null => {
      const planned = geometry.plannedRows[index];
      return planned
        ? rowCodeOffsetAt(
            planned,
            offsetOptionsFor(geometry),
            subRow,
            x - pane.x - paneLeft,
            textSide,
          )
        : null;
    };
    for (let index = fromAt.index; index <= toAt.index; index += 1) {
      const full =
        fileSide === undefined
          ? patchStyleRowText(geometry, index, contentWidth, theme)
          : rowCodeText(geometry, index, contentWidth, theme, fileSide);
      if (full === null) {
        continue;
      }
      const isTopRow = index === fromAt.index && hasTopPoint && !topComplete;
      const isBottomRow =
        index === toAt.index && hasBottomPoint && !bottomComplete && toResolved !== null;
      const startOffset = isTopRow ? codeOffsetAt(index, fromAt.subRow, top.x) : null;
      const endOffset = isBottomRow ? codeOffsetAt(index, toAt.subRow, bottom.x) : null;
      if (isTopRow && isBottomRow && startOffset !== null && endOffset !== null) {
        // Same row: [press, release) — mid-code starts drop the sign cell.
        const text =
          startOffset > 0
            ? full.slice(
                signWidth + startOffset,
                Math.max(signWidth + startOffset, signWidth + endOffset),
              )
            : full.slice(0, Math.max(0, signWidth + endOffset));
        lines.push(text);
        continue;
      }
      if (isTopRow && startOffset !== null && startOffset > 0) {
        // Top row: mid-code presses slice the code (no sign — the sign cell
        // was not part of the painted selection); gutter presses keep the
        // full row.
        lines.push(full.slice(signWidth + startOffset));
        continue;
      }
      if (isBottomRow && !isTopRow && endOffset !== null) {
        // Bottom row: start → release column (exclusive), sign included
        // (the row is selected from its start).
        lines.push(full.slice(0, Math.max(0, signWidth + endOffset)));
        continue;
      }
      lines.push(full);
    }
  }
  // Trailing chrome (a drag ending on a header/label row).
  emitChromeBetween(Math.max(top.row, emittedThrough + 1), bottom.row);
  return lines.join("\n");
}

/**
 * The single mouse-copy entry point: file views resolve plain-code through
 * paintedSelectionText (they are stack-rendered under any setting); other diff
 * and commit content resolves through the content map — patch-style in stack,
 * one column's plain text in split.
 */
export function mainSelectionCopyText(
  content: CopyableMainContent,
  diffLayout: "split" | "stack",
  pane: PaneSelectionViewport,
  anchor: SelectionEndpoint,
  focus: SelectionEndpoint,
  contentWidth: number,
  wrap: boolean,
  theme: AppTheme,
  notes: InlineNotesByFile | undefined,
): string | null {
  const target = selectTargetOf(content);
  if (target) {
    return paintedSelectionText(
      selectGeometry(target.file, theme, contentWidth, wrap, target.fileViewStyle, notes),
      target,
      pane,
      anchor,
      focus,
      contentWidth,
      wrap,
      theme,
    );
  }
  if (content.kind !== "diff" && content.kind !== "commit") {
    return null;
  }
  return diffSelectionText(
    content,
    pane,
    anchor,
    focus,
    contentWidth,
    wrap,
    theme,
    notes,
    diffLayout === "split" ? dragColumn(pane, anchor, focus, contentWidth) : undefined,
  );
}

/**
 * Which split column a finished drag copies (decision 3): the OLD side only
 * when BOTH endpoints stayed inside the left pane; anything that crosses the
 * gutter copies the new side. There is no interleaved two-column clipboard
 * format worth inventing, and the new side is what a reviewer means by "this
 * code" — the old one is what used to be there.
 */
function dragColumn(
  pane: PaneSelectionViewport,
  anchor: SelectionEndpoint,
  focus: SelectionEndpoint,
  contentWidth: number,
): SelectSide {
  const { leftWidth } = resolveSplitPaneWidths(contentWidth);
  const inLeftPane = (point: SelectionEndpoint) => point.x - pane.x < leftWidth;
  return inLeftPane(anchor) && inLeftPane(focus) ? "old" : "new";
}
