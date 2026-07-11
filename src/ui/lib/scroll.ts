import type { ScrollBoxRenderable } from "@opentui/core";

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
