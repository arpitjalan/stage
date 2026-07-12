import type { ScrollBoxRenderable } from "@opentui/core";
import { HunkReviewStream, type AppTheme } from "../../hunkdiff/opentui";
import { memo, useEffect, useMemo, type RefObject } from "react";
import type { DiffViewTruncation } from "../../core/diffs";
import { fitText, padText, wrapText } from "../../lib/text";
import type { MainContent } from "../controllers/mainContent";
import { PaneShell } from "./PaneShell";
import type { ChunkTheme } from "../theme";

/** One warning row above a view whose patch was cut at the display budget. */
function TruncationBanner({
  truncation,
  theme,
  width,
}: {
  truncation: DiffViewTruncation | undefined;
  theme: ChunkTheme;
  width: number;
}) {
  if (!truncation) {
    return null;
  }
  const hidden =
    truncation.hiddenFiles > 0
      ? `, ${truncation.hiddenFiles} file${truncation.hiddenFiles === 1 ? "" : "s"} hidden`
      : "";
  return (
    <box style={{ width: "100%", height: 1, paddingLeft: 1 }}>
      <text fg={theme.modified}>
        {fitText(
          `⚠ diff truncated — showing ~${truncation.shown} of ~${truncation.total} rows${hidden}`,
          Math.max(1, width - 2),
        )}
      </text>
    </box>
  );
}

/**
 * The content variants MainPane itself renders. The log variant is excluded at
 * the type level: it carries an interactive cursor and renders in LogPane.
 */
type BrowseContent = Exclude<MainContent, { kind: "log" }>;

function contentStats(content: BrowseContent) {
  const files =
    content.kind === "diff"
      ? content.sections.flatMap((section) => section.files)
      : content.kind === "commit"
        ? content.files
        : [];
  return files.reduce(
    (totals, file) => ({
      additions: totals.additions + file.stats.additions,
      deletions: totals.deletions + file.stats.deletions,
    }),
    { additions: 0, deletions: 0 },
  );
}

/** Section label row rendered above each diff group, hunk-file-header adjacent. */
function SectionLabel({
  label,
  theme,
  width,
}: {
  label: string;
  theme: ChunkTheme;
  width: number;
}) {
  return (
    <box style={{ width: "100%", height: 1, paddingLeft: 1, backgroundColor: theme.panelAlt }}>
      <text fg={theme.muted}>{fitText(label.toUpperCase(), Math.max(1, width - 2))}</text>
    </box>
  );
}

/**
 * The right-hand review pane: a hunk-style header line plus a scrollbox that hosts
 * hunkdiff's review stream (or commit text views). Scrolling is imperative via
 * scrollRef so the App's keymap can drive it, exactly like hunk's DiffPane.
 */
function MainPaneComponent({
  content,
  diffLayout,
  diffTheme,
  focused,
  scrollRef,
  theme,
  width,
  wrap = false,
  onFocus,
}: {
  content: BrowseContent;
  diffLayout: "split" | "stack";
  /** Resolved hunkdiff theme object (transparency already applied). */
  diffTheme: AppTheme;
  focused: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: ChunkTheme;
  width: number;
  /** Wrap long lines (diff rows via the renderer, commit bodies here). */
  wrap?: boolean;
  onFocus: () => void;
}) {
  const contentWidth = Math.max(20, width - 2);
  const stats = useMemo(() => contentStats(content), [content]);
  // Truncated views sum stats over the TRUNCATED file model — mark them as
  // lower bounds so the header can't silently disagree with the sidebar's
  // full numstat counts.
  const partial =
    (content.kind === "diff" || content.kind === "commit") && content.truncation !== undefined;
  const bound = partial ? "≥" : "";
  const statsText =
    stats.additions > 0 || stats.deletions > 0
      ? `+${bound}${stats.additions}  -${bound}${stats.deletions}`
      : "";
  const titleWidth = Math.max(1, width - 2 - (statsText ? statsText.length + 2 : 0));

  // Every context switch starts reading from the top, like opening a fresh review.
  useEffect(() => {
    scrollRef.current?.scrollTo(0);
  }, [content.title, scrollRef]);

  return (
    <PaneShell
      borderColor={focused ? theme.accent : theme.border}
      theme={theme}
      scrollRef={scrollRef}
      onMouseDown={onFocus}
      header={
        <>
          <text fg={focused ? theme.text : theme.muted}>{padText(content.title, titleWidth)}</text>
          {statsText ? (
            <text>
              <span fg={theme.added}>{` +${bound}${stats.additions}`}</span>
              <span fg={theme.removed}>{`  -${bound}${stats.deletions}`}</span>
            </text>
          ) : null}
        </>
      }
    >
      <box style={{ width: "100%", flexDirection: "column" }}>
        {content.kind === "empty" ? (
          <box style={{ width: "100%", paddingLeft: 1, paddingTop: 1 }}>
            <text fg={theme.muted}>{fitText(content.message, contentWidth)}</text>
          </box>
        ) : null}

        {content.kind === "diff" || content.kind === "commit" ? (
          <TruncationBanner truncation={content.truncation} theme={theme} width={width} />
        ) : null}

        {content.kind === "diff"
          ? content.sections.map((section, index) => (
              <box key={section.label ?? index} style={{ width: "100%", flexDirection: "column" }}>
                {section.label ? (
                  <SectionLabel label={section.label} theme={theme} width={width} />
                ) : null}
                <HunkReviewStream
                  files={section.files}
                  layout={diffLayout}
                  width={contentWidth}
                  theme={diffTheme}
                  showFileHeaders={true}
                  showFileSeparators={true}
                  showLineNumbers={true}
                  showHunkHeaders={true}
                  wrapLines={wrap}
                />
              </box>
            ))
          : null}

        {content.kind === "commit" ? (
          <>
            <box
              style={{ width: "100%", flexDirection: "column", paddingLeft: 1, paddingBottom: 1 }}
            >
              <text fg={theme.modified}>
                {fitText(`commit ${content.details.hash}`, contentWidth)}
              </text>
              <text fg={theme.text}>
                {fitText(
                  `Author: ${content.details.author} <${content.details.email}>`,
                  contentWidth,
                )}
              </text>
              <text fg={theme.text}>
                {fitText(`Date:   ${content.details.date}`, contentWidth)}
              </text>
              <text> </text>
              {content.details.body
                .split("\n")
                .flatMap((line) =>
                  wrap ? wrapText(line, Math.max(1, contentWidth - 2), { words: true }) : [line],
                )
                .map((line, index) => (
                  <text key={index} fg={theme.text}>
                    {`  ${fitText(line, Math.max(1, contentWidth - 2))}`}
                  </text>
                ))}
            </box>
            <HunkReviewStream
              files={content.files}
              layout={diffLayout}
              width={contentWidth}
              theme={diffTheme}
              showFileHeaders={true}
              showFileSeparators={true}
              showLineNumbers={true}
              showHunkHeaders={true}
              wrapLines={wrap}
            />
          </>
        ) : null}
      </box>
    </PaneShell>
  );
}

/** Memoized: the review stream is the most expensive subtree in the app. */
export const MainPane = memo(MainPaneComponent);
