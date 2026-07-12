import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, type RefObject } from "react";
import type { Commit } from "../../core/types";
import { fitText, padText } from "../../lib/text";
import { useScrollRowIntoView } from "../lib/scroll";
import { PaneShell } from "./PaneShell";
import type { StageTheme } from "../theme";

/** Log-row cells outside the subject: selection marker + hash gap + date gap + margin. */
const LOG_ROW_CHROME_W = 4;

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
        {commits.map((commit, index) => {
          const selected = focused && index === cursor;
          const dateWidth = Math.min(16, commit.date.length);
          const subjectWidth = Math.max(
            1,
            contentWidth - commit.shortHash.length - dateWidth - LOG_ROW_CHROME_W,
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
    </PaneShell>
  );
}

/**
 * Memoized: unrelated shell re-renders (staging keys, notices) skip the
 * subtree. A watcher refresh remints `commits`, so refreshes re-render all
 * rows — same cost the pre-split MainPane paid.
 */
export const LogPane = memo(LogPaneComponent);
