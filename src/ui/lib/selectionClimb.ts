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
  target.updateSelection = (renderable, x, y, options) => {
    original(renderable, x, y, options);
    // One extra call per remaining level; the guard bounds a pathological
    // tree (climbing past the root is impossible — isWithinContainer(root)
    // is true for every mounted renderable).
    for (let level = 0; level < 12; level += 1) {
      const containers = target.selectionContainers;
      const top = containers?.[containers.length - 1];
      if (!renderable || !top || target.isWithinContainer?.(renderable, top)) {
        return;
      }
      original(renderable, x, y, options);
    }
  };
}
