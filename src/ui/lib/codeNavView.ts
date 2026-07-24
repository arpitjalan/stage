// Geometry glue for the main-pane CODE-NAV cursor (w/W/g over a file view):
// the new-side LINE SPACE the identifier cursor walks, and the raw→rendered
// offset mapping MainPane needs to paint the cursor token. Consumed by BOTH
// useCodeNav (movement, activation) and MainPane (highlight, scroll-follow),
// so the two ends can never derive a different line map from the same file —
// the mainSelectView idiom.
//
// The cursor addresses the NEW-SIDE line space, not the row stream: context
// and addition rows both live in metadata.additionLines (deletion rows have no
// new line number), so this walks the hunks exactly like buildStackRows and
// keeps the (fileLine ↔ raw text) pairs that have a new-side number.

import type { DiffSectionGeometry, HunkDiffFile } from "../../hunkdiff/opentui";
import { rawOffsetToRendered, tokenizeIdentifiers, type Identifier } from "./identifiers";

/** One new-side line the cursor can rest on: its 1-based file line and raw text. */
export interface NewSideLine {
  line: number;
  text: string;
}

/** One identifier occurrence flattened across a file's new-side lines. */
export interface FlatToken {
  line: number;
  start: number;
  end: number;
  text: string;
}

// Per-file caches: w/W and the symbol FROM computation both retokenize the
// whole file on every keypress otherwise (Review F11). A content rebuild
// allocates a fresh HunkDiffFile object, so a WeakMap keyed by the file makes
// invalidation automatic — stale entries are collected with their file.
const newSideLineCache = new WeakMap<HunkDiffFile, NewSideLine[]>();
const tokenCache = new WeakMap<HunkDiffFile, FlatToken[]>();

/**
 * Every new-side (context + addition) line of a file view, ascending by file
 * line. Mirrors buildStackRows' index/number advancement (pierre.ts): within a
 * hunk, additionLineIndex and additionLineNumber advance together across
 * context and addition segments; deletions advance neither. Cached per file.
 */
export function newSideLines(file: HunkDiffFile): NewSideLine[] {
  const cached = newSideLineCache.get(file);
  if (cached) {
    return cached;
  }
  const lines = computeNewSideLines(file);
  newSideLineCache.set(file, lines);
  return lines;
}

/** Every identifier of a file view in reading order (line, then column),
 *  cached per file — the shared source for w/W movement and the symbol FROM. */
export function fileTokens(file: HunkDiffFile): FlatToken[] {
  const cached = tokenCache.get(file);
  if (cached) {
    return cached;
  }
  const tokens: FlatToken[] = [];
  for (const entry of newSideLines(file)) {
    for (const ident of tokenizeIdentifiers(entry.text)) {
      tokens.push({ line: entry.line, start: ident.start, end: ident.end, text: ident.text });
    }
  }
  tokenCache.set(file, tokens);
  return tokens;
}

function computeNewSideLines(file: HunkDiffFile): NewSideLine[] {
  const lines: NewSideLine[] = [];
  const additionLines = file.metadata.additionLines;
  for (const hunk of file.metadata.hunks) {
    let additionLineIndex = hunk.additionLineIndex;
    let additionLineNumber = hunk.additionStart;
    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        for (let offset = 0; offset < content.lines; offset += 1) {
          lines.push({
            line: additionLineNumber + offset,
            text: additionLines[additionLineIndex + offset] ?? "",
          });
        }
        additionLineIndex += content.lines;
        additionLineNumber += content.lines;
        continue;
      }
      // Deletions carry no new-side line; only the additions advance here.
      for (let offset = 0; offset < content.additions; offset += 1) {
        lines.push({
          line: additionLineNumber + offset,
          text: additionLines[additionLineIndex + offset] ?? "",
        });
      }
      additionLineIndex += content.additions;
      additionLineNumber += content.additions;
    }
  }
  return lines;
}

/** The identifiers on one new-side line, or [] when the line isn't present. */
export function identifiersOnLine(lines: NewSideLine[], line: number): Identifier[] {
  const found = lines.find((entry) => entry.line === line);
  return found ? tokenizeIdentifiers(found.text) : [];
}

/** The cursor state carried by useCodeNav: a new-side file line + RAW offsets. */
export interface CodeNavCursor {
  line: number;
  start: number;
  end: number;
}

/**
 * The cursor's rendered span for MainPane's identCursor prop: the raw offsets
 * mapped through the tab/control transform onto the rendered row text. Returns
 * null when the cursor line is no longer in the file (dismiss silently).
 */
export function renderedIdentSpan(
  file: HunkDiffFile,
  cursor: CodeNavCursor,
): { line: number; start: number; end: number } | null {
  const entry = newSideLines(file).find((line) => line.line === cursor.line);
  if (!entry) {
    return null;
  }
  return {
    line: cursor.line,
    start: rawOffsetToRendered(entry.text, cursor.start),
    end: rawOffsetToRendered(entry.text, cursor.end),
  };
}

/**
 * The diagnostics for one file mapped into the RENDERED-text offsets the rows
 * paint: raw LSP characters go through the same tab/control transform the
 * identifier cursor uses (raw offsets must never reach the renderer). Lines
 * absent from the view are dropped; a diagnostic clamped to end-of-line
 * (DIAGNOSTIC_END_OF_LINE) takes the whole rendered line. `fgFor` supplies the
 * severity color, and the result is ordered ERROR FIRST — the overlay resolves
 * overlapping marks by taking the first covering one.
 */
export function renderedDiagnosticSpans(
  file: HunkDiffFile,
  diagnostics: readonly { line: number; startChar: number; endChar: number; severity: number }[],
  fgFor: (severity: number) => string,
): Array<{ line: number; start: number; end: number; fg: string }> {
  if (diagnostics.length === 0) {
    return [];
  }
  // Index the new-side lines once (O(lines)); a linear find per diagnostic
  // would be O(diagnostics × lines) on a heavily-flagged file.
  const textByLine = new Map<number, string>();
  for (const entry of newSideLines(file)) {
    textByLine.set(entry.line, entry.text);
  }
  const spans: Array<{ line: number; start: number; end: number; fg: string; severity: number }> =
    [];
  for (const diagnostic of diagnostics) {
    // LSP lines are 0-based; the new-side line space is 1-based.
    const fileLine = diagnostic.line + 1;
    const text = textByLine.get(fileLine);
    if (text === undefined) {
      continue;
    }
    const start = rawOffsetToRendered(text, diagnostic.startChar);
    const end = rawOffsetToRendered(text, diagnostic.endChar);
    if (end <= start) {
      continue;
    }
    spans.push({
      line: fileLine,
      start,
      end,
      fg: fgFor(diagnostic.severity),
      severity: diagnostic.severity,
    });
  }
  spans.sort((a, b) => a.severity - b.severity);
  return spans.map(({ line, start, end, fg }) => ({ line, start, end, fg }));
}

/**
 * The topmost visible new-side line number at a body-local visual offset —
 * where the cursor materializes on activation (the top VISIBLE line, not line
 * 1). Scans planned rows forward from the first row at/after `bodyRow` for one
 * carrying a new-side line number; null when none follows.
 */
export function topVisibleNewLine(geometry: DiffSectionGeometry, bodyRow: number): number | null {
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
  for (let index = Math.max(0, candidate); index < geometry.plannedRows.length; index += 1) {
    const planned = geometry.plannedRows[index];
    const rowBounds = bounds[index];
    if (!planned || !rowBounds || rowBounds.height <= 0 || planned.row.type !== "stack-line") {
      continue;
    }
    const newLineNumber = planned.row.cell.newLineNumber;
    if (newLineNumber !== undefined) {
      return newLineNumber;
    }
  }
  return null;
}
