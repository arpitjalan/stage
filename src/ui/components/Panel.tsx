import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, useEffect, useRef, type ReactNode } from "react";
import { fitText, padText } from "../../lib/text";
import { scrollRowIntoView } from "../lib/scroll";
import type { StageTheme } from "../theme";

/**
 * One side-column panel with hunk's flat chrome: a thin top border and a one-line
 * title row that lights up in the accent color while the panel owns focus.
 */
export function Panel({
  children,
  focused,
  hotkey,
  position,
  theme,
  title,
  width,
  height,
  flexGrow,
  onFocus,
}: {
  children: ReactNode;
  focused: boolean;
  hotkey: string;
  /** "current/total" marker rendered right-aligned while the panel is focused. */
  position?: string;
  theme: StageTheme;
  title: string;
  width: number;
  height?: number;
  flexGrow?: number;
  onFocus: () => void;
}) {
  const textWidth = Math.max(1, width - 2);
  const positionText = focused && position ? position : "";
  const titleWidth = Math.max(1, textWidth - positionText.length - (positionText ? 1 : 0));

  return (
    <box
      style={{
        width: "100%",
        ...(height !== undefined ? { height } : {}),
        ...(flexGrow !== undefined ? { flexGrow, flexBasis: 0, minHeight: 3 } : {}),
        border: ["top"],
        borderColor: focused ? theme.accent : theme.border,
        backgroundColor: theme.panel,
        flexDirection: "column",
      }}
      onMouseDown={onFocus}
    >
      <box style={{ width: "100%", height: 1, paddingLeft: 1, flexDirection: "row" }}>
        <text fg={focused ? theme.accent : theme.muted}>
          {padText(`[${hotkey}] ${title}`, titleWidth)}
        </text>
        {positionText ? <text fg={theme.muted}>{` ${positionText}`}</text> : null}
      </box>
      {children}
    </box>
  );
}

/**
 * A keyboard-driven selectable list inside an OpenTUI scrollbox. The list itself is
 * presentation-only: the parent owns the selected index and moves it on key events,
 * and this component keeps the selected row visible (hunk's sidebar pattern).
 */
export function SelectableList<T>({
  items,
  selectedIndex,
  focused,
  theme,
  renderItem,
  itemKey,
  onSelect,
}: {
  items: T[];
  selectedIndex: number;
  focused: boolean;
  theme: StageTheme;
  renderItem: (item: T, selected: boolean, index: number) => ReactNode;
  itemKey: (item: T, index: number) => string;
  onSelect: (index: number) => void;
}) {
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);

  useEffect(() => {
    const scrollBox = scrollRef.current;
    if (!scrollBox || selectedIndex < 0) {
      return;
    }
    scrollRowIntoView(scrollBox, selectedIndex);
  }, [selectedIndex, items.length]);

  return (
    <scrollbox
      ref={scrollRef}
      width="100%"
      style={{ flexGrow: 1, flexBasis: 0 }}
      focused={false}
      scrollY={true}
      viewportCulling={true}
      rootOptions={{ backgroundColor: theme.panel }}
      wrapperOptions={{ backgroundColor: theme.panel }}
      viewportOptions={{ backgroundColor: theme.panel }}
      contentOptions={{ backgroundColor: theme.panel }}
      verticalScrollbarOptions={{ visible: false }}
      horizontalScrollbarOptions={{ visible: false }}
    >
      <box style={{ width: "100%", flexDirection: "column" }}>
        {items.map((item, index) => (
          <ListRow
            key={itemKey(item, index)}
            item={item}
            index={index}
            selected={index === selectedIndex}
            focused={focused}
            theme={theme}
            renderItem={
              renderItem as (item: unknown, selected: boolean, index: number) => ReactNode
            }
            onSelect={onSelect}
          />
        ))}
      </box>
    </scrollbox>
  );
}

/**
 * One list row, memoized so moving the selection reconciles only the two rows
 * whose `selected` flag flipped instead of rebuilding hundreds of row trees on
 * every keystroke. Effective only while the parent passes a stable renderItem
 * (the panels wrap theirs in useCallback).
 */
const ListRow = memo(function ListRow({
  item,
  index,
  selected,
  focused,
  theme,
  renderItem,
  onSelect,
}: {
  item: unknown;
  index: number;
  selected: boolean;
  focused: boolean;
  theme: StageTheme;
  renderItem: (item: unknown, selected: boolean, index: number) => ReactNode;
  onSelect: (index: number) => void;
}) {
  return (
    <box
      style={{
        width: "100%",
        height: 1,
        flexDirection: "row",
        backgroundColor: selected ? theme.panelAlt : theme.panel,
      }}
      onMouseUp={() => onSelect(index)}
    >
      <box
        style={{
          width: 1,
          height: 1,
          backgroundColor: selected ? (focused ? theme.accent : theme.border) : theme.panel,
        }}
      />
      {renderItem(item, selected, index)}
    </box>
  );
});

/** Muted one-line placeholder for empty or loading panels. */
export function PanelMessage({
  text,
  theme,
  width,
}: {
  text: string;
  theme: StageTheme;
  width: number;
}) {
  return (
    <box style={{ width: "100%", height: 1, paddingLeft: 2 }}>
      <text fg={theme.muted}>{fitText(text, Math.max(1, width - 3))}</text>
    </box>
  );
}
