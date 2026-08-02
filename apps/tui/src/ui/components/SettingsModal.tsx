import { useRenderer } from "@opentui/react";
import type { ReactNode } from "react";
import { fitText, measureTextWidth, padText } from "../../lib/text";
import { selectionDragged } from "../lib/mouseDrag";
import {
  SETTINGS_TABS,
  filterKeysRows,
  filterThemeIds,
  keysRowGroup,
  themeSelectionLabel,
  type AboutRow,
  type KeysRow,
  type SettingsRow,
  type SettingsTab,
} from "../controllers/useSettings";
import type { StageTheme } from "../theme";
import { ModalFrame, modalTextWidth } from "./Modals";

// 88: wide enough for the theme tab's full hint strip on one row (a wrapped
// footer would break the frame's fixed height) plus a value column the
// right-aligned rows can breathe in. Narrow terminals clamp; fitHints then
// drops what no longer fits rather than wrapping.
const WIDTH = 88;

/** Cells reserved left of every line for the cursor marker. Chrome lines lead
 *  with the same blank, so the modal has exactly ONE text column and the
 *  marker is the only thing that ever sits outside it. */
const GUTTER = 2;

/**
 * List rows visible at once. The modal's size is FIXED per terminal: every
 * tab windows its rows to the height the full theme list gets, so switching
 * sections never resizes the frame. The `terminalHeight - 10` term is exact:
 * ModalFrame clamps to terminalHeight - 2 and the tab chrome spends 8 rows
 * (2 frame padding rows + header + tabs + 2 blanks + footer + the counter
 * line) — one more list row and the FOOTER is what gets clipped.
 *
 * 24 is the grouped options tab's full height (17 rows + 4 headers + the 3
 * blanks between groups): the one tab whose list has a natural end, so a tall
 * terminal shows all of it rather than scrolling for no reason.
 */
function tabListHeight(terminalHeight: number) {
  return Math.max(3, Math.min(24, terminalHeight - 10, filterThemeIds("").length));
}

/** Window `rowCount` rows around the cursor; returns the slice start. */
function windowStart(cursor: number, listHeight: number, rowCount: number) {
  return Math.max(0, Math.min(cursor - (listHeight >> 1), rowCount - listHeight));
}

/**
 * One rendered line of a tab's body — headers, spacers, inert facts and
 * selectable rows alike. Lines with an `index` are the only ones the cursor
 * can reach, so headers and spacers can be inserted freely without the
 * keyboard ever learning about them.
 *
 * Every line renders through ONE element type (see the body map). Mixing
 * `<text>` and `<box>` children in this keyed list left a stale node behind
 * whenever the element type at an index changed between renders — narrowing
 * the keys filter from "stash" to "rebase" kept the dead `files` header and
 * pushed the real list down a row.
 */
interface BodyLine {
  key: string;
  content: ReactNode;
  /** Selectable rows only: the cursor index this line answers to. */
  index?: number;
  /** Paint the selection band. */
  selected?: boolean;
}

/**
 * Group `items` into headered sections, emitting a blank line between them.
 *
 * Collects each group rather than assuming its members are already adjacent:
 * a group split across two runs would emit its header — and so its key —
 * twice, and React answers duplicate keys by duplicating or dropping the
 * children around them. Callers still order their rows so the cursor walks the
 * list in the order it is drawn; this only makes the key collision
 * unrepresentable. `line` always receives the item's ORIGINAL index, which is
 * what the cursor addresses.
 */
function withGroupHeaders<T>(
  items: readonly T[],
  groupOf: (item: T) => string,
  header: (title: string) => ReactNode,
  line: (item: T, index: number) => BodyLine,
): BodyLine[] {
  const order: string[] = [];
  const sections = new Map<string, Array<{ item: T; index: number }>>();
  items.forEach((item, index) => {
    const group = groupOf(item);
    let section = sections.get(group);
    if (section === undefined) {
      section = [];
      sections.set(group, section);
      order.push(group);
    }
    section.push({ item, index });
  });

  const lines: BodyLine[] = [];
  order.forEach((group, position) => {
    if (position > 0) {
      lines.push({ key: `blank:${group}`, content: <text> </text> });
    }
    lines.push({ key: `head:${group}`, content: header(group) });
    for (const entry of sections.get(group) ?? []) {
      lines.push(line(entry.item, entry.index));
    }
  });
  return lines;
}

/**
 * Drop hints that do not fit on one line, keeping the LAST one — that is the
 * way out of the modal, and a footer that silently wrapped would push the
 * frame past its fixed height.
 */
function fitHints(hints: [string, string][], width: number): [string, string][] {
  const cells = (hint: [string, string]) => measureTextWidth(`${hint[0]} ${hint[1]}`);
  const separator = 3; // " · "
  const last = hints.at(-1);
  if (last === undefined) {
    return [];
  }
  const kept: [string, string][] = [];
  let used = cells(last);
  for (const hint of hints.slice(0, -1)) {
    const next = used + separator + cells(hint);
    if (next > width) {
      break;
    }
    kept.push(hint);
    used = next;
  }
  return [...kept, last];
}

function TabBar({
  active,
  theme,
  onSelectTab,
}: {
  active: SettingsTab;
  theme: StageTheme;
  onSelectTab: (tab: SettingsTab) => void;
}) {
  const renderer = useRenderer();
  return (
    <box style={{ width: "100%", height: 1, flexDirection: "row" }}>
      <box style={{ width: GUTTER, height: 1 }} />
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
      <box style={{ flexGrow: 1, height: 1 }} />
    </box>
  );
}

function FooterHints({ hints, theme }: { hints: [string, string][]; theme: StageTheme }) {
  return (
    <text>
      <span>{" ".repeat(GUTTER)}</span>
      {hints.map(([key, label], index) => (
        <span key={key + label}>
          <span fg={theme.accent}>{key}</span>
          <span fg={theme.muted}>{` ${label}`}</span>
          {index < hints.length - 1 ? <span fg={theme.border}>{" · "}</span> : null}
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
 * and persist immediately; rows are grouped (Diff / Interface / Git /
 * Behavior) and their values right-align on a shared column. Keys tab: EVERY
 * binding, grouped by context and labelled — enter (or clicking the selected
 * row) RECORDS the next keypress as its key, d disables, u resets to default,
 * / filters over id AND label. `e` (or the title-row affordance) opens
 * config.json in $EDITOR from ANY tab, reloading it on return. Mouse: click
 * selects a row, clicking the selected row activates it (commit theme / cycle
 * option / record key); the wheel moves the cursor. About tab: read-only
 * diagnostics plus two SELECTABLE identity rows (repo / global) under their
 * own header — j/k moves between the identity rows, enter (or a click) opens
 * the identity editor.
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
  /** Text column width — everything but the cursor marker lives here. */
  const bodyWidth = Math.max(1, textWidth - GUTTER);
  const listHeight = tabListHeight(terminalHeight);

  const marker = (selected: boolean) => (
    <span fg={selected ? theme.accent : theme.muted}>{selected ? "▌ " : "  "}</span>
  );

  const rowShell = (
    index: number,
    key: string,
    selected: boolean,
    content: ReactNode,
  ): BodyLine => ({ key, index, selected, content });

  const groupHeader = (title: string) => (
    <text fg={theme.accent}>{`${" ".repeat(GUTTER)}${fitText(title, bodyWidth)}`}</text>
  );

  /** Position (and, where the tab filters, the live query). Rendered on EVERY
   *  tab so the list starts at the same row in all four — it used to shift by
   *  one between the filtering tabs and the rest. */
  const counterRow = (count: number, cursor: number, filterable: boolean) => {
    const position = count === 0 ? "0/0" : `${cursor + 1}/${count}`;
    const filterLabel =
      filterable && (filterEditing || filter !== "") ? `/${filter}${filterEditing ? "▎" : ""}` : "";
    return (
      <box style={{ width: "100%", height: 1, flexDirection: "row" }}>
        <text>
          <span>{" ".repeat(GUTTER)}</span>
          <span fg={filterEditing ? theme.accent : theme.muted}>
            {padText(filterLabel, Math.max(1, bodyWidth - position.length - 1))}
          </span>
          <span fg={theme.muted}> {position}</span>
        </text>
      </box>
    );
  };

  let lines: BodyLine[];
  let cursor: number;
  let counter: ReactNode;
  let empty: string | undefined;
  let hints: [string, string][];

  if (tab === "theme") {
    const ids = filterThemeIds(filter);
    cursor = Math.min(selectedIndex, Math.max(0, ids.length - 1));
    counter = counterRow(ids.length, cursor, true);
    empty = ids.length === 0 ? "no matching themes" : undefined;
    lines = ids.map((id, index) => {
      const active = id === activeThemeId;
      const selected = index === cursor;
      // The auto-target markers render UNCONDITIONALLY — for non-auto users
      // they are the hint that auto targets exist at all. Budget by CELLS, not
      // code units: ☀/☾ are East-Asian-ambiguous and render 2 cells wide on
      // ambiguous-as-wide terminals.
      const marks = `${autoLight === id ? " ☀" : ""}${autoDark === id ? " ☾" : ""}`;
      const marksWidth = measureTextWidth(marks);
      return rowShell(
        index,
        id,
        selected,
        <text>
          {marker(selected)}
          <span fg={active ? theme.added : theme.muted}>{active ? "✓ " : "  "}</span>
          <span fg={selected || active ? theme.text : theme.muted}>
            {fitText(themeSelectionLabel(id), Math.max(1, bodyWidth - 2 - marksWidth))}
          </span>
          <span fg={theme.modified}>{marks}</span>
        </text>,
      );
    });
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
    cursor = selectedIndex;
    counter = counterRow(optionsRows.length, cursor, false);
    lines = withGroupHeaders(
      optionsRows,
      (row) => row.group,
      groupHeader,
      (row, index) => {
        const selected = index === selectedIndex;
        // `‹ value ›` right-aligns on a shared column, so the label column is
        // free to be as wide as the longest label rather than a fixed clamp.
        const cluster = `‹ ${row.value} ›`;
        const clusterWidth = measureTextWidth(cluster);
        const labelWidth = Math.max(1, bodyWidth - clusterWidth - 1);
        const label = fitText(row.label, labelWidth);
        const filler = Math.max(1, bodyWidth - measureTextWidth(label) - clusterWidth);
        return rowShell(
          index,
          row.id,
          selected,
          <text>
            {marker(selected)}
            <span fg={theme.text}>{label}</span>
            <span>{" ".repeat(filler)}</span>
            <span fg={selected ? theme.accent : theme.muted}>{"‹ "}</span>
            <span fg={theme.modified}>{row.value}</span>
            <span fg={selected ? theme.accent : theme.muted}>{" ›"}</span>
          </text>,
        );
      },
    );
    hints = [
      ["j/k", "row"],
      ["h/l", "change (live)"],
      ["tab", "section"],
      ["esc", "close"],
    ];
  } else if (tab === "about") {
    // Read-only diagnostics, then the two SELECTABLE identity rows under their
    // own header. Only identity rows take the cursor, so a fact row can never
    // be "selected" — the "enter edit" hint would then lie.
    const labelWidth = 18; // longest label ("identity (global)", 17) + one gap
    const valueWidth = Math.max(1, bodyWidth - labelWidth);
    // The ordinal among identity rows IS the cursor index; fact rows get -1.
    let ordinal = -1;
    const rows = aboutRows.map((row) => ({ row, ordinal: row.scope ? (ordinal += 1) : -1 }));
    cursor = selectedIndex;
    counter = counterRow(ordinal + 1, cursor, false);
    lines = withGroupHeaders(
      rows,
      ({ row }) => (row.scope === undefined ? "Diagnostics" : "Identity"),
      groupHeader,
      ({ row, ordinal: ord }) => {
        const selected = ord !== -1 && ord === selectedIndex;
        const content = (
          <text>
            {ord === -1 ? <span>{"  "}</span> : marker(selected)}
            <span fg={theme.muted}>{padText(row.label, labelWidth)}</span>
            <span fg={theme.text}>{fitText(row.value, valueWidth)}</span>
          </text>
        );
        return ord === -1
          ? { key: `fact:${row.label}`, content }
          : rowShell(ord, `id:${row.label}`, selected, content);
      },
    );
    hints = [
      ["j/k", "move"],
      ["enter", "edit"],
      ["tab", "section"],
      ["esc", "close"],
    ];
  } else {
    const rows = filterKeysRows(keysRows, filter);
    cursor = Math.min(selectedIndex, Math.max(0, rows.length - 1));
    counter = counterRow(rows.length, cursor, true);
    empty = rows.length === 0 ? "no matching bindings" : undefined;
    const idWidth = 24; // longest id ("commits.amendInto") + breathing room
    const keysWidth = 14;
    const stateWidth = 9; // "disabled" + a gap
    const labelWidth = Math.max(1, bodyWidth - idWidth - keysWidth - stateWidth);
    lines = withGroupHeaders(
      rows,
      (row) => keysRowGroup(row.id),
      groupHeader,
      (row, index) => {
        const selected = index === cursor;
        const capture = recording && selected;
        return rowShell(
          index,
          row.id,
          selected,
          <text>
            {marker(selected)}
            <span fg={theme.text}>{padText(fitText(row.id, idWidth), idWidth)}</span>
            <span fg={theme.muted}>{padText(fitText(row.label, labelWidth), labelWidth)}</span>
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
      },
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

  // Window over the RENDERED lines (headers and spacers included) while
  // keeping the cursor's own line on screen — the mapping the keyboard never
  // has to know about.
  const cursorLine = Math.max(
    0,
    lines.findIndex((line) => line.index === cursor),
  );
  const start = windowStart(cursorLine, listHeight, lines.length);
  const visible = lines.slice(start, start + listHeight);

  return (
    <ModalFrame
      width={WIDTH}
      // Fixed for every tab: the theme list's height + its counter line + the
      // 5 chrome rows. Shorter tabs pad via the flex spacer.
      contentHeight={listHeight + 6}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onClose}
    >
      <box style={{ width: "100%", height: 1, flexDirection: "row" }}>
        <text>
          <span>{" ".repeat(GUTTER)}</span>
          <span fg={theme.accent}>{padText("Settings", Math.max(1, bodyWidth - 13))}</span>
        </text>
        {/* Reachable from EVERY tab, so it lives in the title row rather than
            among the section tabs — navigation and actions stay separate. */}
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
      <TabBar active={tab} theme={theme} onSelectTab={onSelectTab} />
      <text> </text>
      {counter}
      <box
        style={{ width: "100%", flexDirection: "column" }}
        onMouseScroll={(event) => {
          if (event.scroll?.direction === "up" || event.scroll?.direction === "down") {
            onScroll(event.scroll.direction === "down" ? 1 : -1);
          }
        }}
      >
        {empty !== undefined ? (
          <text fg={theme.muted}>{`${" ".repeat(GUTTER)}${empty}`}</text>
        ) : (
          // ONE element type for every line — see BodyLine. The wrapper owns
          // the selection band and the click target; the line owns its text.
          visible.map((line) => {
            const index = line.index;
            return (
              <box
                key={line.key}
                style={{
                  width: "100%",
                  height: 1,
                  flexDirection: "row",
                  backgroundColor: line.selected === true ? theme.surfaceAlt : theme.surface,
                }}
                onMouseUp={
                  index === undefined
                    ? undefined
                    : (event) => {
                        event.stopPropagation();
                        if (event.isDragging && selectionDragged(renderer)) {
                          return;
                        }
                        onRowClick(index);
                      }
                }
              >
                {line.content}
              </box>
            );
          })
        )}
      </box>
      <box style={{ flexGrow: 1 }} />
      <text> </text>
      <FooterHints hints={fitHints(hints, bodyWidth)} theme={theme} />
    </ModalFrame>
  );
}
