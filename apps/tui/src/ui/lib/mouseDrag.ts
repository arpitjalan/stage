// "Was that mouse-up a click, or the end of a selection drag?" — the
// dispatch flag alone cannot say: a mouse-DOWN over any selectable text
// starts a zero-width selection whose isDragging is true, so every click's
// up arrives flagged. The renderer's current selection is still live when
// the up dispatches (finishSelection runs after), so anchor≠focus is the
// truth: the pointer moved, the user was selecting, the up is not a click.

interface SelectionPoint {
  x: number;
  y: number;
}

interface SelectionReader {
  getSelection(): { anchor: SelectionPoint; focus: SelectionPoint } | null;
}

/** True when a mouse-up ends a real selection drag (pointer moved). Callers
 *  gate on `event.isDragging && selectionDragged(renderer)` — the flag alone
 *  is also true for plain clicks on selectable text. */
export function selectionDragged(renderer: SelectionReader) {
  const selection = renderer.getSelection();
  return (
    selection !== null &&
    (selection.anchor.x !== selection.focus.x || selection.anchor.y !== selection.focus.y)
  );
}

// The sidebar divider's drag is tracked by the shell (App.tsx), so the panes
// underneath see the whole gesture — and its mouse-up reaches TWO of them: the
// captured pane, then, in the same dispatch pass once the capture is released,
// the row under the release point, which would read it as a click. Click
// handlers ask here instead of learning about the divider.
let resizing = false;

/** A divider drag has started; clicks are suppressed until it ends. */
export function beginPaneResize() {
  resizing = true;
}

/** Ends the gesture one microtask late: the shell's handler runs while the
 *  same mouse-up is still being dispatched and the row's handler is behind it,
 *  so every listener of THAT up must still see the resize. */
export function endPaneResize() {
  queueMicrotask(() => {
    resizing = false;
  });
}

/** True while a divider drag owns the pointer — see {@link beginPaneResize}. */
export function paneResizing() {
  return resizing;
}

/** True when `renderable` sits inside `ancestor`'s subtree — the ownership
 *  test for a finished selection (its renderables live in the pane the drag
 *  started in; coordinates cannot make that call because auto-scroll
 *  content-tracks the selection anchor off the pane rect). */
export function descendsFrom(renderable: unknown, ancestor: object): boolean {
  let current = renderable as { parent?: unknown } | null | undefined;
  while (current) {
    if (current === ancestor) {
      return true;
    }
    current = current.parent as { parent?: unknown } | null | undefined;
  }
  return false;
}
