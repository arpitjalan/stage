import type { RefObject } from "react";
import { memo } from "react";
import type { ScrollBoxRenderable } from "@opentui/core";
import type { ReleaseNote } from "../../changelog";
import { fitText } from "../../lib/text";
import { bindingDisplayById } from "../keys";
import { scrollboxChrome } from "../lib/scroll";
import { ModalFrame, modalTextWidth } from "./Modals";
import type { StageTheme } from "../theme";

/** Bare `-` bullets and `###` group headings are what CHANGELOG.md writes, and
 *  a terminal is not a markdown renderer: the marker is restyled, the text is
 *  printed. Anything else is passed through as its own line. */
function classify(line: string): { kind: "heading" | "bullet" | "text"; text: string } {
  const trimmed = line.trim();
  if (trimmed.startsWith("### ")) {
    return { kind: "heading", text: trimmed.slice(4) };
  }
  if (trimmed.startsWith("- ")) {
    return { kind: "bullet", text: trimmed.slice(2) };
  }
  return { kind: "text", text: trimmed };
}

/**
 * What changed in the versions this user skipped past.
 *
 * Scrollable rather than sized to its content, like the keyboard reference and
 * unlike the welcome: a release's notes have no bound, and several releases at
 * once have less of one. Dismissed by any key, exactly as the welcome is —
 * this is shown once per version and reading it is the user's business.
 */
function ChangelogModalComponent({
  notes,
  scrollRef,
  terminalHeight,
  terminalWidth,
  theme,
  onCancel,
}: {
  /** Newest first, already narrowed to the range crossed (notesBetween). */
  notes: readonly ReleaseNote[];
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  terminalHeight: number;
  terminalWidth: number;
  theme: StageTheme;
  onCancel: () => void;
}) {
  const width = 72;
  const textWidth = modalTextWidth(width, terminalWidth);
  // A tenth short of the room, the reference's rule: the panes stay visible
  // top and bottom, so the modal reads as covering the app rather than being
  // the app.
  const contentHeight = Math.max(6, Math.floor((terminalHeight - 4) * 0.9));
  const scrollKeys = bindingDisplayById("list.down") || "j/k";

  return (
    <ModalFrame
      width={width}
      contentHeight={contentHeight}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>
        {fitText(
          notes.length === 1 ? "what changed" : `what changed in ${notes.length} releases`,
          textWidth,
        )}
      </text>
      <scrollbox
        ref={scrollRef}
        width="100%"
        style={{ flexGrow: 1, flexBasis: 0 }}
        {...scrollboxChrome(theme, theme.surface)}
        verticalScrollbarOptions={{ visible: true }}
      >
        <box style={{ width: "100%", flexDirection: "column" }}>
          {notes.map((release) => (
            <box key={release.tag} style={{ width: "100%", flexDirection: "column" }}>
              <text> </text>
              <text fg={theme.accent}>{fitText(release.tag, textWidth)}</text>
              {release.notes.split("\n").map((line, index) => {
                const row = classify(line);
                if (row.text === "") {
                  return <text key={`${release.tag}:${index}`}> </text>;
                }
                if (row.kind === "heading") {
                  return (
                    <text key={`${release.tag}:${index}`} fg={theme.muted}>
                      {fitText(`  ${row.text}`, textWidth)}
                    </text>
                  );
                }
                return (
                  <text key={`${release.tag}:${index}`}>
                    <span fg={theme.muted}>{row.kind === "bullet" ? "  · " : "    "}</span>
                    <span fg={theme.text}>{fitText(row.text, Math.max(1, textWidth - 4))}</span>
                  </text>
                );
              })}
            </box>
          ))}
        </box>
      </scrollbox>
      <text> </text>
      <text>
        <span fg={theme.accent}>{scrollKeys}</span>
        <span fg={theme.muted}> scroll · </span>
        <span fg={theme.accent}>any key</span>
        <span fg={theme.muted}> to dismiss</span>
      </text>
    </ModalFrame>
  );
}

export const ChangelogModal = memo(ChangelogModalComponent);
