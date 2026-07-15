// STAGE: stage-authored companion to HunkReviewStream — the row-windowed
// stream and its callers must agree on every section's position, so the
// arithmetic lives in exactly one place. Geometry calls hit the shared
// measure cache, making repeated calls per render cheap.
import { measureDiffSectionGeometry } from "../ui/diff/diffSectionGeometry";
import type { FileViewStyle } from "../ui/diff/pierre";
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
            layout === "split" ? "split" : "stack",
            showHunkHeaders,
            resolvedTheme,
            width,
            showLineNumbers,
            wrapLines,
            undefined,
            undefined,
            fileViewStyle,
          ).bodyHeight;
    cursor += bodyHeight;
    sections.push({ top, bodyTop, bodyHeight });
  });
  return { sections, totalHeight: cursor };
}
