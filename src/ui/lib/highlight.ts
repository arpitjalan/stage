import { getHighlighterOptions, getSharedHighlighter } from "@pierre/diffs";
import { fitText, sanitizeLine, wrapText } from "../../lib/text";

/** One syntax-colored fragment of a patch row (color unset = theme text). */
export interface CodeToken {
  content: string;
  color?: string;
}

/**
 * The slice of PatchRow the tokenizer needs — structural, so this lib never
 * imports from components/ (lib sits below components in the layering).
 */
export type HighlightableRow = { type: "hunk" } | { type: "line"; hunkIndex: number; text: string };

// shiki tokenization is synchronous CPU work once loaded (measured ~0.3ms/row
// for typical code, ~3ms/row for dense minified lines). The per-hunk yield
// keeps the render thread responsive between hunks; these caps bound the
// worst single stall (one hunk cannot be split without corrupting grammar
// state, so oversized hunks stay plain).
const MAX_HIGHLIGHT_ROWS = 3000;
const MAX_HUNK_ROWS = 1000;

/**
 * Tokenize a patch's rows with the shared shiki highlighter. Returns one token
 * line per line row (sparse: hunk headers and skipped hunks stay undefined),
 * or null when highlighting doesn't apply (no language, giant patch,
 * load/tokenize failure, aborted) — the editor then renders plain text,
 * exactly as before highlighting existed.
 *
 * Each hunk is tokenized as its own document: grammar state flows across the
 * hunk's interleaved context/add/del lines (good enough, like any diff
 * highlighter), but never across the discontinuity between hunks. The event
 * loop is yielded between hunks so a huge patch cannot freeze input, and
 * `shouldAbort` is consulted at each yield.
 */
export async function tokenizePatchRows(
  rows: HighlightableRow[],
  language: string | undefined,
  themeId: string,
  shouldAbort?: () => boolean,
): Promise<Array<CodeToken[] | undefined> | null> {
  if (!language || rows.length > MAX_HIGHLIGHT_ROWS) {
    return null;
  }
  try {
    const highlighter = await getSharedHighlighter(
      getHighlighterOptions(language, { theme: themeId }),
    );
    // Group line rows by the hunkIndex they already carry (order-independent).
    const hunks = new Map<number, { indexes: number[]; lines: string[] }>();
    rows.forEach((row, index) => {
      if (row.type !== "line") {
        return;
      }
      let hunk = hunks.get(row.hunkIndex);
      if (!hunk) {
        hunk = { indexes: [], lines: [] };
        hunks.set(row.hunkIndex, hunk);
      }
      hunk.indexes.push(index);
      // Sanitize BEFORE tokenizing so token text equals rendered text (the
      // plain path sanitizes inside fitText; both must agree).
      hunk.lines.push(sanitizeLine(row.text));
    });

    const tokens = Array.from<CodeToken[] | undefined>({ length: rows.length });
    for (const hunk of hunks.values()) {
      if (hunk.lines.length > MAX_HUNK_ROWS) {
        continue; // this hunk stays plain; the rest still highlight
      }
      const result = highlighter.codeToTokens(hunk.lines.join("\n"), {
        lang: language as never,
        theme: themeId as never,
      });
      result.tokens.forEach((tokenLine, offset) => {
        const rowIndex = hunk.indexes[offset];
        if (rowIndex !== undefined) {
          tokens[rowIndex] = tokenLine.map((token) => ({
            content: token.content,
            color: token.color,
          }));
        }
      });
      // Yield so input/render stay live between hunks, and stop early when
      // the editor has moved on (reload, exit).
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (shouldAbort?.()) {
        return null;
      }
    }
    return tokens;
  } catch {
    // Unknown language / engine failure: plain text is always correct.
    return null;
  }
}

/**
 * Wrap a token line into visual lines of at most `width` cells (hard breaks,
 * like a terminal), colors intact: wrapText decides the break points over the
 * joined contents, then each visual line's characters are redistributed across
 * the original tokens.
 */
export function wrapTokens(tokens: CodeToken[], width: number): CodeToken[][] {
  const full = tokens.map((token) => token.content).join("");
  const lines = wrapText(full, width);
  if (lines.length === 1) {
    return [tokens];
  }
  const out: CodeToken[][] = [];
  let tokenIndex = 0;
  let offset = 0; // characters consumed within tokens[tokenIndex]
  for (const line of lines) {
    const lineTokens: CodeToken[] = [];
    let remaining = line.length;
    while (remaining > 0 && tokenIndex < tokens.length) {
      const token = tokens[tokenIndex]!;
      const take = Math.min(token.content.length - offset, remaining);
      lineTokens.push(
        take === token.content.length
          ? token
          : { ...token, content: token.content.slice(offset, offset + take) },
      );
      remaining -= take;
      offset += take;
      if (offset >= token.content.length) {
        tokenIndex += 1;
        offset = 0;
      }
    }
    out.push(lineTokens);
  }
  return out;
}

/**
 * Clip a token line to a cell budget with fitText's exact semantics (including
 * its truncation marker): the clipped text is computed once over the joined
 * contents, then redistributed across the tokens by character position — the
 * boundary token absorbs the marker.
 */
export function fitTokens(tokens: CodeToken[], width: number): CodeToken[] {
  const full = tokens.map((token) => token.content).join("");
  const clipped = fitText(full, width);
  if (clipped === full) {
    return tokens;
  }
  const out: CodeToken[] = [];
  let position = 0;
  for (const token of tokens) {
    if (position >= clipped.length) {
      break;
    }
    const content = clipped.slice(position, position + token.content.length);
    out.push(content === token.content ? token : { ...token, content });
    position += token.content.length;
  }
  return out;
}
