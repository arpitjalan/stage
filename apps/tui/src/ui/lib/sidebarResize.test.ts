import { expect, test } from "bun:test";
import { SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN } from "../../core/config";
import { sidebarFractionAt, type SidebarBounds } from "./sidebarResize";

/** The App's chrome floor (SIDEBAR_MIN_COLUMNS), passed in like the shell does. */
const MIN_COLUMNS = 30;

const bounds = (terminalWidth: number, side: "left" | "right" = "left"): SidebarBounds => ({
  terminalWidth,
  side,
  minColumns: MIN_COLUMNS,
  minFraction: SIDEBAR_WIDTH_MIN,
  maxFraction: SIDEBAR_WIDTH_MAX,
});

/** What the render makes of a stored fraction (App.tsx's width formula). */
const renderedColumns = (fraction: number, terminalWidth: number) =>
  Math.max(MIN_COLUMNS, Math.floor(terminalWidth * fraction));

test("every reachable column round-trips through the stored fraction", () => {
  // The whole point of the midpoint: a fraction that renders one column short
  // leaves the divider behind the pointer AND reloads wrong next launch.
  for (let width = 70; width <= 400; width += 1) {
    const min = Math.max(MIN_COLUMNS, Math.ceil(width * SIDEBAR_WIDTH_MIN));
    const max = Math.floor(width * SIDEBAR_WIDTH_MAX);
    for (let columns = min; columns <= max; columns += 1) {
      const fraction = sidebarFractionAt(columns, bounds(width));
      expect(fraction).not.toBeNull();
      expect(renderedColumns(fraction!, width)).toBe(columns);
    }
  }
});

test("every stored fraction stays inside the bounds the config loader accepts", () => {
  for (let width = 70; width <= 400; width += 7) {
    for (let x = 0; x < width; x += 1) {
      const fraction = sidebarFractionAt(x, bounds(width));
      expect(fraction).not.toBeNull();
      expect(fraction!).toBeGreaterThanOrEqual(SIDEBAR_WIDTH_MIN);
      expect(fraction!).toBeLessThanOrEqual(SIDEBAR_WIDTH_MAX);
    }
  }
});

test("the pointer is clamped to the chrome floor and the half-terminal cap", () => {
  // 170 wide: 15% is 25.5 columns, so the 30-column floor wins; 50% is 85.
  expect(renderedColumns(sidebarFractionAt(2, bounds(170))!, 170)).toBe(30);
  expect(renderedColumns(sidebarFractionAt(168, bounds(170))!, 170)).toBe(85);
});

test("a right-hand sidebar counts its columns from the other edge", () => {
  // Mirrored, the divider sits BELOW the sidebar's columns: x = 170-63-1.
  expect(renderedColumns(sidebarFractionAt(106, bounds(170, "right"))!, 170)).toBe(63);
  expect(sidebarFractionAt(106, bounds(170, "right"))).toBe(sidebarFractionAt(63, bounds(170)));
});

test("a terminal too narrow to hold both bounds resizes to nothing", () => {
  // Under 60 columns the 30-column floor is already past the 50% cap.
  expect(sidebarFractionAt(20, bounds(59))).toBeNull();
  expect(sidebarFractionAt(30, bounds(60))).not.toBeNull();
});
