import type { ScrollBoxRenderable } from "@opentui/core";
import { useEffect, type RefObject } from "react";
import type { StageTheme } from "../theme";

/** Keep a [top, top+height) cell span visible (wrapped rows are taller than 1). */
function scrollSpanIntoView(scrollBox: ScrollBoxRenderable, top: number, height: number) {
  const viewportHeight = Math.max(1, scrollBox.viewport.height);
  if (top < scrollBox.scrollTop) {
    scrollBox.scrollTo(top);
  } else if (top + height > scrollBox.scrollTop + viewportHeight) {
    scrollBox.scrollTo(Math.max(0, top + height - viewportHeight));
  }
}

/**
 * Effect form of scrollSpanIntoView: follow a cursor/selection row as it moves.
 * `contentVersion` re-clamps when the list changes shape under a stable row
 * (the sidebar lists pass items.length); `height` spans wrapped rows.
 */
export function useScrollRowIntoView(
  scrollRef: RefObject<ScrollBoxRenderable | null>,
  row: number,
  options: { enabled?: boolean; contentVersion?: unknown; height?: number } = {},
) {
  const { enabled = true, contentVersion, height = 1 } = options;
  useEffect(() => {
    const scrollBox = scrollRef.current;
    if (!enabled || !scrollBox || row < 0) {
      return;
    }
    scrollSpanIntoView(scrollBox, row, height);
    // Content that GREW in this same commit is not measured yet, so scrollTo
    // clamps against the OLD height and the new rows stay below the fold with
    // nothing left to re-trigger the follow. The inline review composer is the
    // case that exposed it: opening one on the last line of a long diff left a
    // focused textarea off-screen. Re-assert once on the next frame, when
    // layout has run; scrollSpanIntoView is idempotent, so a scroll that
    // already landed does nothing here.
    const settled = setTimeout(() => {
      const live = scrollRef.current;
      if (live) {
        scrollSpanIntoView(live, row, height);
      }
    }, 0);
    return () => clearTimeout(settled);
  }, [row, height, enabled, contentVersion, scrollRef]);
}

/**
 * The chrome every stage scrollbox shares: never focusABLE (the app's keymap
 * drives scrolling), one background on all four layers, scrollbars hidden.
 *
 * A scrollbox inside a MODAL must pass `theme.surface`: `panel` is a darker
 * rung of the elevation ladder and is cleared entirely under
 * transparentBackground, so the default would cut a see-through well into an
 * opaque overlay.
 */
export function scrollboxChrome(theme: StageTheme, background: string = theme.panel) {
  return {
    // `focused: false` alone is only the initial state — ScrollBox defaults
    // to focusable, and a focused scrollbox's own keypress listener maps
    // j/k/arrows to viewport/5 jumps behind the app's keyboard dispatch.
    // The renderer's click-to-focus is also off globally (autoFocus,
    // main.tsx); this pins the invariant per-box for any other focus() path.
    focusable: false,
    focused: false,
    scrollY: true,
    rootOptions: { backgroundColor: background },
    wrapperOptions: { backgroundColor: background },
    viewportOptions: { backgroundColor: background },
    contentOptions: { backgroundColor: background },
    verticalScrollbarOptions: { visible: false },
    horizontalScrollbarOptions: { visible: false },
  } as const;
}
