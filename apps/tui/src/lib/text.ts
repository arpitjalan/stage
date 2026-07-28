// Terminal-cell text helpers for stage's chrome (panel rows, footer, modals).
// Measurement, slicing, and truncation delegate to the vendored renderer's
// modules — the single source of width truth, so panel math can never drift
// from diff math. This module adds stage's single-line policy on top: tabs
// expand to two spaces (panel rows never render real tabs) and control
// sequences are stripped the way the renderer strips them.

import { sanitizeTerminalLine } from "../hunkdiff/lib/terminalText";
import {
  fitText as fitSanitizedText,
  measureTextWidth as measureSanitizedWidth,
  sliceTextByWidth,
} from "../hunkdiff/ui/lib/text";

/** Replace control sequences so a single row can never corrupt the terminal grid. */
export function sanitizeLine(text: string) {
  return sanitizeTerminalLine(text).replaceAll("\t", "  ");
}

/** Measure text in terminal cells, treating CJK and emoji clusters as wide. */
export function measureTextWidth(text: string) {
  return measureSanitizedWidth(sanitizeLine(text));
}

/**
 * Wrap text into lines of at most `width` cells. `words` breaks at the last
 * space that fits (prose: commit bodies); without it, lines hard-break at the
 * width like a terminal (code). Always returns at least one line.
 */
export function wrapText(text: string, width: number, options: { words?: boolean } = {}): string[] {
  const safe = sanitizeLine(text);
  if (width <= 0 || measureTextWidth(safe) <= width) {
    return [safe];
  }
  const lines: string[] = [];
  let rest = safe;
  while (measureTextWidth(rest) > width) {
    // Offset 0 keeps the slice a literal prefix of `rest`, so the UTF-16
    // `rest.slice(head.length)` advance below stays exact.
    let head = sliceTextByWidth(rest, 0, width).text;
    if (head.length === 0) {
      break; // width narrower than one cluster; emit the rest oversized
    }
    if (options.words) {
      const lastSpace = head.lastIndexOf(" ");
      // Only break at a space when one exists past the line's cell midpoint —
      // pathological tokens (URLs) fall back to a hard break.
      if (lastSpace > 0 && measureTextWidth(head.slice(0, lastSpace)) > width / 2) {
        head = head.slice(0, lastSpace);
      }
    }
    lines.push(head);
    rest = rest.slice(head.length);
    if (options.words) {
      rest = rest.replace(/^ +/, "");
    }
  }
  lines.push(rest);
  return lines;
}

/** Clamp text to a fixed width using hunk's plain-dot truncation marker. */
export function fitText(text: string, width: number) {
  return fitSanitizedText(sanitizeLine(text), width);
}

/**
 * Clamp text to a fixed width keeping its TAIL, marking the cut with a leading
 * "…". For text whose identity lives at the end — a path, where the basename is
 * what tells two rows apart and a right-clamp deletes exactly that.
 */
export function fitTextEnd(text: string, width: number) {
  const safe = sanitizeLine(text);
  if (width <= 0) {
    return "";
  }
  const full = measureTextWidth(safe);
  if (full <= width) {
    return safe;
  }
  if (width === 1) {
    return "…";
  }
  return `…${sliceTextByWidth(safe, full - (width - 1), width - 1).text}`;
}

/** Clamp and then right-pad text to an exact cell width. */
export function padText(text: string, width: number) {
  const trimmed = fitText(text, width);
  return `${trimmed}${" ".repeat(Math.max(0, width - measureTextWidth(trimmed)))}`;
}
