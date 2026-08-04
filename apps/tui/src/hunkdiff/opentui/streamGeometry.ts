// STAGE: stage-authored companion to HunkReviewStream — the row-windowed
// stream and its callers must agree on every section's position, so the
// arithmetic lives in exactly one place. Geometry calls hit the shared
// measure cache, making repeated calls per render cheap.
import { measureDiffSectionGeometry } from "../ui/diff/diffSectionGeometry";
import { resolveFileLayout } from "../ui/diff/fileLayout";
import type { FileViewStyle, InlineNotesByFile } from "../ui/diff/pierre";
import { resolveTheme } from "../ui/themes";
import { toInternalDiffFile } from "./model";
import type { AppTheme } from "../ui/themes";
import type { HunkDiffThemeName } from "./themes";
import type { HunkDiffFileInput, HunkDiffLayout } from "./types";

export interface StreamSectionGeometry {
  /** Stream-local row of the section's first row (separator or header). */
  top: number;
  /** Stream-local row where the file BODY starts. */
  bodyTop: number;
  bodyHeight: number;
}

export interface StreamGeometry {
  sections: StreamSectionGeometry[];
  totalHeight: number;
}

export interface StreamGeometryOptions {
  layout?: HunkDiffLayout;
  /** STAGE: stage's file-view presentation (changes row heights). */
  fileViewStyle?: FileViewStyle;
  /** STAGE: inline review cards, keyed by HunkDiffFile.id — they add rows, so
   *  every section AFTER a commented one shifts down by their height. */
  notes?: InlineNotesByFile;
  width: number;
  theme?: HunkDiffThemeName | AppTheme;
  showFileHeaders?: boolean;
  showFileSeparators?: boolean;
  showLineNumbers?: boolean;
  showHunkHeaders?: boolean;
  wrapLines?: boolean;
}

/**
 * Measure every section of a review stream exactly as HunkReviewStream
 * renders it: [separator?][header?][body] per file. The body height for a
 * hunk-less file mirrors HunkDiffBody's message box (one text row plus its
 * bottom padding).
 */
export function measureReviewStreamGeometry(
  files: HunkDiffFileInput[],
  {
    layout = "split",
    width,
    theme = "github-dark-default",
    showFileHeaders = true,
    showFileSeparators = true,
    showLineNumbers = true,
    showHunkHeaders = true,
    wrapLines = false,
    fileViewStyle,
    notes,
  }: StreamGeometryOptions,
): StreamGeometry {
  const resolvedTheme = resolveTheme(theme, null);
  const sections: StreamSectionGeometry[] = [];
  // An empty stream renders the one-row "No files to render." box — model
  // it, or every element after an empty stream drifts by a row.
  if (files.length === 0) {
    return { sections, totalHeight: 1 };
  }
  let cursor = 0;
  files.forEach((file, index) => {
    const top = cursor;
    if (showFileSeparators && index > 0) {
      cursor += 1;
    }
    if (showFileHeaders) {
      cursor += 1;
    }
    const bodyTop = cursor;
    const internalFile = toInternalDiffFile(file);
    const bodyHeight =
      internalFile.metadata.hunks.length === 0
        ? 2 // HunkDiffBody's message box: one row + paddingBottom
        : measureDiffSectionGeometry(
            internalFile,
            // STAGE: per FILE — a created or deleted file stacks inside a
            // split stream, and this measure must describe the body the
            // stream actually mounts (fileLayout.ts).
            resolveFileLayout(internalFile, layout === "split" ? "split" : "stack"),
            showHunkHeaders,
            resolvedTheme,
            width,
            showLineNumbers,
            wrapLines,
            undefined,
            undefined,
            fileViewStyle,
            notes?.get(file.id),
          ).bodyHeight;
    cursor += bodyHeight;
    sections.push({ top, bodyTop, bodyHeight });
  });
  return { sections, totalHeight: cursor };
}

// STAGE: wrap-aware scroll target for the read view's FOCUS LINE (the search
// panel's preview-at-line). Row index ≈ line number breaks the moment lines
// wrap — every wrapped line above the target adds a row, and a heavily
// wrapped file drifts the naive guess by dozens of rows (user-caught). The
// measured geometry already knows each row's top; the stable line anchors
// (`line:<hunk>:new:<n>`) address the row for a NEW-side line exactly.
export function measureFocusLineTop(
  files: HunkDiffFileInput[],
  options: StreamGeometryOptions,
  focusLine: number,
): number | null {
  const file = files[0];
  if (file === undefined || files.length !== 1) {
    return null; // file views are single-file; anything else keeps scroll-to-0
  }
  const internalFile = toInternalDiffFile(file);
  if (internalFile.metadata.hunks.length === 0) {
    return null;
  }
  const geometry = measureDiffSectionGeometry(
    internalFile,
    resolveFileLayout(internalFile, (options.layout ?? "split") === "split" ? "split" : "stack"),
    options.showHunkHeaders ?? true,
    resolveTheme(options.theme ?? "github-dark-default", null),
    options.width,
    options.showLineNumbers ?? true,
    options.wrapLines ?? false,
    undefined,
    undefined,
    options.fileViewStyle,
    options.notes?.get(file.id),
  );
  const suffix = `:new:${focusLine}`;
  for (const [key, bounds] of geometry.rowBoundsByStableKey) {
    if (key.startsWith("line:") && key.endsWith(suffix)) {
      // Stream-local: the body sits after the optional file header (file
      // views hide it; separators only precede files past the first).
      return ((options.showFileHeaders ?? true) ? 1 : 0) + bounds.top;
    }
  }
  return null;
}
