import { ScrollBoxRenderable } from "@opentui/core";

// Workaround for an @opentui/core selection-walk limitation: the renderer
// expands its selection-container stack ONE ancestor level per drag event
// (updateSelection pushes a single parent when the hovered renderable sits
// outside the current container). Terminals emit roughly one motion event
// per cell crossed, which usually climbs fast enough — but a fast flick (or
// any sparse motion stream) moves several rows in one event, leaving the
// container stuck inside the anchor row's subtree: the selection then
// silently covers ONE row no matter where the drag ended (PTY-caught with a
// three-event drag; a dense replay of the same gesture selected all rows).
// Wrapping updateSelection finishes the climb within the event that needed
// it. A monkeypatch by necessity — the climb is renderer-internal state with
// no public seam; drop this on an @opentui/core upgrade that loops the climb.

interface SelectionRenderer {
  updateSelection?: (renderable: unknown, x: number, y: number, options?: unknown) => void;
  isWithinContainer?: (renderable: unknown, container: unknown) => boolean;
  selectionContainers?: unknown[];
  notifySelectablesOfSelectionChange?: () => void;
}

const PATCHED = new WeakSet<object>();

export function patchSelectionContainerClimb(renderer: object) {
  if (PATCHED.has(renderer)) {
    return;
  }
  const target = renderer as SelectionRenderer;
  const original = target.updateSelection?.bind(renderer);
  if (!original || !target.isWithinContainer) {
    return; // renderer internals moved — the patch degrades to upstream behavior
  }
  PATCHED.add(renderer);
  // Confinement: a selection whose origin sits inside a SCROLLBOX never
  // grows past it. Every stage pane is a scrollbox, so a drag that
  // auto-scrolls past the pane edge (pointer over the sidebar/footer) keeps
  // selecting the pane's rows instead of leaking into neighboring panes'
  // text — cross-pane selections are never meaningful text here. (Origins
  // OUTSIDE any scrollbox — footer text, modal chrome — keep the upstream
  // root climb; rare, and the App-side ownership walk rejects them.)
  // Truncating runs AFTER the upstream call (whose one-level climb may
  // have both pushed past the boundary AND walked/painted with that
  // over-pushed container), so a truncation re-notifies: without it, a
  // sustained auto-scroll flashes chrome outside the pane as selected
  // between drag ticks (review-caught; finishSelection's own re-notify
  // already kept the COPY correct). Returns true when the stack is capped
  // at a boundary (stop climbing).
  const confineToScrollbox = () => {
    const containers = target.selectionContainers;
    if (!containers || containers.length === 0) {
      return false;
    }
    const boundary = containers.findIndex((container) => container instanceof ScrollBoxRenderable);
    if (boundary === -1) {
      return false;
    }
    if (containers.length > boundary + 1) {
      containers.length = boundary + 1;
      target.notifySelectablesOfSelectionChange?.();
    }
    return true;
  };
  target.updateSelection = (renderable, x, y, options) => {
    original(renderable, x, y, options);
    // One extra call per remaining level; the guard bounds a pathological
    // tree (climbing past the root is impossible — isWithinContainer(root)
    // is true for every mounted renderable).
    for (let level = 0; level < 12; level += 1) {
      if (confineToScrollbox()) {
        return;
      }
      const containers = target.selectionContainers;
      const top = containers?.[containers.length - 1];
      if (!renderable || !top || target.isWithinContainer?.(renderable, top)) {
        return;
      }
      original(renderable, x, y, options);
    }
    confineToScrollbox();
  };
}
