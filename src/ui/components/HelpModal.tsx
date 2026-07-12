import type { ScrollBoxRenderable } from "@opentui/core";
import type { RefObject } from "react";
import { bindingDisplay, HELP_SECTIONS, KEY_BINDINGS, type KeyHint } from "../keys";
import { fitText, padText } from "../../lib/text";
import { scrollboxChrome } from "../lib/scroll";
import type { ChunkTheme } from "../theme";
import { ModalFrame } from "./Modals";

// Rendered straight from the LIVE dispatch table (config overrides mutate it
// before render), so help can never disagree with what the keys actually do.
// Computed per call, not at module scope — imports happen before overrides.
// Hints carry the binding id: display strings can collide under overrides, so
// they are not usable as React keys.
function helpGroups(): Array<{ title: string; hints: Array<KeyHint & { id: string }> }> {
  return HELP_SECTIONS.map((section) => ({
    title: section.title,
    hints: KEY_BINDINGS[section.context]
      .filter((binding) => binding.help !== false && binding.keys.length > 0)
      .map((binding) => ({ id: binding.id, keys: bindingDisplay(binding), label: binding.label })),
  }));
}

/** Centered keybinding reference, framed like hunk's dialogs. */
export function HelpModal({
  scrollRef,
  terminalHeight,
  terminalWidth,
  theme,
  onClose,
}: {
  /** Driven by the shell's keymap (j/k) — content can outgrow short terminals. */
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  terminalHeight: number;
  terminalWidth: number;
  theme: ChunkTheme;
  onClose: () => void;
}) {
  const groups = helpGroups();
  const contentRows = groups.reduce((sum, group) => sum + group.hints.length + 2, 0);
  const height = Math.min(contentRows + 3, Math.max(6, terminalHeight - 2));
  const width = Math.min(52, Math.max(30, terminalWidth - 4));
  const textWidth = Math.max(1, width - 4);

  return (
    <ModalFrame
      borderColor={theme.accent}
      width={width}
      height={height}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onClose}
    >
      <box style={{ width: "100%", height: 1, flexDirection: "row" }}>
        <text fg={theme.text}>
          {padText("chunk — keyboard reference", Math.max(1, textWidth - 6))}
        </text>
        <text fg={theme.muted}>[Esc]</text>
      </box>
      <scrollbox
        ref={scrollRef}
        width="100%"
        style={{ flexGrow: 1, flexBasis: 0 }}
        {...scrollboxChrome(theme)}
      >
        <box style={{ width: "100%", flexDirection: "column" }}>
          {groups.map((group) => (
            <box key={group.title} style={{ width: "100%", flexDirection: "column" }}>
              <text> </text>
              <text fg={theme.accent}>{fitText(group.title, textWidth)}</text>
              {group.hints.map((hint) => (
                <text key={hint.id}>
                  <span fg={theme.modified}>{`  ${padText(hint.keys, 10)}`}</span>
                  <span fg={theme.text}>{fitText(hint.label, Math.max(1, textWidth - 12))}</span>
                </text>
              ))}
            </box>
          ))}
        </box>
      </scrollbox>
    </ModalFrame>
  );
}
