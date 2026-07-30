import type { ScrollBoxRenderable } from "@opentui/core";
import type { PanelId } from "../keys";

/**
 * Each list panel's scrollbox, keyed by panel id.
 *
 * Paging (lazygit's `,`/`.`) has to move the cursor by the panel's VISIBLE row
 * count, and only the component knows it: Panel creates its own scrollRef, and
 * App — where dispatch lives — has no handle on a sidebar list the way it does
 * on the main pane's. Threading a ref per panel would touch a dozen call sites
 * for a value nothing renders from.
 *
 * A registry rather than a subscription on purpose: the height is read ONCE per
 * keypress, so nothing needs to re-render when it changes, and non-windowed
 * panels keep paying nothing for the viewport mirror (Panel's own rule).
 */
// The REF, not the box: opentui's reconciler assigns element refs AFTER effects
// run, so registering `ref.current` on mount stored null forever (the effect's
// [id] deps never re-fire). Holding the ref makes every read live — measured,
// not guessed: with the box the page step was always the fallback.
const refs = new Map<PanelId, { current: ScrollBoxRenderable | null }>();

export function registerPanelViewport(
  panel: PanelId,
  ref: { current: ScrollBoxRenderable | null } | null,
): void {
  if (ref) {
    refs.set(panel, ref);
  } else {
    refs.delete(panel);
  }
}

/**
 * Visible rows in that panel, or null when it has never rendered (or a grown
 * mode has unmounted it). Callers decide the fallback — a page is a comfort
 * key, so a missing height must not throw or move the cursor a wild distance.
 */
export function panelViewportRows(panel: PanelId): number | null {
  const height = refs.get(panel)?.current?.viewport.height;
  return typeof height === "number" && height > 0 ? Math.floor(height) : null;
}
