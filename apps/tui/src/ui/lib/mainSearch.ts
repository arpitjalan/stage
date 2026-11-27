// In-view content search over the main pane's diff/commit/file-view content
// (the `/` search, n/N navigation). ONE module consumed by both useMainSearch
// (match list, current index, initial jump) and MainPane (scroll-to-current),
// so the two ends of the match↔row mapping cannot drift — the mainSelectView
// idiom. Layout/style-independent: matches live in the raw HunkDiffFile line
// text; the paint re-finds occurrences in each rendered row (overlayMatchSpans),
// which stays exact because both use the SAME smart-case literal rule.

import {
  measureDiffSectionGeometry,
  stackHunkContent,
  toInternalDiffFile,
  type AppTheme,
  type HunkDiffFile,
  type InlineNotesByFile,
} from "../../hunkdiff/opentui";
import type { SignatureStatus } from "../../core/types";
import { sectionPlacements, showFileHeadersFor } from "./mainSelectView";

/** The MainContent fields search reads (structural: ui/lib must not import
 *  controller types; MainContent satisfies this shape — the SelectableContent
 *  precedent). Commit views carry `files` + `details`; diff views `sections`. */
export interface SearchableContent {
  kind: string;
  fileView?: "hints" | "inplace";
  /** No in-stream file headers — a row per file this scroll math must skip
   *  too. See MainContent's own doc for the rule. */
  pathTitled?: true;
  sections?: Array<{ label?: string; files: HunkDiffFile[] }>;
  files?: HunkDiffFile[];
  /** `signature` is here because the sectionPlacements walk reads it for the
   *  meta box's height — omitting it silently measures an unsigned header. */
  details?: { body: string; signature?: SignatureStatus };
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
  /** The resolved diff layout. It decides the measured row tops AND the order
   *  n/N walks (orderMatchesForLayout) — split pairs a deletion with an
   *  addition on one row, so the build order stops being the paint order. */
  diffLayout: "split" | "stack";
  /** Inline review cards, by HunkDiffFile.id. Cards are ROWS: every match
   *  below one sits that much lower. Placement itself is not re-derived here —
   *  it goes through the shared sectionPlacements walk — but these options
   *  must still describe the render, cards included. */
  notes: InlineNotesByFile | undefined;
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
 * True when `/` can search this content: any diff or commit view, in EITHER
 * layout. The layout used to be part of this question — split painted no
 * overlay, so a surviving search would have lied — and is not any more: the
 * renderer paints per side and orderMatchesForLayout walks the matches in the
 * order split actually renders them. Log/empty content is ineligible.
 */
export function searchEligible(content: SearchableContent): boolean {
  return content.kind === "diff" || content.kind === "commit";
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
        for (const segment of stackHunkContent(hunk)) {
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

/** One file's measured geometry in exactly the terms the pane renders it —
 *  the shared measurement behind both the scroll target and the visual order,
 *  so those two can never disagree about where a match sits. */
function matchFileGeometry(
  file: HunkDiffFile,
  params: SearchGeometryParams,
  layout: "split" | "stack",
  fileView: "hints" | "inplace" | undefined,
) {
  return measureDiffSectionGeometry(
    toInternalDiffFile(file),
    layout,
    !fileView, // file views hide file + hunk headers
    params.theme,
    params.contentWidth,
    true,
    params.wrap,
    undefined,
    undefined,
    fileView,
    params.notes?.get(file.id),
  );
}

/** The file a match was found in, or undefined when the content changed under
 *  a stale match. Exported because the layout a match's file RENDERS under is
 *  a per-file fact now (a one-sided file stacks inside a split pane), and the
 *  controller deciding which column to open select mode in needs the file to
 *  ask. */
export function searchMatchFile(
  content: SearchableContent,
  match: Pick<SearchMatch, "sectionIndex" | "fileIndex">,
): HunkDiffFile | undefined {
  return searchSections(content)[match.sectionIndex]?.files[match.fileIndex];
}

/**
 * The matches in the order the CURRENT layout PAINTS them. buildMatches emits
 * buildStackRows order — per hunk segment, every deletion then every addition —
 * which IS the visual order under stack. Split pairs deletion *i* with addition
 * *i* onto ONE row, so that same list makes n step down through the deletions
 * and then jump back UP for the additions, sometimes twice onto the same row.
 * Re-sorted within each file by rendered row top, left column before right when
 * they share a row.
 *
 * A no-op under stack and in file views (stack-rendered whatever the setting
 * says), so the stack walk is byte-for-byte the list buildMatches produced.
 */
export function orderMatchesForLayout(
  matches: SearchMatch[],
  content: SearchableContent,
  params: SearchGeometryParams,
): SearchMatch[] {
  const fileView = content.kind === "diff" ? content.fileView : undefined;
  if (params.diffLayout !== "split" || fileView !== undefined || matches.length < 2) {
    return matches;
  }
  const sections = searchSections(content);
  // Per (section, file), because measureDiffSectionGeometry is cached on the
  // normalized file and the lookup below is a full row scan.
  const measured = new Map<string, ReturnType<typeof measureDiffSectionGeometry> | null>();
  const geometryFor = (match: SearchMatch) => {
    const key = `${match.sectionIndex}:${match.fileIndex}`;
    const cached = measured.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const file = sections[match.sectionIndex]?.files[match.fileIndex];
    const geometry = file ? matchFileGeometry(file, params, "split", undefined) : null;
    measured.set(key, geometry);
    return geometry;
  };
  return matches
    .map((match, index) => {
      const geometry = geometryFor(match);
      const top = geometry ? rowTopForMatch(geometry, match) : null;
      // An unplaceable match keeps its build-order position at the file's tail
      // rather than reordering the ones that DID resolve.
      return { match, index, top: top ?? Number.MAX_SAFE_INTEGER };
    })
    .sort(
      (a, b) =>
        a.match.sectionIndex - b.match.sectionIndex ||
        a.match.fileIndex - b.match.fileIndex ||
        a.top - b.top ||
        // A shared row is one deletion beside one addition: reading order is
        // left column first.
        sideOrder(a.match.side) - sideOrder(b.match.side) ||
        a.index - b.index,
    )
    .map((entry) => entry.match);
}

function sideOrder(side: "old" | "new") {
  return side === "old" ? 0 : 1;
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
  const showChrome = !fileView; // file views hide file + hunk headers
  const streamOptions = {
    layout: effectiveLayout,
    width: params.contentWidth,
    theme: params.theme,
    wrapLines: params.wrap,
    showFileHeaders: showFileHeadersFor(showChrome, content),
    showFileSeparators: true,
    showLineNumbers: true,
    showHunkHeaders: showChrome,
    fileViewStyle: fileView,
    notes: params.notes,
  };
  const sections =
    content.kind === "commit"
      ? [{ label: undefined as string | undefined, files: content.files ?? [] }]
      : (content.sections ?? []);

  // Placement comes from the shared walk, NOT a local copy of the arithmetic:
  // banner, note strip, commit meta box, section labels and card heights are
  // counted once, in mainSelectView, for every consumer of these coordinates.
  const placement = sectionPlacements(content, streamOptions)[match.sectionIndex];
  const file = sections[match.sectionIndex]?.files[match.fileIndex];
  if (placement && file) {
    const placed = placement.stream.sections[match.fileIndex];
    if (!placed) {
      return null;
    }
    const bodyTop = placement.top + placed.bodyTop;
    const geometry = matchFileGeometry(file, params, effectiveLayout, fileView);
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
