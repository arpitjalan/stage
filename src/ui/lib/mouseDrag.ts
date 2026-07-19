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
