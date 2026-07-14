/**
 * Conflict-marker parsing for the read-only conflict lens: a conflicted
 * file's worktree content (the version git wrote, markers included) becomes
 * a unified diff where each conflict renders as current-side deletions vs
 * incoming-side additions and everything git already merged is context.
 *
 * The parser is deliberately strict: any structure git would not write
 * (nested conflicts, EOF inside a conflict, a closer without an opener mid
 * conflict) returns null and the caller falls back to the raw marker view —
 * showing marker soup is always safer than mis-attributing lines to a side.
 * Marker length is git's default 7; a custom conflict-marker-size also
 * parses as "no markers" and falls back.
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

interface LensLine {
  sign: " " | "-" | "+";
  text: string;
}

export interface ConflictLens {
  patch: string;
  /** The `<<<<<<<` side's label from the first conflict (e.g. "HEAD"). */
  oursLabel: string;
  /** The `>>>>>>>` side's label from the first conflict. */
  theirsLabel: string;
  conflicts: number;
}

/**
 * Parse marker-bearing text into signed lines. Base sections (diff3/zdiff3
 * `|||||||`) belong to neither side and are dropped. Returns null when no
 * complete conflict exists, the marker structure is not one git writes, OR
 * side content is itself marker-shaped: git writes exactly one separator
 * per conflict, so a second `=======` (a Markdown setext underline in the
 * conflicted region), a bare 7-pipe line, or a closer anywhere outside a
 * conflict's theirs tail makes attribution AMBIGUOUS — the fallback (raw
 * markers) is the only honest render then. The one accepted residue: a
 * LABELED `||||||| text` line as ours content is indistinguishable from a
 * real base marker and parses as one.
 */
function parseConflictLines(lines: readonly string[]) {
  const out: LensLine[] = [];
  let state: "none" | "ours" | "base" | "theirs" = "none";
  let oursLabel: string | undefined;
  let theirsLabel: string | undefined;
  let conflicts = 0;

  for (const line of lines) {
    const opener = CONFLICT_START.test(line);
    const closer = CONFLICT_END.test(line);
    if (state === "none") {
      if (opener) {
        state = "ours";
        oursLabel ??= CONFLICT_START.exec(line)?.[1] ?? "";
        continue;
      }
      if (closer) {
        // Either an early-close artifact (a real conflict's theirs side
        // contained a closer-shaped line) or closer-shaped content we cannot
        // tell apart from one — ambiguous either way.
        return null;
      }
      // Separators/pipes OUTSIDE a conflict cannot terminate anything: content.
      out.push({ sign: " ", text: line });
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
      conflicts += 1;
      theirsLabel ??= CONFLICT_END.exec(line)?.[1] ?? "";
      continue;
    }
    if (state === "base") {
      continue; // base lines belong to neither side
    }
    out.push({ sign: state === "theirs" ? "+" : "-", text: line });
  }
  if (state !== "none" || conflicts === 0) {
    return null;
  }
  return { out, oursLabel: oursLabel ?? "", theirsLabel: theirsLabel ?? "", conflicts };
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
 * whole file (the file-view presentation).
 */
export function conflictLensPatch(
  filePath: string,
  text: string,
  context: number,
): ConflictLens | null {
  // ESC/BEL become visible symbols BEFORE synthesis — same hazard as
  // fileContentToDiffFiles: a cross-line OSC/DCS would eat the newlines the
  // declared @@ counts rely on.
  const safe = text.replaceAll("\x1b", "␛").replaceAll("\x07", "␇");
  const endsWithNewline = safe.endsWith("\n");
  if (safe === "") {
    return null;
  }
  // CRLF repos: git writes the markers with the file's line endings
  // (`=======\r\n`), which would fail every marker regex. Strip the trailing
  // \r per line — for marker matching, labels, AND emitted content (the
  // renderer strips the invisible \r anyway).
  const rawLines = endsWithNewline ? safe.slice(0, -1).split("\n") : safe.split("\n");
  const lines = rawLines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const parsed = parseConflictLines(lines);
  if (parsed === null) {
    return null;
  }
  const hunks = linesToHunks(parsed.out, context, !endsWithNewline);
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
    conflicts: parsed.conflicts,
  };
}
