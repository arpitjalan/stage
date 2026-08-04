import { useRenderer } from "@opentui/react";
import type { ReactNode } from "react";
import { fitText, measureTextWidth, padText } from "../../lib/text";
import { selectionDragged } from "../lib/mouseDrag";
import {
  SETTINGS_TABS,
  filterKeysRows,
  filterOptionsRows,
  filterThemeIds,
  keysRowGroup,
  themeSelectionLabel,
  type AboutRow,
  type KeysRow,
  type SettingsRow,
  type SettingsTab,
} from "../controllers/useSettings";
import { AUTO_THEME_ID, effectiveAutoThemes, type StageTheme } from "../theme";
import { ModalFrame, modalTextWidth } from "./Modals";

// 80: the nav column and its divider, plus a content pane with room to spare
// over the widest row (the keys section's 44). It does NOT try to fit every
// hint strip on one row — fitHints drops what will not fit rather than
// wrapping past the frame's fixed height, and sizing the whole modal to the
// longest footer made it wider than any of its content warranted. Narrow
// terminals clamp; below TWO_PANE_MIN the nav goes away.
const WIDTH = 80;

/** The section list's column. Sized for "e edit config", the widest thing in
 *  it — the section names are all shorter. */
const NAV_WIDTH = 18;

/** Blank cells between a section's shortcut digit and the divider, so the
 *  numbers do not sit flush against the rule. */
const NAV_TRAIL = 2;

/**
 * Text cells the whole modal needs before the nav column earns its keep.
 * The keys section is the widest content and now costs 44 — gutter 2 + the
 * longest id 26 + keys 14 + mark 2 — so 52 buys it eight cells of slack
 * rather than jamming a binding hard against its id. Under that the nav is
 * charging 19 cells for a pane that can no longer breathe, and the
 * single-pane tab bar takes over. The app itself refuses to run below 70
 * columns, which leaves 70..76 as the range this branch actually serves.
 */
const TWO_PANE_MIN = NAV_WIDTH + 1 + 52;

/** Cells reserved left of every line for the cursor marker. Chrome lines lead
 *  with the same blank, so the modal has exactly ONE text column and the
 *  marker is the only thing that ever sits outside it. */
const GUTTER = 2;

/** Nav-pane label for a section id ("theme" → "Theme"). */
function sectionTitle(section: SettingsTab): string {
  return section.charAt(0).toUpperCase() + section.slice(1);
}

/**
 * List rows visible at once. The modal's size is FIXED per terminal: every
 * tab windows its rows to the height the full theme list gets, so switching
 * sections never resizes the frame. The `terminalHeight - 11` term is exact:
 * ModalFrame clamps to terminalHeight - 2 and the tab chrome spends 9 rows
 * (2 frame padding rows + header + tabs + 2 blanks + footer + the search bar
 * and the blank under it) — one more list row and the FOOTER is what gets
 * clipped.
 *
 * 18 is a deliberate ceiling rather than a content measurement. Sizing it to
 * the grouped options tab's full 24 lines meant every OTHER section — about
 * has nine — carried that height as blank space, because the frame is one
 * size for all four. A shorter frame costs the options list a little
 * scrolling and gives back a modal that does not swallow the screen.
 */
function tabListHeight(terminalHeight: number) {
  return Math.max(3, Math.min(18, terminalHeight - 11, filterThemeIds("").length));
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
          {index < hints.length - 1 ? <span fg={theme.muted}>{" · "}</span> : null}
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
 * Behavior), their values right-align on a shared column, the ‹ › cycle
 * marks show on the CURSOR row alone, and / filters over label, id AND group
 * name. Keys tab: EVERY binding, grouped by
 * context with its key right-aligned and an overridden row marked `*` — enter
 * (or clicking the selected row) RECORDS the next keypress as its key, d
 * disables, u resets to default, / filters over id AND label (the label has
 * no column of its own; 59% of them merely restate the id).
 * `e` (or the nav-pane affordance) opens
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
  const twoPane = textWidth >= TWO_PANE_MIN;
  /** The pane the list actually renders into — the whole frame when the nav
   *  column has been dropped. */
  const paneWidth = twoPane ? textWidth - NAV_WIDTH - 1 : textWidth;
  /** Text column width — everything but the cursor marker lives here. */
  const bodyWidth = Math.max(1, paneWidth - GUTTER);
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

  /**
   * The search bar and the position counter share ONE row, on the three tabs
   * that HAVE a filter — about renders no bar at all (see its branch).
   *
   * The bar states itself even while empty (accent `/` + the muted prompt). It
   * used to render blank until you typed, which left `/` discoverable only
   * through the footer hint the two-pane layout drops. Sharing the counter's
   * row is deliberate — a dedicated line would cost the frame one row of list
   * height on every tab. The `/` sits flush against the query and the focused
   * field carries a background, the same shape the sidebar's panel filter bars
   * use.
   */
  const counterRow = (count: number, cursor: number, placeholder: string) => {
    const position = count === 0 ? "0/0" : `${cursor + 1}/${count}`;
    const fieldWidth = Math.max(1, bodyWidth - position.length - 1);
    const showQuery = filterEditing || filter !== "";
    return (
      <box
        style={{
          width: "100%",
          height: 1,
          flexDirection: "row",
          backgroundColor: filterEditing ? theme.surfaceAlt : theme.surface,
        }}
      >
        <text>
          <span>{" ".repeat(GUTTER)}</span>
          {/* Accent even while idle: muted, the sigil merged into the
              placeholder and the row read as the string "/filter options" —
              a command, not a prompt with a hint in it. */}
          <span fg={theme.accent}>/</span>
          <span fg={showQuery ? theme.text : theme.muted}>
            {padText(
              showQuery ? `${filter}${filterEditing ? "▎" : ""}` : placeholder,
              Math.max(1, fieldWidth - 1),
            )}
          </span>
          <span fg={theme.muted}> {position}</span>
        </text>
      </box>
    );
  };

  let lines: BodyLine[];
  let cursor: number;
  /** null on a tab with no filter — the bar and its spacer are then skipped. */
  let counter: ReactNode | null;
  let empty: string | undefined;
  let hints: [string, string][];

  if (tab === "theme") {
    const ids = filterThemeIds(filter);
    const autoTargets = effectiveAutoThemes({ light: autoLight, dark: autoDark });
    cursor = Math.min(selectedIndex, Math.max(0, ids.length - 1));
    // The ☀/☾ targets are shown while auto is in play — APPLIED, or under the
    // cursor as the thing being considered — and whenever the user has SET one,
    // which is both their configuration reflected back and the only persistent
    // confirmation that L/D took (the notice is transient).
    // Not otherwise: marking the per-mode DEFAULTS for someone on a fixed theme
    // who never touched L/D points at two rows they did not choose, for a mode
    // they are not using. That is the one case this hides, and it is the case
    // that only started appearing when the marks began resolving the EFFECTIVE
    // pair rather than the configured one.
    const autoInPlay =
      activeThemeId === AUTO_THEME_ID ||
      ids[cursor] === AUTO_THEME_ID ||
      autoLight !== undefined ||
      autoDark !== undefined;
    counter = counterRow(ids.length, cursor, "filter themes");
    empty = ids.length === 0 ? "no matching themes" : undefined;
    lines = ids.map((id, index) => {
      const active = id === activeThemeId;
      const selected = index === cursor;
      // Budget by CELLS, not code units: ☀/☾ are East-Asian-ambiguous and
      // render 2 cells wide on ambiguous-as-wide terminals.
      // They mark the EFFECTIVE pair, not the configured one: a user who never
      // pressed L/D still has a pair (the per-mode defaults), and marking
      // nothing is what made "auto" read as a single mystery theme.
      const marks = autoInPlay
        ? `${autoTargets.light === id ? " ☀" : ""}${autoTargets.dark === id ? " ☾" : ""}`
        : "";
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
    const rows = filterOptionsRows(optionsRows, filter);
    cursor = Math.min(selectedIndex, Math.max(0, rows.length - 1));
    counter = counterRow(rows.length, cursor, "filter options");
    empty = rows.length === 0 ? "no matching options" : undefined;
    lines = withGroupHeaders(
      rows,
      (row) => row.group,
      groupHeader,
      (row, index) => {
        const selected = index === cursor;
        // The chevrons mark what h/l can act on, which is the CURSOR row and
        // nothing else — every other row spent them advertising a gesture it
        // could not serve. Unselected rows reserve the same four cells, so the
        // value column holds still as the cursor moves over it.
        const clusterWidth = measureTextWidth(row.value) + 4;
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
            <span fg={theme.accent}>{selected ? "‹ " : "  "}</span>
            <span fg={theme.modified}>{row.value}</span>
            <span fg={theme.accent}>{selected ? " ›" : "  "}</span>
          </text>,
        );
      },
    );
    hints = filterEditing
      ? [
          ["enter", "keep filter"],
          ["esc", "clear"],
        ]
      : [
          ["j/k", "row"],
          ["h/l", "change (live)"],
          ["/", "filter"],
          ["tab", "section"],
          ["esc", filter === "" ? "close" : "clear"],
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
    // No filter here, so no bar — an empty one read as a rendering slip, and
    // its position counter named two identity rows sitting eight lines below
    // it. The frame does not shrink: contentHeight is fixed and the flex
    // spacer under the list absorbs the two rows.
    counter = null;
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
    counter = counterRow(rows.length, cursor, "filter bindings");
    empty = rows.length === 0 ? "no matching bindings" : undefined;
    // Three columns, the same shape the options section uses: name left, value
    // right. There was a fourth — the binding's label — until it was measured:
    // 172 of 290 labels restate their own id suffix (`plan.drop` / "drop"),
    // because KEY_BINDINGS labels are terse FOOTER hints, not descriptions.
    // The filter still reads them, so "rebase" finds op.menu; only the column
    // is gone. The id stays whole: the group header that could have carried
    // its prefix scrolls out of a windowed list.
    const markWidth = 2; // the override mark and its gap
    lines = withGroupHeaders(
      rows,
      (row) => keysRowGroup(row.id),
      groupHeader,
      (row, index) => {
        const selected = index === cursor;
        const capture = recording && selected;
        const disabled = row.state === "disabled";
        const keysText = capture ? "press a key…" : disabled ? "—" : row.display;
        const keysCells = measureTextWidth(keysText);
        const id = fitText(row.id, Math.max(1, bodyWidth - keysCells - markWidth - 1));
        const filler = Math.max(1, bodyWidth - measureTextWidth(id) - keysCells - markWidth);
        return rowShell(
          index,
          row.id,
          selected,
          <text>
            {marker(selected)}
            <span fg={theme.text}>{id}</span>
            <span>{" ".repeat(filler)}</span>
            <span fg={capture ? theme.accent : disabled ? theme.removed : theme.modified}>
              {keysText}
            </span>
            {/* Not color alone: an override has to survive a low-contrast
                terminal, so it carries a glyph too. */}
            <span fg={disabled ? theme.removed : theme.accent}>
              {row.state === "default" || capture ? "  " : " *"}
            </span>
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

  // The nav pane lists the sections AND their digit shortcuts, so the footer's
  // own "tab section" hint would be saying twice what the pane already shows —
  // and the hint strip is the one row here with no space to spare.
  const shownHints = twoPane ? hints.filter(([key]) => key !== "tab") : hints;

  const body = (
    <>
      {counter}
      {/* The bar is chrome, not the list's first row — without this the
          options tab's "Diff" header sat directly under it and read as one
          more entry in the same column. Both go together: a spacer under a
          bar that is not there is the padding it was meant to separate. */}
      {counter === null ? null : <text> </text>}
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
      {/* Absorbs the row the two-pane chrome does not spend, so BOTH layouts
          are exactly listHeight + 7 and the frame never resizes. */}
      <box style={{ flexGrow: 1 }} />
      <text> </text>
      <FooterHints hints={fitHints(shownHints, bodyWidth)} theme={theme} />
    </>
  );

  return (
    <ModalFrame
      width={WIDTH}
      // Fixed for every tab AND both layouts: the theme list's height + the
      // search bar, its blank, and the 5 chrome rows. Shorter tabs — and about,
      // which spends neither of the first two — pad via the flex spacer.
      contentHeight={listHeight + 7}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onClose}
    >
      {twoPane ? (
        <box style={{ width: "100%", flexGrow: 1, flexDirection: "row" }}>
          <box style={{ width: NAV_WIDTH, flexDirection: "column" }}>
            <text>
              <span>{" ".repeat(GUTTER)}</span>
              <span fg={theme.accent}>Settings</span>
            </text>
            <text> </text>
            {SETTINGS_TABS.map((section, position) => {
              const active = section === tab;
              return (
                <box
                  key={section}
                  style={{
                    width: "100%",
                    height: 1,
                    flexDirection: "row",
                    backgroundColor: active ? theme.surfaceAlt : theme.surface,
                  }}
                  onMouseUp={(event) => {
                    event.stopPropagation();
                    if (event.isDragging && selectionDragged(renderer)) {
                      return;
                    }
                    onSelectTab(section);
                  }}
                >
                  <text>
                    <span fg={active ? theme.accent : theme.muted}>{active ? "▌ " : "  "}</span>
                    <span fg={active ? theme.text : theme.muted}>
                      {padText(sectionTitle(section), NAV_WIDTH - GUTTER - 1 - NAV_TRAIL)}
                    </span>
                    {/* The shortcut IS the advertisement — see shownHints. */}
                    <span fg={theme.muted}>{position + 1}</span>
                    <span>{" ".repeat(NAV_TRAIL)}</span>
                  </text>
                </box>
              );
            })}
            <box style={{ flexGrow: 1 }} />
            {/* Reachable from EVERY section, so it sits under the section list
                rather than inside one — navigation and actions stay separate. */}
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
                <span>{" ".repeat(GUTTER)}</span>
                <span fg={theme.accent}>e</span>
                <span fg={theme.muted}> edit config</span>
              </text>
            </box>
          </box>
          {/* A painted rule, not `│` glyphs: `theme.border` is a 0.18 blend
              and `surface` a 0.16 one, so a drawn line is invisible against
              the modal body. One rung up the elevation ladder reads as the
              soft divider it is meant to be. */}
          <box style={{ width: 1, backgroundColor: theme.surfaceAlt }} />
          <box style={{ flexGrow: 1, flexDirection: "column" }}>
            <text>
              <span>{" ".repeat(GUTTER)}</span>
              <span fg={theme.accent}>{sectionTitle(tab)}</span>
            </text>
            <text> </text>
            {body}
          </box>
        </box>
      ) : (
        <>
          <box style={{ width: "100%", height: 1, flexDirection: "row" }}>
            <text>
              <span>{" ".repeat(GUTTER)}</span>
              <span fg={theme.accent}>{padText("Settings", Math.max(1, bodyWidth - 13))}</span>
            </text>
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
          {body}
        </>
      )}
    </ModalFrame>
  );
}
