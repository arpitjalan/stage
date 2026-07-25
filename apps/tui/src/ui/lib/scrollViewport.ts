import type { ScrollBoxRenderable } from "@opentui/core";
import { useEffect, useState, type RefObject } from "react";

export interface ScrollViewport {
  top: number;
  height: number;
}

const VIEWPORT_READ_COALESCE_MS = 16;

/**
 * Mirror an imperative OpenTUI scrollbox's viewport into React state so row
 * windowing can slice against the live scroll position (keyboard, wheel, and
 * scrollbar drags all funnel through the same scrollbox).
 *
 * Ported from hunk's DiffPane: OpenTUI emits `change` synchronously from
 * inside its own slider sync, and other layout effects scroll the box from
 * React's commit phase — calling setState straight from the listener can
 * run inside a commit and amplify into a max-update-depth loop. Coalesce
 * listener events into one timer-deferred read per frame instead.
 */
export function useScrollViewport(
  scrollRef: RefObject<ScrollBoxRenderable | null>,
  /** Re-subscribe when the scrollbox identity may have changed (remounts). */
  contentKey: unknown,
  /** Re-subscribe + re-read when the box's SIZE may have changed without the
   *  content changing (a variable-height pane footer growing or shrinking).
   *  Deliberately NOT part of the scroll-top reset below: a size change leaves
   *  the reader where they were, and zeroing the mirrored top would window one
   *  blank frame against a scrollbox that never moved. */
  resizeKey?: unknown,
): ScrollViewport {
  const [viewport, setViewport] = useState<ScrollViewport>({ top: 0, height: 0 });
  const [lastContentKey, setLastContentKey] = useState(contentKey);

  // Content switched: the old scroll top is meaningless for the new content
  // and the caller's scrollTo(0) reset is a passive effect — windowing
  // against the stale top would paint one blank (all-spacer) frame first.
  // Resetting DURING render re-renders before anything commits. Height is
  // kept: the box itself hasn't changed size.
  if (lastContentKey !== contentKey) {
    setLastContentKey(contentKey);
    setViewport((current) => (current.top === 0 ? current : { top: 0, height: current.height }));
  }

  useEffect(() => {
    const scrollBox = scrollRef.current;
    if (!scrollBox) {
      return;
    }

    let cancelled = false;
    let scheduled = false;
    let scheduledRead: ReturnType<typeof setTimeout> | null = null;

    const readViewport = () => {
      const top = scrollBox.scrollTop ?? 0;
      const height = scrollBox.viewport.height ?? 0;
      setViewport((current) =>
        current.top === top && current.height === height ? current : { top, height },
      );
    };

    const handleChange = () => {
      if (scheduled) {
        return;
      }
      scheduled = true;
      scheduledRead = setTimeout(() => {
        scheduledRead = null;
        if (cancelled) {
          scheduled = false;
          return;
        }
        try {
          readViewport();
        } finally {
          scheduled = false;
        }
      }, VIEWPORT_READ_COALESCE_MS);
    };

    readViewport();
    scrollBox.verticalScrollBar.on("change", handleChange);
    scrollBox.viewport.on("layout-changed", handleChange);
    scrollBox.viewport.on("resized", handleChange);
    // The event-name trap: "layout-changed"/"resized" are emitted by the ROOT
    // renderable only (@opentui/core LayoutEvents). A CHILD renderable — which
    // the viewport is — emits plain "resize" from onResize. Without this
    // listener a pane footer that grows or shrinks changes the scrollbox height
    // with no re-read, and the row windowing keeps slicing against the old
    // height (a blank tail after the footer is dismissed).
    scrollBox.viewport.on("resize", handleChange);

    return () => {
      cancelled = true;
      if (scheduledRead) {
        clearTimeout(scheduledRead);
      }
      scrollBox.verticalScrollBar.off("change", handleChange);
      scrollBox.viewport.off("layout-changed", handleChange);
      scrollBox.viewport.off("resized", handleChange);
      scrollBox.viewport.off("resize", handleChange);
    };
  }, [scrollRef, contentKey, resizeKey]);

  return viewport;
}
