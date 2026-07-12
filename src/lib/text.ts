// Terminal-cell text helpers in the spirit of hunk's src/ui/lib/text.ts, but built on
// Bun.stringWidth so stage carries no extra measurement dependency.

const graphemeSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

const printableAsciiRegex = /^[ -~]*$/;

/** Replace control characters so a single row can never corrupt the terminal grid. */
export function sanitizeLine(text: string) {
  // oxlint-disable-next-line no-control-regex -- stripping control chars is the point
  return text.replaceAll("\t", "  ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/** Measure text in terminal cells, treating CJK and emoji clusters as wide. */
export function measureTextWidth(text: string) {
  const safe = sanitizeLine(text);
  if (printableAsciiRegex.test(safe)) {
    return safe.length;
  }
  return Bun.stringWidth(safe);
}

/** Iterate user-visible clusters so wide and combining characters stay together. */
function textClusters(text: string) {
  if (!graphemeSegmenter) {
    return Array.from(text);
  }
  return Array.from(graphemeSegmenter.segment(text), (segment) => segment.segment);
}

/** Slice text to a maximum cell width without splitting wide clusters. */
export function sliceTextByWidth(text: string, width: number) {
  const safe = sanitizeLine(text);
  if (width <= 0) {
    return "";
  }
  if (printableAsciiRegex.test(safe)) {
    return safe.slice(0, width);
  }

  let used = 0;
  let visible = "";
  for (const cluster of textClusters(safe)) {
    const clusterWidth = measureTextWidth(cluster);
    if (used + clusterWidth > width) {
      break;
    }
    visible += cluster;
    used += clusterWidth;
  }
  return visible;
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
    let head = sliceTextByWidth(rest, width);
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
  const safe = sanitizeLine(text);
  if (width <= 0) {
    return "";
  }
  if (measureTextWidth(safe) <= width) {
    return safe;
  }
  if (width === 1) {
    return ".";
  }
  return `${sliceTextByWidth(safe, width - 1)}.`;
}

/** Clamp and then right-pad text to an exact cell width. */
export function padText(text: string, width: number) {
  const trimmed = fitText(text, width);
  return `${trimmed}${" ".repeat(Math.max(0, width - measureTextWidth(trimmed)))}`;
}
