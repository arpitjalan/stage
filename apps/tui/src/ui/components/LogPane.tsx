import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, type RefObject } from "react";
import type { Commit } from "../../core/types";
import { fitText, measureTextWidth, padText } from "../../lib/text";
import { useScrollRowIntoView } from "../lib/scroll";
import { PaneShell } from "./PaneShell";
import type { StageTheme } from "../theme";

/** Log-row cells outside the subject: selection marker + hash gap + date gap + margin. */
const LOG_ROW_CHROME_W = 4;

/** One commit row, memoized like ListRow: a cursor move repaints only the two
 *  rows whose `selected` flag flipped, not the whole log. */
const LogRow = memo(function LogRow({
  commit,
  contentWidth,
  selected,
  copied,
  theme,
}: {
  commit: Commit;
  contentWidth: number;
  selected: boolean;
  /** In the cherry-pick copy buffer — the short hash renders tinted. */
  copied: boolean;
  theme: StageTheme;
}) {
  // Cell measurement, not .length — width math must not assume ASCII (the
  // rest of the codebase measures via measureTextWidth for the same reason).
  const hashWidth = measureTextWidth(commit.shortHash);
  const dateWidth = Math.min(16, measureTextWidth(commit.date));
  const subjectWidth = Math.max(1, contentWidth - hashWidth - dateWidth - LOG_ROW_CHROME_W);
  return (
    <box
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
        <span fg={copied ? theme.prMerged : theme.modified}>{commit.shortHash}</span>
        <span
          fg={theme.text}
        >{` ${padText(fitText(commit.subject, subjectWidth), subjectWidth)}`}</span>
        <span fg={theme.muted}>{` ${fitText(commit.date, dateWidth)}`}</span>
      </text>
    </box>
  );
});

/**
 * The branch-log view in the main-pane slot: a navigable commit list where
 * each row is a cherry-pick target. Split from MainPane so the browse pane
 * stays a passive renderer — the cursor highlight and its scrolling live here.
 */
function LogPaneComponent({
  commits,
  cursor,
  focused,
  scrollRef,
  theme,
  title,
  width,
  copiedHashes,
  onFocus,
}: {
  commits: Commit[];
  /** Cherry-pick cursor row; the shell resolves it against this exact list. */
  cursor: number;
  focused: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: StageTheme;
  title: string;
  width: number;
  /** Shas in the cherry-pick copy buffer — tinted in the log rows. */
  copiedHashes?: ReadonlySet<string>;
  onFocus: () => void;
}) {
  const contentWidth = Math.max(20, width - 2);
  // `title` as contentVersion mirrors MainPane's scroll-to-top-on-title
  // effect: a NEW log re-asserts cursor visibility even when the row index
  // didn't change (wheel-scrolled preview switching branches, cursor 0 both
  // times), while a same-log watcher refresh leaves the viewport alone.
  useScrollRowIntoView(scrollRef, cursor, { contentVersion: title });

  return (
    <PaneShell
      borderColor={focused ? theme.accent : theme.border}
      theme={theme}
      scrollRef={scrollRef}
      onMouseDown={onFocus}
      header={
        <text fg={focused ? theme.text : theme.muted}>
          {padText(title, Math.max(1, width - 2))}
        </text>
      }
    >
      <box style={{ width: "100%", flexDirection: "column" }}>
        {commits.map((commit, index) => (
          <LogRow
            key={commit.hash}
            commit={commit}
            contentWidth={contentWidth}
            selected={focused && index === cursor}
            copied={copiedHashes?.has(commit.hash) ?? false}
            theme={theme}
          />
        ))}
      </box>
    </PaneShell>
  );
}

/**
 * Memoized: unrelated shell re-renders (staging keys, notices) skip the
 * subtree. A watcher refresh remints `commits`, so refreshes re-render all
 * rows — same cost the pre-split MainPane paid.
 */
export const LogPane = memo(LogPaneComponent);
