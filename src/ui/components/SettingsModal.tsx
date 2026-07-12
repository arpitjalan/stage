import { fitText, padText } from "../../lib/text";
import type { DiffLayoutMode } from "../../core/config";
import type { StageTheme } from "../theme";
import { ModalFrame, modalTextWidth } from "./Modals";

export type SettingsRowId =
  | "theme"
  | "diffLayout"
  | "wrap"
  | "sidebarWidth"
  | "diffContext"
  | "scrollSpeed"
  | "confirmOnQuit"
  | "keybinds";

export interface SettingsRow {
  id: SettingsRowId;
  label: string;
  value: string;
  /** false = informational row (no ‹ › affordance). */
  cyclable: boolean;
}

export function settingsRows(state: {
  themeId: string;
  diffLayout: DiffLayoutMode;
  wrap: boolean;
  sidebarWidth: number;
  diffContext: number;
  scrollSpeed: number;
  confirmOnQuit: boolean;
  keyOverrideCount: number;
}): SettingsRow[] {
  return [
    { id: "theme", label: "Theme", value: state.themeId, cyclable: true },
    { id: "diffLayout", label: "Diff layout", value: state.diffLayout, cyclable: true },
    { id: "wrap", label: "Wrap lines", value: state.wrap ? "on" : "off", cyclable: true },
    {
      id: "sidebarWidth",
      label: "Sidebar width",
      value: `${Math.round(state.sidebarWidth * 100)}%`,
      cyclable: true,
    },
    {
      id: "diffContext",
      label: "Diff context",
      value: `${state.diffContext} line${state.diffContext === 1 ? "" : "s"}`,
      cyclable: true,
    },
    {
      id: "scrollSpeed",
      label: "Scroll speed",
      value: `${state.scrollSpeed} row${state.scrollSpeed === 1 ? "" : "s"}`,
      cyclable: true,
    },
    {
      id: "confirmOnQuit",
      label: "Confirm quit",
      value: state.confirmOnQuit ? "on" : "off",
      cyclable: true,
    },
    {
      id: "keybinds",
      label: "Keybinds",
      value:
        state.keyOverrideCount === 0
          ? "defaults (edit in config.json)"
          : `${state.keyOverrideCount} override${state.keyOverrideCount === 1 ? "" : "s"} (config.json)`,
      cyclable: false,
    },
  ];
}

const WIDTH = 62;

/**
 * Settings: j/k picks a row, h/l (or space/enter) cycles its value. Changes
 * apply LIVE and persist to config.json immediately; esc just closes.
 */
export function SettingsModal({
  rows,
  selectedIndex,
  terminalHeight,
  terminalWidth,
  theme,
  onClose,
}: {
  rows: SettingsRow[];
  selectedIndex: number;
  terminalHeight: number;
  terminalWidth: number;
  theme: StageTheme;
  onClose: () => void;
}) {
  const textWidth = modalTextWidth(WIDTH, terminalWidth);
  const labelWidth = 14; // longest label ("Sidebar width") + one gap column
  const valueWidth = Math.max(1, textWidth - labelWidth - 4);

  return (
    <ModalFrame
      borderColor={theme.accent}
      width={WIDTH}
      height={rows.length + 5}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onClose}
    >
      <box style={{ width: "100%", height: 1, flexDirection: "row" }}>
        <text fg={theme.accent}>{padText("Settings", Math.max(1, textWidth - 6))}</text>
        <text fg={theme.muted}>[Esc]</text>
      </box>
      <text> </text>
      {rows.map((row, index) => {
        const selected = index === selectedIndex;
        return (
          <box
            key={row.label}
            style={{
              width: "100%",
              height: 1,
              flexDirection: "row",
              backgroundColor: selected ? theme.panelAlt : theme.panel,
            }}
          >
            <text>
              <span fg={selected ? theme.accent : theme.muted}>{selected ? "▌ " : "  "}</span>
              <span fg={theme.text}>{padText(row.label, labelWidth)}</span>
              <span fg={row.cyclable && selected ? theme.accent : theme.muted}>
                {row.cyclable ? "‹ " : "  "}
              </span>
              <span fg={row.cyclable ? theme.modified : theme.muted}>
                {fitText(row.value, valueWidth)}
              </span>
              {row.cyclable ? <span fg={selected ? theme.accent : theme.muted}> ›</span> : null}
            </text>
          </box>
        );
      })}
      <text> </text>
      <text>
        <span fg={theme.accent}>j/k</span>
        <span fg={theme.muted}> row </span>
        <span fg={theme.accent}>h/l</span>
        <span fg={theme.muted}> change (applies live) </span>
        <span fg={theme.accent}>esc</span>
        <span fg={theme.muted}> close</span>
      </text>
    </ModalFrame>
  );
}
