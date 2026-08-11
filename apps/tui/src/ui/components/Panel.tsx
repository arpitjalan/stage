import type { ScrollBoxRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { memo, useRef, type ReactNode, type RefObject } from "react";
import { clampIndex } from "../../lib/list";
import { fitText, padText } from "../../lib/text";
import { resolveListWindows } from "../lib/listWindow";
import { paneResizing, selectionDragged } from "../lib/mouseDrag";
import { scrollboxChrome, useScrollRowIntoView } from "../lib/scroll";
import { useScrollViewport } from "../lib/scrollViewport";
import type { StageTheme } from "../theme";

// Matches staging's overscan: enough slack that the 16ms-coalesced viewport
// mirror never trails a wheel flick into visible blank rows.
const LIST_OVERSCAN_ROWS = 40;

/**
 * One side-column panel with hunk's flat chrome: a thin top border and a one-line
 * title row that lights up in the accent color while the panel owns focus.
 */
export function Panel({
  children,
  focused,
  hotkey,
  position,
  tabs,
  theme,
  title,
  width,
  height,
  flexGrow,
  onFocus,
  onSelectTab,
}: {
  children: ReactNode;
  focused: boolean;
  /** Jump-key badge; null (jump key unbound for this position) omits it. */
  hotkey: string | null;
  /** "current/total" marker rendered right-aligned while the panel is focused. */
  position?: string;
  /** Tabs sharing this slot; the active one replaces the plain title. */
  tabs?: Array<{ title: string; active: boolean }>;
  /** Click a tab title to switch to it (]/[ is the keyboard's way). */
  onSelectTab?: (index: number) => void;
  theme: StageTheme;
  title: string;
  width: number;
  height?: number;
  flexGrow?: number;
  onFocus: () => void;
}) {
  const renderer = useRenderer();
  const textWidth = Math.max(1, width - 2);
  const positionText = focused && position ? position : "";
  const titleWidth = Math.max(1, textWidth - positionText.length - (positionText ? 1 : 0));
  // A strip wider than the row must never clip the ACTIVE tab off the right
  // edge (the header would lie about what the list shows) — INACTIVE titles
  // shrink to an even share of what remains beside the full active title.
  const tabPrefixWidth = hotkey === null ? 0 : hotkey.length + 3;
  const fittedTabs = (() => {
    if (!tabs) {
      return tabs;
    }
    const rawWidth =
      tabPrefixWidth +
      tabs.reduce((total, tab, index) => total + tab.title.length + (index === 0 ? 0 : 1), 0);
    if (rawWidth <= titleWidth) {
      return tabs;
    }
    const activeWidth = tabs.find((tab) => tab.active)?.title.length ?? 0;
    const inactiveCount = Math.max(1, tabs.length - 1);
    const share = Math.max(
      2,
      Math.floor((titleWidth - tabPrefixWidth - (tabs.length - 1) - activeWidth) / inactiveCount),
    );
    return tabs.map((tab) => (tab.active ? tab : { ...tab, title: fitText(tab.title, share) }));
  })();
  // What the tab row occupies: "[N] " plus the titles and their single gaps.
  const tabsWidth = fittedTabs
    ? tabPrefixWidth +
      fittedTabs.reduce((total, tab, index) => total + tab.title.length + (index === 0 ? 0 : 1), 0)
    : 0;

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
      // Focus on the RELEASE, not the press. A press that focuses re-lays the
      // sidebar out whenever the focused panel is expanded (Sidebar's growOf),
      // which moves every panel below the shrinking one out from under the
      // pointer — the release then lands on a different renderable, and the
      // ROW's click gate reads the shifted selection as a drag and swallows
      // the click. Nothing may relayout between a press and its release.
      // The gate is the rows' own (see ListRow): a text-selection drag or a
      // divider release that ends over this panel must not retarget focus.
      onMouseUp={(event) => {
        if (paneResizing() || (event.isDragging && selectionDragged(renderer))) {
          return;
        }
        onFocus();
      }}
    >
      <box style={{ width: "100%", height: 1, paddingLeft: 1, flexDirection: "row" }}>
        {fittedTabs ? (
          // The tabs ARE the title: the badge addresses the slot, and the active
          // tab is the one lit, so the row still reads as "what am I looking at".
          // The trailing pad keeps the position marker right-aligned with every
          // other panel's — the spans cannot be padded as one string.
          // One box per tab, so each title is its own click target. The hit
          // regions come from the FITTED titles, which is what is drawn, so a
          // narrowed strip cannot leave them pointing at the wrong tab.
          <>
            {hotkey === null ? null : (
              <text fg={focused ? theme.accent : theme.muted}>{`[${hotkey}] `}</text>
            )}
            {fittedTabs.map((tab, index) => (
              // Keyed by slot position: fitting can shorten two titles alike.
              <box
                key={index}
                style={{ height: 1, flexDirection: "row" }}
                onMouseDown={(event) => {
                  if (!onSelectTab) {
                    return;
                  }
                  // The panel box below would otherwise ALSO focus this slot's
                  // current tab, landing focus on a panel the click just
                  // replaced.
                  event.stopPropagation();
                  onSelectTab(index);
                }}
              >
                <text fg={tab.active ? (focused ? theme.accent : theme.text) : theme.muted}>
                  {index === 0 ? tab.title : ` ${tab.title}`}
                </text>
              </box>
            ))}
            <text>{" ".repeat(Math.max(0, titleWidth - tabsWidth))}</text>
          </>
        ) : (
          <text fg={focused ? theme.accent : theme.muted}>
            {padText(hotkey === null ? title : `[${hotkey}] ${title}`, titleWidth)}
          </text>
        )}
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
  range,
  windowed = false,
  sizeKey,
  scrollRef: externalScrollRef,
}: {
  items: T[];
  selectedIndex: number;
  focused: boolean;
  theme: StageTheme;
  renderItem: (item: T, selected: boolean, index: number) => ReactNode;
  itemKey: (item: T, index: number) => string;
  onSelect: (index: number) => void;
  /** Range-select span (inclusive); rows inside render selected-style. */
  range?: { start: number; end: number } | null;
  /** Mount only viewport∪cursor windows (PANEL_DEFS.windowed — the explorer).
   *  Static per panel: the subtrees differ, so a runtime flip would remount. */
  windowed?: boolean;
  /** Anything that changes when this box's HEIGHT changes without its content
   *  changing (SidePanels passes the effective flexGrow). The follow below keys
   *  off content alone, so a panel that SHRINKS under a deep cursor — the
   *  focused panel's expansion collapsing when focus leaves — strands it below
   *  the fold with nothing left to re-trigger the scroll. The windowed body
   *  needs no such key: its viewport mirror listens for the box's own resize. */
  sizeKey?: unknown;
  /** The list panels pass their own, so lib/panelViewport can register it and
   *  paging can read the visible row count. Omitted = Panel owns one. */
  scrollRef?: RefObject<ScrollBoxRenderable | null>;
}) {
  const ownScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const scrollRef = externalScrollRef ?? ownScrollRef;
  // A STRING, not a tuple: effect deps compare by identity, so a fresh array
  // every render would re-run the follow on every render.
  useScrollRowIntoView(scrollRef, selectedIndex, {
    contentVersion: `${items.length}/${String(sizeKey)}`,
  });

  return (
    <scrollbox
      ref={scrollRef}
      width="100%"
      style={{ flexGrow: 1, flexBasis: 0 }}
      viewportCulling={true}
      {...scrollboxChrome(theme)}
    >
      <box style={{ width: "100%", flexDirection: "column" }}>
        {windowed ? (
          // Separate component so only windowed panels pay the viewport
          // mirror's subscribe-and-rerender cost (and only this subtree
          // re-renders as the mirror moves).
          <WindowedRows
            scrollRef={scrollRef}
            items={items}
            selectedIndex={selectedIndex}
            focused={focused}
            theme={theme}
            renderItem={renderItem}
            itemKey={itemKey}
            onSelect={onSelect}
            range={range}
          />
        ) : (
          items.map((item, index) => (
            <ListRow
              key={itemKey(item, index)}
              item={item}
              index={index}
              selected={index === selectedIndex}
              // A primitive per row (not the range object): only rows whose
              // membership flips re-render when the span moves.
              inRange={range != null && index >= range.start && index <= range.end}
              focused={focused}
              theme={theme}
              renderItem={renderItem}
              onSelect={onSelect}
            />
          ))
        )}
      </box>
    </scrollbox>
  );
}

/**
 * The windowed body: [spacer][rows][spacer][rows][spacer], flat — every gap
 * height comes from the same row-index geometry the scrollbox scrolls
 * against, so total content height (and mouse row positions) match the
 * unwindowed list exactly. Rows stay TOP-LEVEL siblings keyed by item
 * identity (unlike staging's per-window boxes): a one-row scroll step
 * reconciles as one unmount + one mount instead of remounting the window.
 */
function WindowedRows<T>({
  scrollRef,
  items,
  selectedIndex,
  focused,
  theme,
  renderItem,
  itemKey,
  onSelect,
  range,
}: {
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  items: T[];
  selectedIndex: number;
  focused: boolean;
  theme: StageTheme;
  renderItem: (item: T, selected: boolean, index: number) => ReactNode;
  itemKey: (item: T, index: number) => string;
  onSelect: (index: number) => void;
  range?: { start: number; end: number } | null;
}) {
  // Constant content key: unlike a diff pane, list content changing under a
  // held scroll position is NORMAL (refreshes, expands) — the scrollbox keeps
  // its own scrollTop and selection restore re-clamps, so the mirror must
  // never be forcibly reset to 0. Remounts (empty→populated) resubscribe via
  // the component lifecycle instead. A panel that changes HEIGHT needs no key
  // here either — the subscription below covers the box's own resize.
  const viewport = useScrollViewport(scrollRef, "list");
  // Before the first real viewport read, assume a generous height rather
  // than windowing a possibly-huge list down to nothing (staging's rule).
  const viewportHeight = viewport.height > 0 ? viewport.height : 200;
  const { segments, trailingGap } = resolveListWindows({
    rowCount: items.length,
    viewportTop: viewport.top,
    viewportHeight,
    // Clamped like StagingPane's safeCursor (review-caught): selection
    // re-clamps in a post-commit effect, so the render where a shrink
    // (filter, collapse) drops the list below a deep-scrolled cursor sees a
    // stale out-of-range index — unclamped, BOTH windows clamp empty and the
    // panel paints one all-spacer blank frame.
    cursor: clampIndex(selectedIndex, items.length),
    overscan: LIST_OVERSCAN_ROWS,
  });

  const children: ReactNode[] = [];
  segments.forEach((segment, segmentIndex) => {
    if (segment.gapBefore > 0) {
      children.push(
        <box key={`gap:${segmentIndex}`} style={{ width: "100%", height: segment.gapBefore }} />,
      );
    }
    for (let index = segment.start; index < segment.end; index += 1) {
      const item = items[index]!;
      children.push(
        <ListRow
          key={itemKey(item, index)}
          item={item}
          index={index}
          selected={index === selectedIndex}
          // See the unwindowed branch: a primitive per row.
          inRange={range != null && index >= range.start && index <= range.end}
          focused={focused}
          theme={theme}
          renderItem={renderItem}
          onSelect={onSelect}
        />,
      );
    }
  });
  if (trailingGap > 0) {
    children.push(<box key="gap:tail" style={{ width: "100%", height: trailingGap }} />);
  }
  return <>{children}</>;
}

/**
 * One list row, memoized so moving the selection reconciles only the two rows
 * whose `selected` flag flipped instead of rebuilding hundreds of row trees on
 * every keystroke. Effective only while the parent passes a stable renderItem
 * (the panels wrap theirs in useCallback). Owns the row shell — the 1-cell
 * selection marker, padding, and selected background — so renderItem returns
 * content only.
 */
function ListRowComponent<T>({
  item,
  index,
  selected,
  inRange = false,
  focused,
  theme,
  renderItem,
  onSelect,
}: {
  item: T;
  index: number;
  selected: boolean;
  /** Inside an active range-select span (the cursor row is also `selected`). */
  inRange?: boolean;
  focused: boolean;
  theme: StageTheme;
  renderItem: (item: T, selected: boolean, index: number) => ReactNode;
  onSelect: (index: number) => void;
}) {
  const renderer = useRenderer();
  return (
    <box
      style={{
        width: "100%",
        height: 1,
        flexDirection: "row",
        // Range rows share the selected background; the cursor row keeps its
        // brighter marker cell, so the cursor stays findable inside the span.
        backgroundColor: selected || inRange ? theme.panelAlt : theme.panel,
      }}
      // A drag-END is not a click: releasing a text selection over a row
      // must not retarget the panel (the selection-copy feature makes
      // drags routine), and neither must the release that sizes the sidebar
      // — it lands on a row whenever the divider moved left. isDragging
      // alone is true for plain clicks on selectable text — see mouseDrag.ts.
      onMouseUp={(event) => {
        if (paneResizing() || (event.isDragging && selectionDragged(renderer))) {
          return;
        }
        onSelect(index);
      }}
    >
      <box
        style={{
          width: 1,
          height: 1,
          backgroundColor: selected
            ? focused
              ? theme.accent
              : theme.border
            : inRange
              ? theme.border
              : theme.panel,
        }}
      />
      <box style={{ flexGrow: 1, height: 1, paddingLeft: 1, flexDirection: "row" }}>
        {renderItem(item, selected, index)}
      </box>
    </box>
  );
}

const ListRow = memo(ListRowComponent) as typeof ListRowComponent;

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
