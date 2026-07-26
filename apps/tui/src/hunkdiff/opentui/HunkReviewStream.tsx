// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import { useMemo } from "react";
import { resolveTheme } from "../ui/themes";
import { HunkDiffBody } from "./HunkDiffBody";
import { HunkDiffFileHeader } from "./HunkDiffFileHeader";
import { measureReviewStreamGeometry } from "./streamGeometry";
import type { HunkDiffFileInput, HunkDiffSelection, HunkReviewStreamProps } from "./types";

// STAGE: row-windowing tuning. Overscan keeps a margin of mounted rows so
// key-repeat scrolling hits ready rows; the highlight prefetch is wider so
// syntax colors are usually loaded by the time a file scrolls into view.
const WINDOW_OVERSCAN_ROWS = 30;
const HIGHLIGHT_PREFETCH_ROWS = 300;

/** Resolve the active selection, defaulting to the first file and first hunk. */
function resolveSelection(files: HunkDiffFileInput[], selection: HunkDiffSelection | undefined) {
  if (selection && files.some((file) => file.id === selection.fileId)) {
    return selection;
  }

  const first = files[0];
  return first ? { fileId: first.id, hunkIndex: 0 } : undefined;
}

/** Render a top-to-bottom multi-file review stream without Hunk's app shell, keybindings, or scrolling. */
export function HunkReviewStream({
  files,
  layout = "split",
  width,
  theme = "github-dark-default",
  selection,
  showFileHeaders = true,
  showFileSeparators = true,
  showLineNumbers = true,
  showHunkHeaders = true,
  wrapLines = false,
  horizontalOffset = 0,
  highlight = true,
  onSelectionChange,
  onCodeClick,
  viewport,
  contentOffset = 0,
  fileViewStyle,
  focusLine,
  lineCursor,
  noteDraft,
  notes,
  searchOverlay,
  identCursor,
  diagnostics,
}: HunkReviewStreamProps) {
  const resolvedTheme = resolveTheme(theme, null);
  const activeSelection = resolveSelection(files, selection);

  // STAGE: row windowing — where each section sits within this stream, in
  // the same units the scrollbox scrolls. Skipped when no viewport is given
  // (small views render whole, exactly the old behavior).
  const streamGeometry = useMemo(
    () =>
      viewport
        ? measureReviewStreamGeometry(files, {
            layout,
            width,
            theme,
            showFileHeaders,
            showFileSeparators,
            showLineNumbers,
            showHunkHeaders,
            wrapLines,
            fileViewStyle,
            notes,
          })
        : null,
    [
      viewport ? 1 : 0,
      files,
      layout,
      width,
      theme,
      showFileHeaders,
      showFileSeparators,
      showLineNumbers,
      showHunkHeaders,
      wrapLines,
      fileViewStyle,
      notes,
    ],
  );

  // STAGE: one bounds object per section, memoized so its identity stays
  // stable when the scroll viewport and geometry are unchanged. A fresh
  // literal per file per render made every HunkDiffBody window useMemo
  // recompute (binary searches + spacer math) on every frame, even for
  // files mounted as pure spacers. Values are byte-identical to the old
  // inline literal; only reference identity is preserved.
  const visibleBodyBoundsBySection = useMemo(
    () =>
      viewport && streamGeometry
        ? streamGeometry.sections.map((section) => ({
            top: viewport.top - contentOffset - section.bodyTop - WINDOW_OVERSCAN_ROWS,
            height: viewport.height + 2 * WINDOW_OVERSCAN_ROWS,
          }))
        : null,
    [viewport?.top, viewport?.height, contentOffset, streamGeometry],
  );

  if (files.length === 0) {
    return (
      <box style={{ width: "100%", paddingLeft: 1, paddingRight: 1 }}>
        <text fg={resolvedTheme.muted}>No files to render.</text>
      </box>
    );
  }

  return (
    <box style={{ width: "100%", flexDirection: "column", backgroundColor: resolvedTheme.panel }}>
      {files.map((file, index) => {
        const selectedHunkIndex =
          activeSelection?.fileId === file.id ? activeSelection.hunkIndex : -1;

        // STAGE: translate the scrollbox viewport into this file's
        // body-local interval; a file entirely outside it mounts as pure
        // spacer (the windower returns an empty slice with full spacers).
        const section = streamGeometry?.sections[index];
        const visibleBodyBounds =
          viewport && section ? visibleBodyBoundsBySection?.[index] : undefined;
        const nearViewport =
          !viewport ||
          !section ||
          (section.bodyTop + section.bodyHeight >
            viewport.top - contentOffset - HIGHLIGHT_PREFETCH_ROWS &&
            section.bodyTop <
              viewport.top - contentOffset + viewport.height + HIGHLIGHT_PREFETCH_ROWS);

        return (
          <box
            key={file.id}
            style={{
              width: "100%",
              flexDirection: "column",
              backgroundColor: resolvedTheme.panel,
            }}
          >
            {showFileSeparators && index > 0 ? (
              <box style={{ width: "100%", height: 1, paddingLeft: 1, paddingRight: 1 }}>
                <text fg={resolvedTheme.border}>{"─".repeat(Math.max(1, width - 2))}</text>
              </box>
            ) : null}
            {showFileHeaders ? (
              <HunkDiffFileHeader
                file={file}
                width={width}
                theme={theme}
                onSelect={() => onSelectionChange?.({ fileId: file.id, hunkIndex: 0 })}
              />
            ) : null}
            <HunkDiffBody
              file={file}
              layout={layout}
              width={width}
              theme={theme}
              showLineNumbers={showLineNumbers}
              showHunkHeaders={showHunkHeaders}
              wrapLines={wrapLines}
              horizontalOffset={horizontalOffset}
              highlight={highlight && nearViewport}
              selectedHunkIndex={selectedHunkIndex}
              visibleBodyBounds={visibleBodyBounds}
              fileViewStyle={fileViewStyle}
              focusLine={focusLine}
              // STAGE: select-mode cursor — addressed by file.id in a
              // multi-file stream (the cursor's row indexes are file-local, so
              // exactly one body may receive them). A descriptor without an id
              // keeps the original single-file rule.
              lineCursor={
                lineCursor === undefined
                  ? undefined
                  : lineCursor.fileId === undefined
                    ? files.length === 1
                      ? lineCursor
                      : undefined
                    : lineCursor.fileId === file.id
                      ? lineCursor
                      : undefined
              }
              // STAGE: cards are routed by file.id, NOT broadcast like
              // focusLine — one stream can render the same path twice (the
              // working tree's unstaged and staged sections), and the two
              // address different new-side line spaces. The array is forwarded
              // BY REFERENCE (no wrapper object): DiffRowView compares `row` by
              // reference, so a fresh object per render would re-render every
              // mounted row on every coalesced scroll frame.
              notes={notes?.get(file.id)}
              // STAGE: code-nav cursor — single-file streams only (file views
              // guarantee exactly one file).
              noteDraft={noteDraft}
              identCursor={files.length === 1 ? identCursor : undefined}
              // STAGE: diagnostic underlines — single-file streams only (the
              // marks address one file's new-side lines).
              diagnostics={files.length === 1 ? diagnostics : undefined}
              // STAGE: click-to-place — single-file streams only (the resolver
              // needs one navTarget).
              onCodeClick={files.length === 1 ? onCodeClick : undefined}
              // STAGE: the highlight query paints on every file; the current
              // match's band is scoped to the file it sits in (index).
              searchOverlay={
                searchOverlay
                  ? {
                      query: searchOverlay.query,
                      matchBg: searchOverlay.matchBg,
                      current:
                        searchOverlay.current && searchOverlay.current.fileIndex === index
                          ? {
                              line: searchOverlay.current.line,
                              side: searchOverlay.current.side,
                              bg: searchOverlay.current.bg,
                            }
                          : undefined,
                    }
                  : undefined
              }
            />
          </box>
        );
      })}
    </box>
  );
}
