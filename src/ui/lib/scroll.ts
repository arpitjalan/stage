import type { ScrollBoxRenderable } from "@opentui/core";
import { useEffect, type RefObject } from "react";
import type { StageTheme } from "../theme";

/**
 * Keep one 1-cell-high row visible inside a scrollbox — the shared clamp used
 * by the sidebar lists, the staging editor cursor, and the branch-log cursor.
 */
export function scrollRowIntoView(scrollBox: ScrollBoxRenderable, row: number) {
  const viewportHeight = Math.max(1, scrollBox.viewport.height);
  if (row < scrollBox.scrollTop) {
    scrollBox.scrollTo(row);
  } else if (row >= scrollBox.scrollTop + viewportHeight) {
    scrollBox.scrollTo(row - viewportHeight + 1);
  }
}

/**
 * Effect form of scrollRowIntoView: follow a cursor/selection row as it moves.
 * `contentVersion` re-clamps when the list changes shape under a stable row
 * (the sidebar lists pass items.length).
 */
export function useScrollRowIntoView(
  scrollRef: RefObject<ScrollBoxRenderable | null>,
  row: number,
  options: { enabled?: boolean; contentVersion?: unknown } = {},
) {
  const { enabled = true, contentVersion } = options;
  useEffect(() => {
    const scrollBox = scrollRef.current;
    if (!enabled || !scrollBox || row < 0) {
      return;
    }
    scrollRowIntoView(scrollBox, row);
  }, [row, enabled, contentVersion, scrollRef]);
}

/**
 * The chrome every stage scrollbox shares: never focused (the app's keymap
 * drives scrolling), panel background on all four layers, scrollbars hidden.
 */
export function scrollboxChrome(theme: StageTheme) {
  return {
    focused: false,
    scrollY: true,
    rootOptions: { backgroundColor: theme.panel },
    wrapperOptions: { backgroundColor: theme.panel },
    viewportOptions: { backgroundColor: theme.panel },
    contentOptions: { backgroundColor: theme.panel },
    verticalScrollbarOptions: { visible: false },
    horizontalScrollbarOptions: { visible: false },
  } as const;
}
