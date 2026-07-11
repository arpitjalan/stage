import { HELP_SECTIONS, KEY_BINDINGS, type KeyHint } from "../keys";
import { fitText, padText } from "../../lib/text";
import type { StageTheme } from "../theme";
import { ModalFrame } from "./Modals";

// Rendered straight from the dispatch table, so help can never disagree with
// what the keys actually do.
const GROUPS: Array<{ title: string; hints: KeyHint[] }> = HELP_SECTIONS.map((section) => ({
  title: section.title,
  hints: KEY_BINDINGS[section.context]
    .filter((binding) => binding.help !== false)
    .map((binding) => ({ keys: binding.keys, label: binding.label })),
}));

/** Centered keybinding reference, framed like hunk's dialogs. */
export function HelpModal({
  terminalHeight,
  terminalWidth,
  theme,
  onClose,
}: {
  terminalHeight: number;
  terminalWidth: number;
  theme: StageTheme;
  onClose: () => void;
}) {
  const contentRows = GROUPS.reduce((sum, group) => sum + group.hints.length + 2, 0);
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
          {padText("stage — keyboard reference", Math.max(1, textWidth - 6))}
        </text>
        <text fg={theme.muted}>[Esc]</text>
      </box>
      <scrollbox
        width="100%"
        style={{ flexGrow: 1, flexBasis: 0 }}
        focused={false}
        scrollY={true}
        rootOptions={{ backgroundColor: theme.panel }}
        wrapperOptions={{ backgroundColor: theme.panel }}
        viewportOptions={{ backgroundColor: theme.panel }}
        contentOptions={{ backgroundColor: theme.panel }}
        verticalScrollbarOptions={{ visible: false }}
        horizontalScrollbarOptions={{ visible: false }}
      >
        <box style={{ width: "100%", flexDirection: "column" }}>
          {GROUPS.map((group) => (
            <box key={group.title} style={{ width: "100%", flexDirection: "column" }}>
              <text> </text>
              <text fg={theme.accent}>{fitText(group.title, textWidth)}</text>
              {group.hints.map((hint) => (
                <text key={hint.keys}>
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
