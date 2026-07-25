import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, useEffect, type RefObject } from "react";
import type { CmdLogEntry } from "../../core/cmdlog";
import { fitText, padText } from "../../lib/text";
import { scrollboxChrome } from "../lib/scroll";
import type { StageTheme } from "../theme";

/**
 * The command-log strip (lazygit's extras window): every command stage ran on
 * the repo, streaming as actions happen. Presentation-only — entries come from
 * core/cmdlog via the shell; focus/scroll keys are the shell's cmdlog context.
 */
function CommandLogPaneComponent({
  entries,
  focused,
  height,
  scrollRef,
  theme,
  version,
  width,
  onMouseDown,
}: {
  entries: readonly CmdLogEntry[];
  focused: boolean;
  /** Total strip height including the title row (the shell owns the budget). */
  height: number;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: StageTheme;
  /** Bumped on every append (entries mutate in place — see core/cmdlog). */
  version: number;
  width: number;
  onMouseDown: () => void;
}) {
  const textWidth = Math.max(1, width - 2);
  // Tail the stream while unfocused (the strip is a live feed); leave the
  // viewport alone while focused — the user is reading history, and their own
  // scroll keys must not fight arriving entries. Unfocusing re-tails.
  useEffect(() => {
    const scrollBox = scrollRef.current;
    if (!focused && scrollBox) {
      scrollBox.scrollTo(scrollBox.scrollHeight);
    }
  }, [version, focused, scrollRef]);

  return (
    <box
      style={{
        width: "100%",
        height,
        flexDirection: "column",
        backgroundColor: theme.panel,
        border: ["top"],
        borderColor: focused ? theme.accent : theme.border,
      }}
      onMouseDown={onMouseDown}
    >
      <text fg={focused ? theme.text : theme.muted}>
        {padText(fitText(" Command log", textWidth), textWidth)}
      </text>
      <scrollbox style={{ width: "100%", flexGrow: 1 }} ref={scrollRef} {...scrollboxChrome(theme)}>
        <box style={{ width: "100%", flexDirection: "column" }}>
          {entries.length === 0 ? (
            <text fg={theme.muted}>{fitText("  commands stage runs appear here", textWidth)}</text>
          ) : (
            entries.map((entry) => (
              <text
                key={entry.id}
                fg={entry.kind === "action" ? theme.modified : theme.text}
                style={{ width: "100%", height: 1 }}
              >
                {fitText(entry.kind === "action" ? entry.text : `  ${entry.text}`, textWidth)}
              </text>
            ))
          )}
        </box>
      </scrollbox>
    </box>
  );
}

export const CommandLogPane = memo(CommandLogPaneComponent);
