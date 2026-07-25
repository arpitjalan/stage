// In-view content search over the main pane's diff/commit/file-view content
// (the `/` search, n/N navigation). ONE module consumed by both useMainSearch
// (match list, current index, initial jump) and MainPane (scroll-to-current),
// so the two ends of the match↔row mapping cannot drift — the mainSelectView
// idiom. Layout/style-independent: matches live in the raw HunkDiffFile line
// text; the paint re-finds occurrences in each rendered row (overlayMatchSpans),
// which stays exact because both use the SAME smart-case literal rule.

import {
  measureDiffSectionGeometry,
  measureReviewStreamGeometry,
  toInternalDiffFile,
  type AppTheme,
  type HunkDiffFile,
} from "../../hunkdiff/opentui";
import { commitBodyLines } from "./mainSelectView";

/** The MainContent fields search reads (structural: ui/lib must not import
 *  controller types; MainContent satisfies this shape — the SelectableContent
 *  precedent). Commit views carry `files` + `details`; diff views `sections`. */
export interface SearchableContent {
  kind: string;
  fileView?: "hints" | "inplace";
  sections?: Array<{ label?: string; files: HunkDiffFile[] }>;
  files?: HunkDiffFile[];
  details?: { body: string };
  truncation?: unknown;
  note?: string;
}

/**
 * One matching LINE, in document order. A match record IS a line (multiple
 * occurrences on one line are paint, not extra records). `side` distinguishes
 * deletions (old) from additions/context (new) so the current-match paint and
 * the scroll anchor address the right rendered row. `newAnchor` is the new-side
 * line the scroll falls back to when the primary row is not rendered (a
 * deletion under the hints style, whose row the gutter replaces).
 */
export interface SearchMatch {
  sectionIndex: number;
  fileIndex: number;
  hunkIndex: number;
  side: "old" | "new";
  line: number;
  newAnchor: number;
}

/** Geometry inputs shared with MainPane's render path (its own formulas). */
export interface SearchGeometryParams {
  contentWidth: number;
  theme: AppTheme;
  wrap: boolean;
  /** The resolved diff layout; search is refused unless stack (see eligible). */
  diffLayout: "split" | "stack";
}

/** Smart-case literal, mirroring overlayMatchSpans exactly: an all-lowercase
 *  query matches case-insensitively, any uppercase makes it exact. The match
 *  list and the paint cannot disagree because this is the one rule both use. */
export function lineMatchesQuery(text: string, query: string): boolean {
  if (query === "") {
    return false;
  }
  const caseSensitive = query !== query.toLowerCase();
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  return haystack.includes(needle);
}

/**
 * True when `/` can search this content: file views (always stack) and
 * multi-file diff/commit views rendered in STACK layout. Split layout is
 * refused — per-side anchors are their own design question (the split-copy
 * precedent). Log/empty content is ineligible.
 */
export function searchEligible(content: SearchableContent, diffLayout: "split" | "stack"): boolean {
  if (content.kind === "diff") {
    return content.fileView !== undefined || diffLayout === "stack";
  }
  if (content.kind === "commit") {
    return diffLayout === "stack";
  }
  return false;
}

/** The diff sections search walks (commit views collapse to one pseudo-section). */
function searchSections(content: SearchableContent): Array<{ files: HunkDiffFile[] }> {
  if (content.kind === "commit") {
    return [{ files: content.files ?? [] }];
  }
  return content.sections ?? [];
}

/**
 * Every matching line across all sections/files/sides, in document order —
 * the SAME order buildStackRows emits (per hunkContent segment: context, then
 * deletions, then additions). Only hunk line text is searched; the commit
 * message meta box is not content (see the design's scope). A full sweep is
 * plain substring scanning — cheap per keystroke.
 */
export function buildMatches(content: SearchableContent, query: string): SearchMatch[] {
  if (query === "") {
    return [];
  }
  const matches: SearchMatch[] = [];
  searchSections(content).forEach((section, sectionIndex) => {
    section.files.forEach((file, fileIndex) => {
      file.metadata.hunks.forEach((hunk, hunkIndex) => {
        let deletionIndex = hunk.deletionLineIndex;
        let additionIndex = hunk.additionLineIndex;
        let deletionLine = hunk.deletionStart;
        let additionLine = hunk.additionStart;
        for (const segment of hunk.hunkContent) {
          if (segment.type === "context") {
            for (let offset = 0; offset < segment.lines; offset += 1) {
              const text = file.metadata.additionLines[additionIndex + offset] ?? "";
              if (lineMatchesQuery(text, query)) {
                const line = additionLine + offset;
                matches.push({
                  sectionIndex,
                  fileIndex,
                  hunkIndex,
                  side: "new",
                  line,
                  newAnchor: line,
                });
              }
            }
            deletionIndex += segment.lines;
            additionIndex += segment.lines;
            deletionLine += segment.lines;
            additionLine += segment.lines;
            continue;
          }
          // Deletions render before additions (buildStackRows order); the
          // new-side line they sit before is the hints-view fallback anchor.
          for (let offset = 0; offset < segment.deletions; offset += 1) {
            const text = file.metadata.deletionLines[deletionIndex + offset] ?? "";
            if (lineMatchesQuery(text, query)) {
              matches.push({
                sectionIndex,
                fileIndex,
                hunkIndex,
                side: "old",
                line: deletionLine + offset,
                newAnchor: additionLine,
              });
            }
          }
          for (let offset = 0; offset < segment.additions; offset += 1) {
            const text = file.metadata.additionLines[additionIndex + offset] ?? "";
            if (lineMatchesQuery(text, query)) {
              const line = additionLine + offset;
              matches.push({
                sectionIndex,
                fileIndex,
                hunkIndex,
                side: "new",
                line,
                newAnchor: line,
              });
            }
          }
          deletionIndex += segment.deletions;
          additionIndex += segment.additions;
          deletionLine += segment.deletions;
          additionLine += segment.additions;
        }
      });
    });
  });
  return matches;
}

/** The next/previous match index, wrapping. */
export function stepMatchIndex(length: number, index: number, direction: 1 | -1): number {
  if (length === 0) {
    return -1;
  }
  return (((index + direction) % length) + length) % length;
}

/**
 * The absolute scroll-content row of one match — the SAME coordinate space
 * MainPane scrolls, re-derived from its streamOffsets/streamGeometry formulas
 * (banner/note/label offsets, the commit meta box via commitBodyLines). A
 * match whose primary row is not rendered (a deletion under the hints style)
 * falls back to its new-side neighbor's row, then to the file body top.
 * Returns null when the match cannot be placed (stale geometry).
 */
export function matchScrollRow(
  content: SearchableContent,
  match: SearchMatch,
  params: SearchGeometryParams,
): number | null {
  const fileView = content.kind === "diff" ? content.fileView : undefined;
  const effectiveLayout = fileView ? "stack" : params.diffLayout;
  const isCommit = content.kind === "commit";
  const showChrome = !fileView; // file views hide file + hunk headers
  const streamOptions = {
    layout: effectiveLayout,
    width: params.contentWidth,
    theme: params.theme,
    wrapLines: params.wrap,
    showFileHeaders: showChrome,
    showFileSeparators: true,
    showLineNumbers: true,
    showHunkHeaders: showChrome,
  };
  const sections =
    content.kind === "commit"
      ? [{ label: undefined as string | undefined, files: content.files ?? [] }]
      : (content.sections ?? []);

  let cursor = content.truncation !== undefined ? 1 : 0;
  if (content.note !== undefined) {
    cursor += 1;
  }
  if (isCommit) {
    // Meta box: 3 header lines + 1 blank + body lines + bottom padding —
    // MainPane's streamOffsets formula, sharing commitBodyLines.
    cursor +=
      4 + commitBodyLines(content.details?.body ?? "", params.wrap, params.contentWidth).length + 1;
  }
  for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex += 1) {
    const section = sections[sectionIndex]!;
    if (section.label) {
      cursor += 1;
    }
    if (sectionIndex !== match.sectionIndex) {
      cursor += measureReviewStreamGeometry(section.files, streamOptions).totalHeight;
      continue;
    }
    const file = section.files[match.fileIndex];
    if (!file) {
      return null;
    }
    const placed = measureReviewStreamGeometry(section.files, streamOptions).sections[
      match.fileIndex
    ];
    if (!placed) {
      return null;
    }
    const bodyTop = cursor + placed.bodyTop;
    const geometry = measureDiffSectionGeometry(
      toInternalDiffFile(file),
      effectiveLayout === "split" ? "split" : "stack",
      showChrome,
      params.theme,
      params.contentWidth,
      true,
      params.wrap,
      undefined,
      undefined,
      fileView,
    );
    const rowTop = rowTopForMatch(geometry, match);
    return rowTop === null ? bodyTop : bodyTop + rowTop;
  }
  return null;
}

/** The body-local top of a match's row, or null when even the fallback anchor
 *  is not rendered. Exact key first; the new-side neighbor (hints drops the
 *  deletion row) second. */
function rowTopForMatch(
  geometry: ReturnType<typeof measureDiffSectionGeometry>,
  match: SearchMatch,
): number | null {
  const exact = geometry.rowBoundsByStableKey.get(
    `line:${match.hunkIndex}:${match.side}:${match.line}`,
  );
  if (exact && exact.height > 0) {
    return exact.top;
  }
  // Suffix scan across hunks: line numbers are file-unique, so the anchor is
  // unambiguous even without the hunk index (the selectableRowForLine idiom).
  const primary = suffixRowTop(geometry, `:${match.side}:${match.line}`);
  if (primary !== null) {
    return primary;
  }
  return suffixRowTop(geometry, `:new:${match.newAnchor}`);
}

function suffixRowTop(
  geometry: ReturnType<typeof measureDiffSectionGeometry>,
  suffix: string,
): number | null {
  for (const [key, bounds] of geometry.rowBoundsByStableKey) {
    if (bounds.height > 0 && key.startsWith("line:") && key.endsWith(suffix)) {
      return bounds.top;
    }
  }
  return null;
}

/**
 * The index of the first match at or after a viewport-top content row,
 * wrapping to the first match when none sits below (the search-panel preview's
 * jump-to-first-below semantics). Falls back to 0 when no row resolves.
 */
export function firstMatchAtOrAfter(
  content: SearchableContent,
  matches: SearchMatch[],
  params: SearchGeometryParams,
  viewportTop: number,
): number {
  if (matches.length === 0) {
    return -1;
  }
  for (let index = 0; index < matches.length; index += 1) {
    const row = matchScrollRow(content, matches[index]!, params);
    if (row !== null && row >= viewportTop) {
      return index;
    }
  }
  return 0; // all matches above the viewport top: wrap to the first
}
