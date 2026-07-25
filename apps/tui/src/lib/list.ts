/** Clamp a selection/cursor index into [0, length-1]; 0 for empty lists. */
export function clampIndex(index: number, length: number) {
  if (length <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(index, length - 1));
}
