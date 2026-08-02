import type { SidebarSide } from "../../core/config";

export interface SidebarBounds {
  terminalWidth: number;
  side: SidebarSide;
  /** Chrome floor in COLUMNS — the render applies it whatever the fraction
   *  says, so a drag below it would leave the divider behind the pointer. */
  minColumns: number;
  /** The fraction bounds the config loader accepts. */
  minFraction: number;
  maxFraction: number;
}

/**
 * The sidebar width fraction that puts the divider at column `x`, or null when
 * the terminal is too narrow to hold both fraction bounds.
 *
 * The fraction lands on the MIDDLE of the column's band, not its lower edge:
 * the render recovers columns as `floor(terminalWidth * fraction)`, and
 * `columns / terminalWidth` can multiply back a hair LOW under binary rounding
 * (170 × (49/170) = 48.999…), which drops the divider a column behind the
 * pointer — and reloads a column short next launch. Round-tripping is asserted
 * over every width/column pair in sidebarResize.test.ts.
 */
export function sidebarFractionAt(x: number, bounds: SidebarBounds): number | null {
  const { terminalWidth, side, minColumns, minFraction, maxFraction } = bounds;
  // Mirrored layouts put the sidebar's columns above the divider, not below.
  const columns = side === "right" ? terminalWidth - x - 1 : x;
  const min = Math.max(minColumns, Math.ceil(terminalWidth * minFraction));
  const max = Math.floor(terminalWidth * maxFraction);
  if (min > max) {
    return null;
  }
  const clamped = Math.min(Math.max(columns, min), max);
  // The cap keeps the midpoint inside the loader's range; it still recovers
  // `max`, because floor(width × maxFraction) is where max came from.
  return Math.min((clamped + 0.5) / terminalWidth, maxFraction);
}
