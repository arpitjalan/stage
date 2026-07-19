// Geometry/mapping for the main pane's SELECT MODE (v in a file view): a line
// cursor over the read view's own planned rows. One module consumed by BOTH
// useMainSelect (strides, yank text, cursor placement) and MainPane (cursor
// render + scroll-follow) so the two sides can never derive different row
// bounds from the same inputs — the stagingView idiom, minus the alignment
// guards: the cursor addresses measureDiffSectionGeometry's OWN plannedRows,
// so a second row model (and its misalignment class) never exists.

import {
  measureDiffSectionGeometry,
  renderCodeOnlyPlannedRowText,
  stackRowCodeOffsetAt,
  toInternalDiffFile,
  type AppTheme,
  type DiffSectionGeometry,
  type HunkDiffFile,
} from "../../hunkdiff/opentui";

/** The file-view presentation select mode operates over (mainContent.fileView). */
export type SelectFileViewStyle = "hints" | "inplace";

/** The MainContent fields eligibility reads (structural: ui/lib must not
 *  import controller types; MainContent satisfies this shape). */
export interface SelectableContent {
  kind: string;
  fileView?: SelectFileViewStyle;
  sections?: Array<{ label?: string; files: HunkDiffFile[] }>;
  truncation?: unknown;
  note?: string;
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
  fileViewStyle: SelectFileViewStyle,
): DiffSectionGeometry {
  return measureDiffSectionGeometry(
    toInternalDiffFile(file),
    "stack",
    false, // file views hide hunk headers (MainPane: showHunkHeaders={!fileView})
    theme,
    contentWidth,
    true,
    wrap,
    undefined,
    undefined,
    fileViewStyle,
  );
}

/** True for rows the cursor may rest on (visible rows; hidden headers are 0-high). */
function selectable(geometry: DiffSectionGeometry, index: number) {
  const bounds = geometry.rowBounds[index];
  return bounds !== undefined && bounds.height > 0;
}

/** First selectable row index, or -1 when the view has none. */
export function firstSelectableRow(geometry: DiffSectionGeometry) {
  for (let index = 0; index < geometry.rowBounds.length; index += 1) {
    if (selectable(geometry, index)) {
      return index;
    }
  }
  return -1;
}

/** Last selectable row index, or -1 when the view has none. */
export function lastSelectableRow(geometry: DiffSectionGeometry) {
  for (let index = geometry.rowBounds.length - 1; index >= 0; index -= 1) {
    if (selectable(geometry, index)) {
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
export function selectableRowAtOffset(geometry: DiffSectionGeometry, bodyRow: number) {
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
    if (selectable(geometry, index)) {
      return index;
    }
  }
  return lastSelectableRow(geometry);
}

/**
 * A stored cursor re-validated against CURRENT geometry: an in-range
 * selectable index passes through; anything else (content shrank under an
 * open mode — the same-title refresh keeps the cursor) snaps to the nearest
 * selectable row. -1 only when the view has no selectable rows at all.
 */
export function clampSelectableRow(geometry: DiffSectionGeometry, index: number) {
  if (index >= 0 && index < geometry.rowBounds.length && selectable(geometry, index)) {
    return index;
  }
  if (index >= geometry.rowBounds.length) {
    return lastSelectableRow(geometry);
  }
  for (let candidate = Math.max(0, index); candidate < geometry.rowBounds.length; candidate += 1) {
    if (selectable(geometry, candidate)) {
      return candidate;
    }
  }
  return lastSelectableRow(geometry);
}

/**
 * The planned-row index of a NEW-side line number, or -1 — the search
 * preview's focus line, so select mode can open ON the match instead of the
 * viewport top (the stable `line:<hunk>:new:<n>` anchors, as
 * measureFocusLineTop reads them).
 */
export function selectableRowForLine(geometry: DiffSectionGeometry, line: number) {
  const suffix = `:new:${line}`;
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

/** One selectable step from `from`, skipping hidden structural rows; clamps. */
export function stepSelectableRow(geometry: DiffSectionGeometry, from: number, direction: 1 | -1) {
  for (
    let index = from + direction;
    index >= 0 && index < geometry.rowBounds.length;
    index += direction
  ) {
    if (selectable(geometry, index)) {
      return index;
    }
  }
  return from;
}

/**
 * The selectable row ~`cells` of VISUAL height away — page strides stay one
 * screenful when wrapped rows are taller than one cell (staging's stride
 * semantics). Hidden rows contribute no height and are skipped at the end.
 */
export function strideSelectableRow(
  geometry: DiffSectionGeometry,
  from: number,
  direction: 1 | -1,
  cells: number,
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
    if (bounds.height > 0) {
      landed = index;
    }
  }
  return landed === from ? stepSelectableRow(geometry, from, direction) : landed;
}

/** One code-only logical line as rendered, or null for non-content rows.
 *  Blank lines are "" (a real line), hence the null/"" distinction. */
function rowCodeText(
  geometry: DiffSectionGeometry,
  index: number,
  contentWidth: number,
  theme: AppTheme,
): string | null {
  const planned = geometry.plannedRows[index];
  const bounds = geometry.rowBounds[index];
  if (!planned || planned.row.type !== "stack-line" || !bounds || bounds.height <= 0) {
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
    })[0] ?? ""
  );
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
function rowAtBodyOffset(geometry: DiffSectionGeometry, bodyRow: number) {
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
  const inPane = (point: SelectionEndpoint) =>
    point.x >= pane.x &&
    point.x < pane.x + pane.width &&
    point.y >= pane.y &&
    point.y < pane.y + pane.height;
  if (!inPane(anchor) || !inPane(focus)) {
    return null;
  }
  // A plain click: the native zero-width selection copies nothing, and the
  // inclusive-release-cell rule below must not turn it into one character
  // (test-caught: the click-silence guard noticed "copied 1 line").
  if (anchor.x === focus.x && anchor.y === focus.y) {
    return "";
  }
  const toBodyRow = (point: SelectionEndpoint) =>
    point.y - pane.y + pane.scrollTop - target.offsetRows;
  const anchorAt = rowAtBodyOffset(geometry, toBodyRow(anchor));
  if (anchorAt === null) {
    return null; // pressed on chrome (banner/label) or off the content
  }
  // The release may land past the content's bottom edge — the highlight
  // clamps to the last painted row (whole: no release column exists on it).
  const focusBody = Math.max(0, toBodyRow(focus));
  const resolvedFocus = rowAtBodyOffset(geometry, focusBody);
  const focusOffContent = resolvedFocus === null;
  const focusAt = resolvedFocus ?? { index: lastSelectableRow(geometry), subRow: 0 };
  if (focusAt.index === -1) {
    return null;
  }

  const points = [
    { at: anchorAt, x: anchor.x },
    { at: focusAt, x: focus.x },
  ].sort((a, b) => a.at.index - b.at.index || a.at.subRow - b.at.subRow || a.x - b.x) as [
    { at: { index: number; subRow: number }; x: number },
    { at: { index: number; subRow: number }; x: number },
  ];
  const [top, bottom] = points;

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
      ? stackRowCodeOffsetAt(planned, offsetOptions, point.at.subRow, point.x - pane.x)
      : null;
  };

  const firstText = rowCodeText(geometry, top.at.index, contentWidth, theme);
  if (firstText === null) {
    return null; // anchor on a non-content row: not ours to interpret
  }
  const startOffset = offsetAt(top);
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
  // whole when the release landed off the content (no column exists).
  const bottomText = rowCodeText(geometry, bottom.at.index, contentWidth, theme);
  if (bottomText !== null) {
    if (focusOffContent) {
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
 * blank line legitimately yields "\n".
 */
export function selectRangeText(
  geometry: DiffSectionGeometry,
  start: number,
  end: number,
  contentWidth: number,
  theme: AppTheme,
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
    if (planned.row.type !== "stack-line" || !selectable(geometry, index)) {
      continue;
    }
    // renderCodeOnlyPlannedRowText filters empty strings (clipboard-noise
    // policy for multi-row extracts); a blank LINE here must stay a line.
    lines.push(renderCodeOnlyPlannedRowText(planned, options)[0] ?? "");
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}
