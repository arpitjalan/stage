/**
 * Conflict-marker parsing, shared by the read-only conflict lens (a
 * conflicted file's worktree content rendered as current-vs-incoming diff
 * blocks) and the resolve mode (pick a side per block, rewriting the file).
 *
 * The parser is deliberately strict: any structure git would not write
 * (nested conflicts, EOF inside a conflict, a closer without an opener mid
 * conflict) OR marker-shaped side content that makes attribution ambiguous
 * (a second `=======` in one conflict, a bare 7-pipe line, a closer-shaped
 * content line) returns null and callers fall back to the raw marker view —
 * marker soup is always safer than mis-attributing a line to a side. The one
 * accepted residue: a LABELED `||||||| text` line as ours content is
 * indistinguishable from a real base marker and parses as one.
 * Marker length is git's default 7; a custom conflict-marker-size also
 * parses as "no markers" and falls back.
 *
 * Blocks carry RAW lines (trailing \r intact) so a resolution rewrite
 * preserves the file's bytes; marker matching tolerates a trailing \r
 * (CRLF repos), and only the lens's DISPLAY output strips it.
 */

/** `<<<<<<< label` / `||||||| label` / `=======` / `>>>>>>> label`.
 *  BASE_START requires a label: git always writes one ("merged common
 *  ancestors", the ancestor title under zdiff3), so a BARE 7-pipe line inside
 *  a conflict can only be side content — treated as ambiguous (null) below. */
const CONFLICT_START = /^<{7}(?: (.*))?$/;
const BASE_START = /^\|{7} (.+)$/;
const BARE_PIPES = /^\|{7}$/;
const SIDE_SEPARATOR = /^={7}$/;
const CONFLICT_END = /^>{7}(?: (.*))?$/;

export interface ConflictBlock {
  /** Raw line index of the `<<<<<<<` marker (0-based). */
  start: number;
  /** Raw line index of the `>>>>>>>` marker (inclusive). */
  end: number;
  /** The `<<<<<<<` side's content lines, raw. */
  ours: string[];
  /** The `>>>>>>>` side's content lines, raw. */
  theirs: string[];
}

export interface ParsedConflictFile {
  /** The file's own lines, split on \n with any trailing \r kept. */
  lines: string[];
  endsWithNewline: boolean;
  blocks: ConflictBlock[];
  /** Labels from the FIRST conflict's markers (e.g. "HEAD" / "feature"). */
  oursLabel: string;
  theirsLabel: string;
}

/** Trailing-\r-tolerant marker matching (git writes CRLF markers verbatim). */
function markerForm(line: string) {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/**
 * Parse a conflicted file's text into blocks, or null when no complete
 * conflict exists or the structure/content is ambiguous (see header).
 */
export function parseConflictFile(text: string): ParsedConflictFile | null {
  if (text === "") {
    return null;
  }
  const endsWithNewline = text.endsWith("\n");
  const lines = endsWithNewline ? text.slice(0, -1).split("\n") : text.split("\n");

  const blocks: ConflictBlock[] = [];
  let state: "none" | "ours" | "base" | "theirs" = "none";
  let oursLabel: string | undefined;
  let theirsLabel: string | undefined;
  let current: { start: number; ours: string[]; theirs: string[] } | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!;
    const line = markerForm(raw);
    const opener = CONFLICT_START.test(line);
    const closer = CONFLICT_END.test(line);
    if (state === "none") {
      if (opener) {
        state = "ours";
        current = { start: index, ours: [], theirs: [] };
        oursLabel ??= CONFLICT_START.exec(line)?.[1] ?? "";
        continue;
      }
      if (closer) {
        // Either an early-close artifact (a real conflict's theirs side
        // contained a closer-shaped line) or closer-shaped content we cannot
        // tell apart from one — ambiguous either way.
        return null;
      }
      continue;
    }
    // Inside a conflict region.
    if (opener) {
      return null; // nested opener: not a shape git writes
    }
    if (state === "ours" && BASE_START.test(line)) {
      state = "base";
      continue;
    }
    if (BARE_PIPES.test(line) || (state !== "ours" && BASE_START.test(line))) {
      return null; // pipe-shaped side content: ambiguous
    }
    if (SIDE_SEPARATOR.test(line)) {
      if (state === "theirs") {
        return null; // a second separator: one of them is side content
      }
      state = "theirs";
      continue;
    }
    if (closer) {
      if (state !== "theirs") {
        return null; // closer before the separator: not a shape git writes
      }
      state = "none";
      theirsLabel ??= CONFLICT_END.exec(line)?.[1] ?? "";
      blocks.push({ ...current!, end: index });
      current = null;
      continue;
    }
    if (state === "base") {
      continue; // base lines belong to neither side
    }
    current![state === "theirs" ? "theirs" : "ours"].push(raw);
  }
  if (state !== "none" || blocks.length === 0) {
    return null;
  }
  return {
    lines,
    endsWithNewline,
    blocks,
    oursLabel: oursLabel ?? "",
    theirsLabel: theirsLabel ?? "",
  };
}

export type ConflictChoice = "ours" | "theirs" | "both";

/**
 * Rewrite `text` with ONE block resolved to `choice`, byte-preserving
 * everything else. Re-parses the CURRENT text and, when `expected` is given,
 * verifies the target block still holds the content the caller displayed —
 * returns null when the file changed underneath (caller reloads instead of
 * writing a resolution the user never saw). Base sections vanish with the
 * markers under every choice.
 */
export function resolveConflictBlock(
  text: string,
  blockIndex: number,
  choice: ConflictChoice,
  expected?: { ours: string[]; theirs: string[] },
): string | null {
  const parsed = parseConflictFile(text);
  const block = parsed?.blocks[blockIndex];
  if (!parsed || !block) {
    return null;
  }
  if (
    expected &&
    (block.ours.join("\n") !== expected.ours.join("\n") ||
      block.theirs.join("\n") !== expected.theirs.join("\n"))
  ) {
    return null;
  }
  const replacement =
    choice === "ours"
      ? block.ours
      : choice === "theirs"
        ? block.theirs
        : [...block.ours, ...block.theirs];
  const lines = [
    ...parsed.lines.slice(0, block.start),
    ...replacement,
    ...parsed.lines.slice(block.end + 1),
  ];
  // Resolving a whole-file conflict to an empty side leaves an empty file.
  if (lines.length === 0) {
    return "";
  }
  return lines.join("\n") + (parsed.endsWithNewline ? "\n" : "");
}

interface LensLine {
  sign: " " | "-" | "+";
  text: string;
}

/** One block's row ranges in the FULL-context lens body (end-exclusive). */
export interface ConflictBlockRows {
  ours: [number, number];
  theirs: [number, number];
}

export interface ConflictLens {
  patch: string;
  /** The `<<<<<<<` side's label from the first conflict (e.g. "HEAD"). */
  oursLabel: string;
  /** The `>>>>>>>` side's label from the first conflict. */
  theirsLabel: string;
  conflicts: number;
  /** Body-row spans per block — only when context is Infinity (the body is
   *  then exactly one hunk whose rows map 1:1 onto these indices). */
  blockRows?: ConflictBlockRows[];
  /** Total body rows — the same Infinity-only row space as blockRows. */
  bodyRows?: number;
}

/** ESC/BEL become visible symbols in DISPLAY output — same hazard as
 *  fileContentToDiffFiles: a cross-line OSC/DCS in the assembled patch would
 *  eat the newlines the declared @@ counts rely on. \r is display-stripped. */
function displayLine(raw: string) {
  return markerForm(raw).replaceAll("\x1b", "␛").replaceAll("\x07", "␇");
}

/** Parsed file → signed display lines + per-block emitted-row ranges. */
function lensLines(parsed: ParsedConflictFile) {
  const out: LensLine[] = [];
  const blockRows: ConflictBlockRows[] = [];
  let cursor = 0;
  for (const block of parsed.blocks) {
    for (; cursor < block.start; cursor += 1) {
      out.push({ sign: " ", text: displayLine(parsed.lines[cursor]!) });
    }
    const oursStart = out.length;
    for (const line of block.ours) {
      out.push({ sign: "-", text: displayLine(line) });
    }
    const theirsStart = out.length;
    for (const line of block.theirs) {
      out.push({ sign: "+", text: displayLine(line) });
    }
    blockRows.push({ ours: [oursStart, theirsStart], theirs: [theirsStart, out.length] });
    cursor = block.end + 1;
  }
  for (; cursor < parsed.lines.length; cursor += 1) {
    out.push({ sign: " ", text: displayLine(parsed.lines[cursor]!) });
  }
  return { out, blockRows };
}

/** Signed lines → unified hunks trimmed to `context` lines around changes. */
function linesToHunks(lines: readonly LensLine[], context: number, noEofNewline: boolean) {
  const keep = Array.from({ length: lines.length }, () => false);
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.sign !== " ") {
      const from = Math.max(0, context === Number.POSITIVE_INFINITY ? 0 : index - context);
      const to =
        context === Number.POSITIVE_INFINITY
          ? lines.length - 1
          : Math.min(lines.length - 1, index + context);
      for (let mark = from; mark <= to; mark += 1) {
        keep[mark] = true;
      }
    }
  }

  // Old/new line numbers consumed before each index, for @@ headers.
  const oldBefore = Array.from({ length: lines.length + 1 }, () => 0);
  const newBefore = Array.from({ length: lines.length + 1 }, () => 0);
  for (let index = 0; index < lines.length; index += 1) {
    const sign = lines[index]!.sign;
    oldBefore[index + 1] = oldBefore[index]! + (sign === "+" ? 0 : 1);
    newBefore[index + 1] = newBefore[index]! + (sign === "-" ? 0 : 1);
  }

  const chunks: string[] = [];
  let index = 0;
  while (index < lines.length) {
    if (!keep[index]) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < lines.length && keep[end]) {
      end += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let row = index; row < end; row += 1) {
      const { sign, text } = lines[row]!;
      body.push(`${sign}${text}`);
      oldCount += sign === "+" ? 0 : 1;
      newCount += sign === "-" ? 0 : 1;
    }
    // Zero-count sides anchor on the line BEFORE the range (git convention).
    const oldStart = oldCount === 0 ? oldBefore[index]! : oldBefore[index]! + 1;
    const newStart = newCount === 0 ? newBefore[index]! : newBefore[index]! + 1;
    // The no-newline marker needs the file's last line kept AND shared
    // (context): after a one-sided line the attribution would be a guess,
    // and this patch is display-only — omitting the marker is always safe.
    // (Unreachable from git's own output anyway: git terminates the closing
    // marker with a newline even when both sides lacked one.)
    const marker =
      noEofNewline && end === lines.length && lines[end - 1]!.sign === " "
        ? "\n\\ No newline at end of file"
        : "";
    chunks.push(
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${body.join("\n")}${marker}`,
    );
    index = end;
  }
  return chunks;
}

/**
 * Build the conflict-lens patch for one file's worktree text, or null when
 * the text carries no parseable conflict (caller falls back to raw content).
 * `context` trims unchanged lines around each conflict; Infinity keeps the
 * whole file (the file-view presentation and the resolve mode, which also
 * gets per-block row spans).
 */
export function conflictLensPatch(
  filePath: string,
  text: string,
  context: number,
): ConflictLens | null {
  const parsed = parseConflictFile(text);
  if (parsed === null) {
    return null;
  }
  const { out, blockRows } = lensLines(parsed);
  const hunks = linesToHunks(out, context, !parsed.endsWithNewline);
  if (hunks.length === 0) {
    return null;
  }
  const patch =
    `diff --git a/${filePath} b/${filePath}\n` +
    `--- a/${filePath}\n` +
    `+++ b/${filePath}\n` +
    `${hunks.join("\n")}\n`;
  return {
    patch,
    oursLabel: parsed.oursLabel,
    theirsLabel: parsed.theirsLabel,
    conflicts: parsed.blocks.length,
    ...(context === Number.POSITIVE_INFINITY ? { blockRows, bodyRows: out.length } : {}),
  };
}
