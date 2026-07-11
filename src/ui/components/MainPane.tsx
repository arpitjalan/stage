import type { ScrollBoxRenderable } from "@opentui/core";
import { HunkReviewStream, type HunkDiffFile } from "hunkdiff/opentui";
import { memo, useEffect, useMemo, type RefObject } from "react";
import { scrollRowIntoView } from "../lib/scroll";
import { fitText, padText } from "../../lib/text";
import type { Commit, CommitDetails } from "../../core/types";
import type { StageTheme } from "../theme";

/** One labeled group of diff files (e.g. "Unstaged changes" vs "Staged changes"). */
export interface DiffSection {
  label?: string;
  files: HunkDiffFile[];
}

/** Everything the main pane can display, driven by the focused side panel. */
export type MainContent =
  | { kind: "empty"; title: string; message: string }
  | { kind: "diff"; title: string; sections: DiffSection[] }
  | { kind: "commit"; title: string; details: CommitDetails; files: HunkDiffFile[] }
  | { kind: "log"; title: string; commits: Commit[] };

function contentStats(content: MainContent) {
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
  theme: StageTheme;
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
 * hunkdiff's review stream (or commit/log text views). Scrolling is imperative via
 * scrollRef so the App's keymap can drive it, exactly like hunk's DiffPane.
 */
function MainPaneComponent({
  content,
  diffLayout,
  focused,
  logCursor = 0,
  scrollRef,
  theme,
  width,
  onFocus,
}: {
  content: MainContent;
  diffLayout: "split" | "stack";
  focused: boolean;
  /** Cursor row in the log view; drives the cherry-pick selection highlight. */
  logCursor?: number;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: StageTheme;
  width: number;
  onFocus: () => void;
}) {
  const contentWidth = Math.max(20, width - 2);
  const stats = useMemo(() => contentStats(content), [content]);
  const statsText =
    stats.additions > 0 || stats.deletions > 0 ? `+${stats.additions}  -${stats.deletions}` : "";
  const titleWidth = Math.max(1, width - 2 - (statsText ? statsText.length + 2 : 0));

  // Every context switch starts reading from the top, like opening a fresh review.
  useEffect(() => {
    scrollRef.current?.scrollTo(0);
  }, [content.title, scrollRef]);

  // In the log view, keep the cherry-pick cursor row visible (rows are 1 cell high
  // starting at the top of the scroll content).
  useEffect(() => {
    if (content.kind !== "log") {
      return;
    }
    const scrollBox = scrollRef.current;
    if (!scrollBox) {
      return;
    }
    scrollRowIntoView(scrollBox, logCursor);
  }, [logCursor, content.kind, scrollRef]);

  return (
    <box
      style={{
        flexGrow: 1,
        flexBasis: 0,
        height: "100%",
        flexDirection: "column",
        backgroundColor: theme.panel,
        border: ["top"],
        borderColor: focused ? theme.accent : theme.border,
      }}
      onMouseDown={onFocus}
    >
      <box style={{ width: "100%", height: 1, paddingLeft: 1, flexDirection: "row" }}>
        <text fg={focused ? theme.text : theme.muted}>{padText(content.title, titleWidth)}</text>
        {statsText ? (
          <text>
            <span fg={theme.added}>{` +${stats.additions}`}</span>
            <span fg={theme.removed}>{`  -${stats.deletions}`}</span>
          </text>
        ) : null}
      </box>

      <scrollbox
        ref={scrollRef}
        width="100%"
        style={{ flexGrow: 1, flexBasis: 0 }}
        focused={false}
        scrollY={true}
        viewportCulling={true}
        rootOptions={{ backgroundColor: theme.panel }}
        wrapperOptions={{ backgroundColor: theme.panel }}
        viewportOptions={{ backgroundColor: theme.panel }}
        contentOptions={{ backgroundColor: theme.panel }}
        verticalScrollbarOptions={{ visible: false }}
        horizontalScrollbarOptions={{ visible: false }}
      >
        <box style={{ width: "100%", flexDirection: "column" }}>
          {content.kind === "empty" ? (
            <box style={{ width: "100%", paddingLeft: 1, paddingTop: 1 }}>
              <text fg={theme.muted}>{fitText(content.message, contentWidth)}</text>
            </box>
          ) : null}

          {content.kind === "diff"
            ? content.sections.map((section, index) => (
                <box
                  key={section.label ?? index}
                  style={{ width: "100%", flexDirection: "column" }}
                >
                  {section.label ? (
                    <SectionLabel label={section.label} theme={theme} width={width} />
                  ) : null}
                  <HunkReviewStream
                    files={section.files}
                    layout={diffLayout}
                    width={contentWidth}
                    theme={theme.diffTheme}
                    showFileHeaders={true}
                    showFileSeparators={true}
                    showLineNumbers={true}
                    showHunkHeaders={true}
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
                {content.details.body.split("\n").map((line, index) => (
                  <text key={index} fg={theme.text}>
                    {`  ${fitText(line, Math.max(1, contentWidth - 2))}`}
                  </text>
                ))}
              </box>
              <HunkReviewStream
                files={content.files}
                layout={diffLayout}
                width={contentWidth}
                theme={theme.diffTheme}
                showFileHeaders={true}
                showFileSeparators={true}
                showLineNumbers={true}
                showHunkHeaders={true}
              />
            </>
          ) : null}

          {content.kind === "log" ? (
            <box style={{ width: "100%", flexDirection: "column" }}>
              {content.commits.map((commit, index) => {
                const selected = focused && index === logCursor;
                const dateWidth = Math.min(16, commit.date.length);
                const subjectWidth = Math.max(
                  1,
                  contentWidth - commit.shortHash.length - dateWidth - 4,
                );
                return (
                  <box
                    key={commit.hash}
                    style={{
                      width: "100%",
                      height: 1,
                      flexDirection: "row",
                      backgroundColor: selected ? theme.panelAlt : theme.panel,
                    }}
                  >
                    <box
                      style={{
                        width: 1,
                        height: 1,
                        backgroundColor: selected ? theme.accent : theme.panel,
                      }}
                    />
                    <text>
                      <span fg={theme.modified}>{commit.shortHash}</span>
                      <span
                        fg={theme.text}
                      >{` ${padText(fitText(commit.subject, subjectWidth), subjectWidth)}`}</span>
                      <span fg={theme.muted}>{` ${fitText(commit.date, dateWidth)}`}</span>
                    </text>
                  </box>
                );
              })}
            </box>
          ) : null}
        </box>
      </scrollbox>
    </box>
  );
}

/** Memoized: the review stream is the most expensive subtree in the app. */
export const MainPane = memo(MainPaneComponent);
