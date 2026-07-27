/**
 * Terminal cells → HTML.
 *
 * One `<div>` per terminal row, one `<span>` per run of cells sharing a style.
 * Styles are hoisted into generated classes rather than inline attributes:
 * a full 120x34 frame collapses to ~120 classes, which keeps the fragment
 * small and the generated diff readable.
 *
 * The output is a real character grid — `white-space: pre` plus a monospace
 * font means column N of every row lands on the same x. That is the whole
 * point: the previous hand-written mockup mixed five font sizes and a 1.65
 * line-height, which reads as a web page, not a terminal.
 */

import type { Cell, Rgb, Screen } from "./termctrl";

export type Crop = { x: number; y: number; cols: number; rows: number };

/**
 * Box-drawing and block-element cells are drawn as CSS geometry, not as font
 * glyphs, because that is what a terminal emulator does: it stretches these
 * glyphs to fill the cell exactly so neighbours join. A browser just paints the
 * font's glyph inside its line box, which leaves `▌` markers as a dashed column
 * instead of the continuous bar the app shows, and makes a `─` rule raggedly
 * uneven. The character is replaced by a space of the same width and the shape
 * comes from a background — see the `.tm-g-*` rules in TermMockup.astro.
 */
const GEOMETRY: Record<string, string> = {
  "▌": "lhalf",
  "▎": "lquarter",
  "─": "hline",
};

/** Box Drawing + Block Elements. Anything in here that lacks a GEOMETRY entry
 *  will render as a disconnected font glyph — see `unmappedGeometry`. */
const CONNECTING_RANGE = /[─-▟]/u;

/**
 * Characters a capture used that join in the terminal but will not join here.
 * Reported by the capture rather than thrown on: an unmapped glyph is a cosmetic
 * regression, and the shot is still worth writing. Modal borders are the likely
 * trigger — the current shots only reach `─`, `▌` and `▎`.
 */
export function unmappedGeometry(screen: Screen): string[] {
  const seen = new Set<string>();
  for (const cell of screen.cells) {
    if (CONNECTING_RANGE.test(cell.text) && !GEOMETRY[cell.text]) {
      seen.add(cell.text);
    }
  }
  return [...seen];
}

const hex = (color: Rgb) =>
  `#${[color.r, color.g, color.b].map((part) => part.toString(16).padStart(2, "0")).join("")}`;

const escapeHtml = (text: string) =>
  text.replace(/[&<>]/g, (char) => (char === "&" ? "&amp;" : char === "<" ? "&lt;" : "&gt;"));

type Style = {
  fg: string;
  bg: string | null;
  bold: boolean;
  italic: boolean;
  faint: boolean;
  underline: boolean;
  strike: boolean;
};

/**
 * The colour the app paints most of the screen — its theme background.
 *
 * NOT `screen.background`, which is the terminal emulator's default and has
 * nothing to do with the app's theme (termctrl reports #0d1117 even for a
 * light capture). Nothing exposed the difference until the window chrome added
 * an area with no cells in it, which then rendered dark behind a light
 * terminal. Every cell carries an explicit background, so the most common one
 * is the surface.
 */
function surfaceColor(screen: Screen): string {
  const counts = new Map<string, number>();
  for (const cell of screen.cells) {
    if (cell.background) {
      const key = hex(cell.background);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  let best = hex(screen.background);
  let bestCount = 0;
  for (const [color, count] of counts) {
    if (count > bestCount) {
      best = color;
      bestCount = count;
    }
  }
  return best;
}

function styleOf(cell: Cell | undefined, screen: Screen, surface: string): Style {
  const attributes = cell?.attributes;
  return {
    fg: hex(cell?.foreground ?? screen.foreground),
    // Cells painted the surface colour get no background of their own: the frame
    // carries it, so long runs of empty space cost one span with no rule.
    bg: cell?.background && hex(cell.background) !== surface ? hex(cell.background) : null,
    bold: attributes?.bold ?? false,
    italic: attributes?.italic ?? false,
    faint: attributes?.faint ?? false,
    underline: Boolean(attributes?.underline),
    strike: attributes?.strikethrough ?? false,
  };
}

const styleKey = (style: Style) =>
  [
    style.fg,
    style.bg ?? "-",
    style.bold ? "b" : "",
    style.italic ? "i" : "",
    style.faint ? "f" : "",
    style.underline ? "u" : "",
    style.strike ? "s" : "",
  ].join("|");

function styleRule(selector: string, style: Style) {
  const declarations = [`color:${style.fg}`];
  if (style.bg) {
    declarations.push(`background:${style.bg}`);
  }
  if (style.bold) {
    declarations.push("font-weight:700");
  }
  if (style.italic) {
    declarations.push("font-style:italic");
  }
  if (style.faint) {
    declarations.push("opacity:.62");
  }
  if (style.underline || style.strike) {
    const lines = [style.underline ? "underline" : "", style.strike ? "line-through" : ""]
      .filter(Boolean)
      .join(" ");
    declarations.push(`text-decoration:${lines}`);
  }
  return `${selector}{${declarations.join(";")}}`;
}

/** Collects styles across every frame of a shot so one class table serves all. */
class Palette {
  private readonly indexByKey = new Map<string, number>();
  private readonly styles: Style[] = [];

  constructor(private readonly prefix: string) {}

  classFor(style: Style) {
    const key = styleKey(style);
    let index = this.indexByKey.get(key);
    if (index === undefined) {
      index = this.styles.length;
      this.indexByKey.set(key, index);
      this.styles.push(style);
    }
    return `${this.prefix}${index.toString(36)}`;
  }

  css() {
    return this.styles.map((style, index) => styleRule(`.${this.prefix}${index.toString(36)}`, style)).join("\n");
  }
}

/** Render one captured screen (or a crop of it) as grid rows, one string each. */
function renderRows(screen: Screen, palette: Palette, crop?: Crop): string[] {
  const surface = surfaceColor(screen);
  const region: Crop = crop ?? { x: 0, y: 0, cols: screen.cols, rows: screen.rows };
  const grid: Array<Array<Cell | undefined>> = Array.from({ length: screen.rows }, () =>
    Array.from({ length: screen.cols }),
  );
  for (const cell of screen.cells) {
    if (cell.y < screen.rows && cell.x < screen.cols) {
      grid[cell.y]![cell.x] = cell;
    }
  }

  const lines: string[] = [];
  for (let y = region.y; y < region.y + region.rows; y += 1) {
    const row = grid[y] ?? [];
    const spans: string[] = [];
    let runText = "";
    let runClass = "";
    let runGeometry = "";
    const flush = () => {
      if (runText) {
        const classes = runGeometry ? `${runClass} tm-g-${runGeometry}` : runClass;
        // A geometry run keeps its width but drops the glyph: the shape is drawn.
        const body = runGeometry ? " ".repeat(runText.length) : escapeHtml(runText);
        spans.push(`<span class="${classes}">${body}</span>`);
      }
      runText = "";
    };
    for (let x = region.x; x < region.x + region.cols; x += 1) {
      const cell = row[x];
      // A double-width glyph owns the next column too; the terminal reports no
      // cell there, and emitting a filler space would shift the whole row.
      const previous = x > 0 ? row[x - 1] : undefined;
      if (!cell && previous && previous.width === 2) {
        continue;
      }
      const className = palette.classFor(styleOf(cell, screen, surface));
      const geometry = cell ? (GEOMETRY[cell.text] ?? "") : "";
      if (className !== runClass || geometry !== runGeometry) {
        flush();
        runClass = className;
        runGeometry = geometry;
      }
      runText += cell?.text ?? " ";
    }
    flush();
    lines.push(`<div class="tm-row">${spans.join("")}</div>`);
  }
  return lines;
}

export type FrameSpec = { screen: Screen };

/**
 * A complete shot: the grid metrics as custom properties, the captured rows, and
 * the palette that styles them.
 *
 * One frame per shot. The stacked-frame and state-machine variants are gone —
 * they existed for an interactive hero whose explorer cost 549 lines, 95% of the
 * page weight and 90% of the generation time, for a landing page.
 */
export function renderShot(options: {
  id: string;
  frames: FrameSpec[];
  crop?: Crop;
  /** Rendered into the fragment as a comment so the source of truth is visible. */
  note: string;
}) {
  const { id, frames, crop, note } = options;
  const frame = frames[0];
  if (!frame) {
    throw new Error(`shot ${id}: no frame captured`);
  }
  if (frames.length > 1) {
    throw new Error(`shot ${id}: ${frames.length} frames captured, but a shot renders one`);
  }
  const palette = new Palette(`tm-${id}-`);
  const rows = renderRows(frame.screen, palette, crop);
  return [
    `<!-- generated by apps/website/scripts/mockups — do not edit. ${note} -->`,
    `<div class="tm" id="tm-${id}" data-mockup="${id}" style="--tm-cols:${
      crop?.cols ?? frame.screen.cols
    };--tm-rows:${crop?.rows ?? frame.screen.rows};--tm-bg:${surfaceColor(
      frame.screen,
    )};--tm-fg:${hex(frame.screen.foreground)}">`,
    rows.join("\n"),
    "</div>",
    `<style>\n${palette.css()}\n</style>`,
    "",
  ].join("\n");
}
