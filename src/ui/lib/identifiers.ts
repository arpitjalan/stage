// Identifier tokenizer for the main-pane code-nav cursor: pure, unit-tested.
// Input is the RAW source line (from file.metadata.additionLines) so the
// offsets it emits are the UTF-16 code units the LSP spec wants (character
// positions on the document's own line). A second helper maps a raw offset to
// the RENDERED-text offset the diff row paints — the renderer strips control
// sequences and expands tabs (sanitizeLine below is that exact transform), so
// a tab-indented or control-char-bearing line's highlight cannot land on the
// wrong column.

import { sanitizeLine } from "../../lib/text";

/** One identifier occurrence on a line, in UTF-16 offsets over the RAW text. */
export interface Identifier {
  start: number;
  end: number;
  text: string;
}

// A single conservative shared stoplist (per-language lists are overkill for
// v1): filtering a real identifier that shadows one of these is an acceptable
// miss — the user hops to the next token with w.
const KEYWORD_STOPLIST = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "default",
  "break",
  "continue",
  "return",
  "const",
  "let",
  "var",
  "function",
  "fn",
  "func",
  "def",
  "class",
  "struct",
  "enum",
  "interface",
  "type",
  "import",
  "from",
  "export",
  "new",
  "delete",
  "this",
  "self",
  "super",
  "true",
  "false",
  "null",
  "nil",
  "none",
  "undefined",
  "void",
  "in",
  "of",
  "as",
  "is",
  "and",
  "or",
  "not",
  "async",
  "await",
  "yield",
  "try",
  "catch",
  "finally",
  "throw",
  "pub",
  "mut",
  "impl",
  "use",
  "package",
  "public",
  "private",
  "protected",
  "static",
  "extends",
  "implements",
]);

const IDENTIFIER_RE = /[A-Za-z_$][A-Za-z0-9_$]*/g;

/** Every identifier on a raw line, ascending, keywords filtered. */
export function tokenizeIdentifiers(raw: string): Identifier[] {
  const identifiers: Identifier[] = [];
  IDENTIFIER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IDENTIFIER_RE.exec(raw)) !== null) {
    const text = match[0];
    if (KEYWORD_STOPLIST.has(text)) {
      continue;
    }
    identifiers.push({ start: match.index, end: match.index + text.length, text });
  }
  return identifiers;
}

/**
 * Map a raw UTF-16 offset to the offset into the RENDERED row text. The
 * renderer paints tabify(raw) = expandDiffTabs(sanitizeTerminalLine(raw));
 * sanitizeLine (src/lib/text) is byte-for-byte that same transform (strip
 * control/ANSI/OSC + CR, tabs → two spaces). Applying it to the raw PREFIX
 * gives the rendered prefix length — the rendered offset. Identifier
 * characters survive the transform unchanged, so a token's rendered span is
 * [rawOffsetToRendered(raw, start), that + text.length].
 */
export function rawOffsetToRendered(raw: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, raw.length));
  return sanitizeLine(raw.slice(0, clamped)).length;
}
