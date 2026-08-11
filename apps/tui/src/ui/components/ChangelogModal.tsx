import type { RefObject } from "react";
import { memo } from "react";
import type { ScrollBoxRenderable } from "@opentui/core";
import type { ReleaseNote } from "../../changelog";
import { fitText, measureTextWidth } from "../../lib/text";
import { bindingDisplayById } from "../keys";
import { scrollboxChrome } from "../lib/scroll";
import { ModalFrame, modalTextWidth } from "./Modals";
import type { StageTheme } from "../theme";

/**
 * CHANGELOG.md is hard-wrapped for reading as a file, so a bullet arrives as
 * several source lines. Join each back into one block, then wrap it to the
 * frame — rendering the source lines as rows clipped every long bullet and
 * stranded its continuation as a paragraph of its own.
 */
interface NoteBlock {
  kind: "heading" | "bullet" | "text" | "blank";
  text: string;
}

/** `"  · "` and its continuation indent. */
const MARKER_WIDTH = 4;

function toBlocks(notes: string): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  for (const line of notes.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") {
      // Source blanks are the file's own formatting, kept only as separators:
      // never leading, never doubled, and never under a heading — a heading
      // introduces what follows, and a gap detaches it from that.
      const open = blocks[blocks.length - 1];
      if (open !== undefined && open.kind !== "blank" && open.kind !== "heading") {
        blocks.push({ kind: "blank", text: "" });
      }
      continue;
    }
    if (trimmed.startsWith("### ")) {
      // A heading always gets a gap above it (the tag row's blank covers the
      // first), so sections stay separated even when the source has no blank.
      const open = blocks[blocks.length - 1];
      if (open !== undefined && open.kind !== "blank") {
        blocks.push({ kind: "blank", text: "" });
      }
      blocks.push({ kind: "heading", text: trimmed.slice(4) });
      continue;
    }
    if (trimmed.startsWith("- ")) {
      blocks.push({ kind: "bullet", text: trimmed.slice(2) });
      continue;
    }
    // A continuation of whatever is open: an indented line under a bullet is
    // the rest of that bullet, not a new one.
    const open = blocks[blocks.length - 1];
    if (open !== undefined && (open.kind === "bullet" || open.kind === "text")) {
      open.text = `${open.text} ${trimmed}`;
      continue;
    }
    blocks.push({ kind: "text", text: trimmed });
  }
  // A trailing blank would render as an empty row against the hint strip.
  while (blocks.length > 0 && blocks[blocks.length - 1]!.kind === "blank") {
    blocks.pop();
  }
  return blocks;
}

/** Break one block across `width` cells, on spaces where one fits. */
function wrap(text: string, width: number): string[] {
  if (width <= 0) {
    return [text];
  }
  const lines: string[] = [];
  let rest = text;
  while (measureTextWidth(rest) > width) {
    let cut = rest.lastIndexOf(" ", width);
    if (cut <= 0) {
      cut = width;
    }
    lines.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ +/, "");
  }
  lines.push(rest);
  return lines;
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
              {/* The tag introduces the whole release, so the gap goes under
                  it — toBlocks strips any leading blank of its own. */}
              <text> </text>
              {toBlocks(release.notes).flatMap((block, index) => {
                const key = `${release.tag}:${index}`;
                if (block.kind === "blank") {
                  return [<text key={key}> </text>];
                }
                if (block.kind === "heading") {
                  return [
                    <text key={key} fg={theme.muted}>
                      {fitText(`  ${block.text}`, textWidth)}
                    </text>,
                  ];
                }
                // Hanging indent: continuation lines sit under the text, not
                // under the marker, so a wrapped bullet still reads as one.
                //
                // One cell SHORT of the room the prefix leaves. A line that
                // filled it exactly overflowed the frame by one, and the
                // terminal soft-wrapped the remainder — which looks like the
                // clipping this reflow exists to remove. fitText guards the
                // pathological case wrap cannot break (a word longer than the
                // line).
                const body = Math.max(1, textWidth - MARKER_WIDTH - 1);
                return wrap(block.text, body).map((line, at) => (
                  <text key={`${key}:${at}`}>
                    <span fg={theme.muted}>
                      {block.kind === "bullet" && at === 0 ? "  · " : "    "}
                    </span>
                    <span fg={theme.text}>{fitText(line, body)}</span>
                  </text>
                ));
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
