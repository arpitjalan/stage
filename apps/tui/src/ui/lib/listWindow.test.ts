import { describe, expect, test } from "bun:test";
import { resolveListWindows, type ListWindows } from "./listWindow";

/** The load-bearing invariant: spacers + mounted rows tile [0, rowCount)
 *  exactly — any drift breaks scroll range and mouse row geometry. */
function totalHeight(windows: ListWindows) {
  return (
    windows.segments.reduce((sum, s) => sum + s.gapBefore + (s.end - s.start), 0) +
    windows.trailingGap
  );
}

describe("resolveListWindows", () => {
  test("cursor inside the viewport: one merged segment with exact spacers", () => {
    const windows = resolveListWindows({
      rowCount: 1000,
      viewportTop: 400,
      viewportHeight: 30,
      cursor: 410,
      overscan: 40,
    });
    expect(windows.segments).toEqual([{ start: 360, end: 470, gapBefore: 360 }]);
    expect(windows.trailingGap).toBe(530);
    expect(totalHeight(windows)).toBe(1000);
  });

  test("cursor far below the viewport: two disjoint slices, never the span between", () => {
    const windows = resolveListWindows({
      rowCount: 10_000,
      viewportTop: 0,
      viewportHeight: 30,
      cursor: 9_999,
      overscan: 40,
    });
    expect(windows.segments).toEqual([
      { start: 0, end: 70, gapBefore: 0 },
      { start: 9_959, end: 10_000, gapBefore: 9_889 },
    ]);
    expect(windows.trailingGap).toBe(0);
    // The whole point: mounted rows stay bounded, not cursor-distance-sized.
    expect(windows.segments.reduce((sum, s) => sum + s.end - s.start, 0)).toBeLessThan(200);
    expect(totalHeight(windows)).toBe(10_000);
  });

  test("cursor above the viewport sorts first", () => {
    const windows = resolveListWindows({
      rowCount: 1000,
      viewportTop: 800,
      viewportHeight: 20,
      cursor: 100,
      overscan: 10,
    });
    expect(windows.segments).toEqual([
      { start: 90, end: 111, gapBefore: 90 },
      { start: 790, end: 830, gapBefore: 679 },
    ]);
    expect(totalHeight(windows)).toBe(1000);
  });

  test("overlapping and merely ADJACENT slices merge into one", () => {
    const overlapping = resolveListWindows({
      rowCount: 1000,
      viewportTop: 100,
      viewportHeight: 30,
      cursor: 180,
      overscan: 40,
    });
    expect(overlapping.segments).toHaveLength(1);
    expect(overlapping.segments[0]).toEqual({ start: 60, end: 221, gapBefore: 60 });

    // viewport slice ends (20) exactly where the cursor slice begins (30−10).
    const adjacent = resolveListWindows({
      rowCount: 1000,
      viewportTop: 0,
      viewportHeight: 10,
      cursor: 30,
      overscan: 10,
    });
    expect(adjacent.segments).toEqual([{ start: 0, end: 41, gapBefore: 0 }]);
    expect(totalHeight(adjacent)).toBe(1000);
  });

  test("small lists window to everything — output indistinguishable from unwindowed", () => {
    const windows = resolveListWindows({
      rowCount: 12,
      viewportTop: 0,
      viewportHeight: 30,
      cursor: 5,
      overscan: 40,
    });
    expect(windows.segments).toEqual([{ start: 0, end: 12, gapBefore: 0 }]);
    expect(windows.trailingGap).toBe(0);
  });

  test("fractional scrollTop rounds outward (partially visible edge rows mount)", () => {
    const windows = resolveListWindows({
      rowCount: 1000,
      viewportTop: 10.5,
      viewportHeight: 20,
      cursor: 15,
      overscan: 0,
    });
    expect(windows.segments).toEqual([{ start: 10, end: 31, gapBefore: 10 }]);
  });

  test("empty list", () => {
    expect(
      resolveListWindows({
        rowCount: 0,
        viewportTop: 0,
        viewportHeight: 30,
        cursor: 0,
        overscan: 40,
      }),
    ).toEqual({ segments: [], trailingGap: 0 });
  });

  test("cursor parked past the end while the list shrinks: clamped, no empty segment", () => {
    // Mid-refresh transient — selection restore hasn't re-clamped yet. An
    // out-of-range cursor makes BOTH intervals clamp empty (an all-spacer
    // frame), which is why WindowedRows clamps the cursor before calling
    // (StagingPane's safeCursor rule) — this input is defensive-only there.
    const windows = resolveListWindows({
      rowCount: 50,
      viewportTop: 500,
      viewportHeight: 30,
      cursor: 800,
      overscan: 10,
    });
    // Both intervals clamp into [0, 50]; degenerate ones drop.
    for (const segment of windows.segments) {
      expect(segment.end).toBeGreaterThan(segment.start);
      expect(segment.start).toBeGreaterThanOrEqual(0);
      expect(segment.end).toBeLessThanOrEqual(50);
    }
    expect(totalHeight(windows)).toBe(50);

    // The clamped call WindowedRows actually makes: the tail mounts even
    // while the viewport mirror is still stale-deep.
    const clamped = resolveListWindows({
      rowCount: 50,
      viewportTop: 500,
      viewportHeight: 30,
      cursor: 49,
      overscan: 10,
    });
    expect(clamped.segments.some((s) => s.start <= 49 && 49 < s.end)).toBe(true);
    expect(totalHeight(clamped)).toBe(50);
  });

  test("zero/negative viewport height still mounts the cursor slice", () => {
    const windows = resolveListWindows({
      rowCount: 1000,
      viewportTop: 300,
      viewportHeight: 0,
      cursor: 300,
      overscan: 5,
    });
    const mounted = windows.segments.flatMap((s) =>
      Array.from({ length: s.end - s.start }, (_, i) => s.start + i),
    );
    expect(mounted).toContain(300);
    expect(totalHeight(windows)).toBe(1000);
  });

  test("exhaustive tiling sweep: spacers + rows always tile the full list", () => {
    for (let top = 0; top <= 200; top += 7) {
      for (let cursor = 0; cursor < 200; cursor += 13) {
        const windows = resolveListWindows({
          rowCount: 200,
          viewportTop: top,
          viewportHeight: 24,
          cursor,
          overscan: 8,
        });
        expect(totalHeight(windows)).toBe(200);
        // Segments are ordered and disjoint.
        let previousEnd = -1;
        for (const segment of windows.segments) {
          expect(segment.start).toBeGreaterThanOrEqual(previousEnd);
          expect(segment.end).toBeGreaterThan(segment.start);
          previousEnd = segment.end;
        }
        // The cursor row is always mounted.
        const mounted = windows.segments.some((s) => cursor >= s.start && cursor < s.end);
        expect(mounted).toBe(true);
      }
    }
  });
});

// The WindowedRows clamp contract (Panel.tsx): the resolver does NOT clamp an
// out-of-range cursor itself — a stale post-shrink cursor collapses both
// windows to spacers (one blank frame) unless the CALLER clamps first. The
// e2e suites can only observe the eventual restored frame, so this pins the
// exact line: clamp-then-resolve mounts rows, raw-resolve does not.
import { clampIndex } from "../../lib/list";

test("out-of-range cursor mounts nothing; the caller's clampIndex restores the mount", () => {
  const geometry = { rowCount: 10, viewportTop: 80, viewportHeight: 24, overscan: 8 };

  const raw = resolveListWindows({ ...geometry, cursor: 89 });
  expect(raw.segments.some((s) => s.end > s.start)).toBe(false); // all-spacer frame

  const clamped = resolveListWindows({ ...geometry, cursor: clampIndex(89, 10) });
  const mounted = clamped.segments.some((s) => 9 >= s.start && 9 < s.end);
  expect(mounted).toBe(true);
  expect(clamped.segments.some((s) => s.end > s.start)).toBe(true);
});
