// Hover payload → display lines for the main pane's info strip. Pure and
// unit-tested; the LSP boundary hands the raw `contents` value through
// untouched (src/lsp must not import src/ui), so all three wire shapes are
// normalized here:
//   MarkupContent            { kind: "markdown" | "plaintext", value }
//   MarkedString (legacy)    a bare string, or { language, value }
//   an array of either
//
// This is NOT a markdown renderer. It strips the noise that would read as
// garbage in a one-line-per-row strip — fence delimiters (KEEPING their
// contents: the fenced block is the type signature, the single most valuable
// line), heading marks, and backslash line-break escapes — and leaves
// everything else alone. Wrapping and clamping belong to the strip.

/** One hover payload, in any of the shapes the LSP spec allows. */
type HoverPart = string | { language?: string; value?: string; kind?: string } | null | undefined;

function partToText(part: HoverPart): string {
  if (typeof part === "string") {
    return part;
  }
  if (part && typeof part === "object" && typeof part.value === "string") {
    return part.value;
  }
  return "";
}

/** Fence delimiters: ``` or ~~~ optionally followed by an info string. */
const FENCE_RE = /^\s*(```|~~~)/;
/** A markdown escape before punctuation (`\_`, `\*`, `\[`, …). */
const ESCAPE_RE = /\\([\\`*_{}[\]()#+\-.!])/g;

/**
 * Normalize a hover payload into trimmed display lines. Empty/absent payloads
 * return [], which the caller turns into the "no hover info" notice.
 */
export function hoverLines(contents: unknown): string[] {
  const parts: HoverPart[] = Array.isArray(contents)
    ? (contents as HoverPart[])
    : [contents as HoverPart];
  const raw = parts
    .map(partToText)
    .filter((text) => text !== "")
    .join("\n");
  if (raw === "") {
    return [];
  }
  const out: string[] = [];
  for (const source of raw.split("\n")) {
    if (FENCE_RE.test(source)) {
      // Keep the fenced CONTENT, drop the delimiter row.
      continue;
    }
    const line = source
      .replace(/^\s*#{1,6}\s*/, "")
      .replace(/\\$/, "")
      .replace(ESCAPE_RE, "$1")
      .trimEnd();
    // Collapse runs of blank lines to one; leading blanks never start the list.
    if (line.trim() === "") {
      if (out.length > 0 && out[out.length - 1] !== "") {
        out.push("");
      }
      continue;
    }
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === "") {
    out.pop();
  }
  return out;
}
