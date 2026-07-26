import { useRenderer } from "@opentui/react";
import type { ReactNode } from "react";
import { fitText, measureTextWidth, padText } from "../../lib/text";
import { selectionDragged } from "../lib/mouseDrag";
import {
  SETTINGS_TABS,
  filterKeysRows,
  filterThemeIds,
  themeSelectionLabel,
  type AboutRow,
  type KeysRow,
  type SettingsRow,
  type SettingsTab,
} from "../controllers/useSettings";
import type { StageTheme } from "../theme";
import { ModalFrame, modalTextWidth } from "./Modals";

// 78: the widest footer (theme tab, L/D hint, kept filter) must fit on one
// row — a wrapped footer line breaks the frame's fixed height.
const WIDTH = 78;

/**
 * List rows visible at once. The modal's size is FIXED per terminal: every
 * tab windows its rows to the height the full theme list gets, so switching
 * sections never resizes the frame. The `terminalHeight - 10` term is exact:
 * ModalFrame clamps to terminalHeight - 2 and the tab chrome spends 8 rows
 * (2 borders + header + tabs + 2 blanks + footer + the theme filter line) —
 * one more list row and the FOOTER is what gets clipped.
 */
function tabListHeight(terminalHeight: number) {
  return Math.max(3, Math.min(20, terminalHeight - 10, filterThemeIds("").length));
}

/** Window `rowCount` rows around the cursor; returns the slice start. */
function windowStart(cursor: number, listHeight: number, rowCount: number) {
  return Math.max(0, Math.min(cursor - (listHeight >> 1), rowCount - listHeight));
}

function TabBar({
  active,
  theme,
  onSelectTab,
  onEditConfig,
}: {
  active: SettingsTab;
  theme: StageTheme;
  onSelectTab: (tab: SettingsTab) => void;
  onEditConfig: () => void;
}) {
  const renderer = useRenderer();
  return (
    <box style={{ width: "100%", height: 1, flexDirection: "row" }}>
      {SETTINGS_TABS.map((tab) => (
        <box
          key={tab}
          style={{ height: 1, marginRight: 1 }}
          onMouseUp={(event) => {
            event.stopPropagation();
            // Drag-ends are not clicks (selection-copy releases land here).
            if (event.isDragging && selectionDragged(renderer)) {
              return;
            }
            onSelectTab(tab);
          }}
        >
          <text fg={tab === active ? theme.accent : theme.muted}>
            {tab === active ? `[ ${tab} ]` : `  ${tab}  `}
          </text>
        </box>
      ))}
      <box style={{ flexGrow: 1 }} />
      {/* Reachable from EVERY tab, so it lives in the shared chrome. */}
      <box
        style={{ height: 1 }}
        onMouseUp={(event) => {
          event.stopPropagation();
          if (event.isDragging && selectionDragged(renderer)) {
            return;
          }
          onEditConfig();
        }}
      >
        <text>
          <span fg={theme.accent}>e</span>
          <span fg={theme.muted}> edit config</span>
        </text>
      </box>
    </box>
  );
}

function FooterHints({ hints, theme }: { hints: [string, string][]; theme: StageTheme }) {
  return (
    <text>
      {hints.map(([key, label], index) => (
        <span key={key + label}>
          <span fg={theme.accent}>{key}</span>
          <span fg={theme.muted}>
            {" "}
            {label}
            {index < hints.length - 1 ? " " : ""}
          </span>
        </span>
      ))}
    </text>
  );
}

/**
 * Settings: four sections (theme / options / keys / about), tab or [ ] or a
 * click on the tab bar to switch. Theme tab: j/k (or the wheel) previews LIVE,
 * enter commits + persists, / filters, leaving without enter reverts;
 * L/D set the cursored theme as the auto light/dark target (☀/☾ markers).
 * Options tab: j/k picks a row, h/l cycles its value — changes apply live
 * and persist immediately. Keys tab: EVERY binding — enter (or clicking the
 * selected row) RECORDS the next keypress as its key, d disables, u resets
 * to default, / filters. `e` (or the tab-bar affordance) opens config.json
 * in $EDITOR from ANY tab, reloading it on return. Mouse: click selects a
 * row, clicking the selected row activates it (commit theme / cycle option /
 * record key); the wheel moves the cursor. About tab: read-only diagnostics
 * (version, github token source, fff availability, config path) plus two
 * SELECTABLE identity rows (repo / global) — j/k moves between the identity
 * rows, enter (or a click) opens the identity editor.
 */
export function SettingsModal({
  tab,
  selectedIndex,
  filter,
  filterEditing,
  recording,
  optionsRows,
  keysRows,
  aboutRows,
  activeThemeId,
  autoLight,
  autoDark,
  terminalHeight,
  terminalWidth,
  theme,
  onClose,
  onSelectTab,
  onRowClick,
  onScroll,
  onEditConfig,
}: {
  tab: SettingsTab;
  selectedIndex: number;
  filter: string;
  filterEditing: boolean;
  /** Keys tab: the next keypress is being captured for the selected row. */
  recording: boolean;
  optionsRows: SettingsRow[];
  keysRows: KeysRow[];
  /** About tab: derived read-only diagnostics (display-only, no cursor). */
  aboutRows: AboutRow[];
  /** The COMMITTED selection — a theme id or "auto" (checkmark); the cursor
   *  previews without moving it. */
  activeThemeId: string;
  /** Auto targets (themeLight/themeDark): ☀/☾ markers on their rows. */
  autoLight?: string;
  autoDark?: string;
  terminalHeight: number;
  terminalWidth: number;
  theme: StageTheme;
  onClose: () => void;
  onSelectTab: (tab: SettingsTab) => void;
  onRowClick: (index: number) => void;
  onScroll: (delta: 1 | -1) => void;
  onEditConfig: () => void;
}) {
  const renderer = useRenderer();
  const textWidth = modalTextWidth(WIDTH, terminalWidth);
  const listHeight = tabListHeight(terminalHeight);

  const rowShell = (index: number, key: string, content: ReactNode) => (
    <box
      key={key}
      style={{
        width: "100%",
        height: 1,
        flexDirection: "row",
        backgroundColor: index === selectedIndex ? theme.panelAlt : theme.surface,
      }}
      onMouseUp={(event) => {
        event.stopPropagation();
        if (event.isDragging && selectionDragged(renderer)) {
          return;
        }
        onRowClick(index);
      }}
    >
      {content}
    </box>
  );

  const filterRow = (count: number, cursor: number) => {
    const position = count === 0 ? "0/0" : `${cursor + 1}/${count}`;
    const filterLabel =
      filterEditing || filter !== "" ? `/${filter}${filterEditing ? "▎" : ""}` : "";
    return (
      <box style={{ width: "100%", height: 1, flexDirection: "row" }}>
        <text>
          <span fg={filterEditing ? theme.accent : theme.muted}>
            {padText(filterLabel, Math.max(1, textWidth - position.length - 1))}
          </span>
          <span fg={theme.muted}> {position}</span>
        </text>
      </box>
    );
  };

  let body: ReactNode;
  let hints: [string, string][];

  if (tab === "theme") {
    const ids = filterThemeIds(filter);
    const cursor = Math.min(selectedIndex, Math.max(0, ids.length - 1));
    const start = windowStart(cursor, listHeight, ids.length);
    const visible = ids.slice(start, start + listHeight);
    body = (
      <>
        {filterRow(ids.length, cursor)}
        {ids.length === 0 ? (
          <text fg={theme.muted}> no matching themes</text>
        ) : (
          visible.map((id, offset) => {
            const index = start + offset;
            const active = id === activeThemeId;
            const selected = index === cursor;
            // The auto-target markers render UNCONDITIONALLY — for non-auto
            // users they are the hint that auto targets exist at all. Budget
            // by CELLS, not code units: ☀/☾ are East-Asian-ambiguous and
            // render 2 cells wide on ambiguous-as-wide terminals.
            const marks = `${autoLight === id ? " ☀" : ""}${autoDark === id ? " ☾" : ""}`;
            const marksWidth = measureTextWidth(marks);
            return rowShell(
              index,
              id,
              <text>
                <span fg={selected ? theme.accent : theme.muted}>{selected ? "▌ " : "  "}</span>
                <span fg={active ? theme.added : theme.muted}>{active ? "✓ " : "  "}</span>
                <span fg={selected || active ? theme.text : theme.muted}>
                  {fitText(themeSelectionLabel(id), Math.max(1, textWidth - 4 - marksWidth))}
                </span>
                <span fg={theme.modified}>{marks}</span>
              </text>,
            );
          })
        )}
      </>
    );
    hints = filterEditing
      ? [
          ["enter", "keep filter"],
          ["esc", "clear"],
        ]
      : [
          ["j/k", "preview"],
          ["enter", "apply"],
          ["L/D", "auto target"],
          ["/", "filter"],
          ["tab", "section"],
          // With a kept filter the first esc only clears it — say so.
          ["esc", filter === "" ? "close" : "clear"],
        ];
  } else if (tab === "options") {
    const labelWidth = 14; // longest label ("Sidebar width") + one gap column
    const valueWidth = Math.max(1, textWidth - labelWidth - 4);
    const start = windowStart(selectedIndex, listHeight, optionsRows.length);
    const visible = optionsRows.slice(start, start + listHeight);
    body = (
      <>
        {visible.map((row, offset) => {
          const index = start + offset;
          const selected = index === selectedIndex;
          return rowShell(
            index,
            row.id,
            <text>
              <span fg={selected ? theme.accent : theme.muted}>{selected ? "▌ " : "  "}</span>
              <span fg={theme.text}>{padText(row.label, labelWidth)}</span>
              <span fg={selected ? theme.accent : theme.muted}>{"‹ "}</span>
              <span fg={theme.modified}>{fitText(row.value, valueWidth)}</span>
              <span fg={selected ? theme.accent : theme.muted}> ›</span>
            </text>,
          );
        })}
      </>
    );
    hints = [
      ["j/k", "row"],
      ["h/l", "change (live)"],
      ["tab", "section"],
      ["esc", "close"],
    ];
  } else if (tab === "about") {
    // Five read-only diagnostics + two SELECTABLE identity rows (a scope
    // marks them). Only identity rows take the cursor, so a fact row can never
    // be "selected" — the "enter edit" hint would then lie. The value column
    // fitText-truncates like every other tab's, so the frame width holds.
    const labelWidth = 18; // longest label ("identity (global)", 17) + one gap
    const valueWidth = Math.max(1, textWidth - labelWidth - 4);
    // The ordinal among identity rows IS the cursor index; fact rows get -1.
    let ordinal = -1;
    const rows = aboutRows.map((row) => ({ row, ordinal: row.scope ? (ordinal += 1) : -1 }));
    // Windowed like every other tab, and for the same reason: the frame height
    // is FIXED (listHeight + 8) while this list grows with the diagnostics, so
    // an unwindowed column overflows on a short terminal and yoga compresses
    // rows onto each other. The body area is the theme tab's filter line plus
    // its list. Follows the cursor, so j/k still reaches an off-window identity
    // row.
    const aboutHeight = listHeight + 1;
    const start = windowStart(
      Math.max(
        0,
        rows.findIndex(({ ordinal: ord }) => ord === selectedIndex),
      ),
      aboutHeight,
      rows.length,
    );
    body = (
      <>
        {rows.slice(start, start + aboutHeight).map(({ row, ordinal: ord }) => {
          const selectable = row.scope !== undefined;
          const selected = selectable && ord === selectedIndex;
          const content = (
            <text>
              <span fg={selected ? theme.accent : theme.muted}>{selected ? "▌ " : "  "}</span>
              <span fg={theme.muted}>{padText(row.label, labelWidth)}</span>
              <span fg={theme.text}>{fitText(row.value, valueWidth)}</span>
            </text>
          );
          if (!selectable) {
            return (
              <box key={row.label} style={{ width: "100%", height: 1, flexDirection: "row" }}>
                {content}
              </box>
            );
          }
          return (
            <box
              key={row.label}
              style={{
                width: "100%",
                height: 1,
                flexDirection: "row",
                backgroundColor: selected ? theme.panelAlt : theme.surface,
              }}
              onMouseUp={(event) => {
                event.stopPropagation();
                if (event.isDragging && selectionDragged(renderer)) {
                  return;
                }
                onRowClick(ord);
              }}
            >
              {content}
            </box>
          );
        })}
      </>
    );
    hints = [
      ["j/k", "move"],
      ["enter", "edit"],
      ["tab", "section"],
      ["esc", "close"],
    ];
  } else {
    const rows = filterKeysRows(keysRows, filter);
    const cursor = Math.min(selectedIndex, Math.max(0, rows.length - 1));
    const start = windowStart(cursor, listHeight, rows.length);
    const visible = rows.slice(start, start + listHeight);
    const idWidth = 22; // longest id ("commits.amendInto") + breathing room
    const keysWidth = 14;
    const stateWidth = Math.max(1, textWidth - idWidth - keysWidth - 2);
    body = (
      <>
        {filterRow(rows.length, cursor)}
        {rows.length === 0 ? (
          <text fg={theme.muted}> no matching bindings</text>
        ) : (
          visible.map((row, offset) => {
            const index = start + offset;
            const selected = index === cursor;
            const capture = recording && selected;
            return rowShell(
              index,
              row.id,
              <text>
                <span fg={selected ? theme.accent : theme.muted}>{selected ? "▌ " : "  "}</span>
                <span fg={theme.text}>{padText(fitText(row.id, idWidth), idWidth)}</span>
                {capture ? (
                  <span fg={theme.accent}>
                    {fitText("press a key… (esc cancels)", keysWidth + stateWidth)}
                  </span>
                ) : (
                  <>
                    <span fg={row.state === "disabled" ? theme.removed : theme.modified}>
                      {padText(
                        fitText(row.state === "disabled" ? "—" : row.display, keysWidth),
                        keysWidth,
                      )}
                    </span>
                    <span fg={row.state === "disabled" ? theme.removed : theme.muted}>
                      {fitText(row.state === "default" ? "" : row.state, stateWidth)}
                    </span>
                  </>
                )}
              </text>,
            );
          })
        )}
      </>
    );
    hints = recording
      ? [["esc", "cancel — the next key becomes the binding"]]
      : filterEditing
        ? [
            ["enter", "keep filter"],
            ["esc", "clear"],
          ]
        : [
            ["enter", "record"],
            ["d", "disable"],
            ["u", "default"],
            ["/", "filter"],
            ["tab", "section"],
            ["esc", filter === "" ? "close" : "clear"],
          ];
  }

  return (
    <ModalFrame
      borderColor={theme.accent}
      width={WIDTH}
      // Fixed for every tab: the theme list's height + its filter line + the
      // 5 chrome rows + BOTH border rows (one short and yoga compresses
      // children into the same row). Shorter tabs pad via the flex spacer.
      height={listHeight + 8}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onClose}
    >
      <box style={{ width: "100%", height: 1, flexDirection: "row" }}>
        <text fg={theme.accent}>{padText("Settings", Math.max(1, textWidth - 6))}</text>
        <text fg={theme.muted}>[Esc]</text>
      </box>
      <TabBar active={tab} theme={theme} onSelectTab={onSelectTab} onEditConfig={onEditConfig} />
      <text> </text>
      <box
        style={{ width: "100%", flexDirection: "column" }}
        onMouseScroll={(event) => {
          if (event.scroll?.direction === "up" || event.scroll?.direction === "down") {
            onScroll(event.scroll.direction === "down" ? 1 : -1);
          }
        }}
      >
        {body}
      </box>
      <box style={{ flexGrow: 1 }} />
      <text> </text>
      <FooterHints hints={hints} theme={theme} />
    </ModalFrame>
  );
}
