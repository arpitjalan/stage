/**
 * The staging patch engine: parses one file's unified diff exactly, and rebuilds
 * minimal patches for hunk- and line-level stage / unstage / discard operations,
 * following the same transform rules lazygit uses.
 *
 * Directionality primer:
 * - stage        = `git apply --cached` (forward, against index content)
 * - unstage      = `git apply --cached --reverse` (against index content)
 * - discard      = `git apply --reverse` (against worktree content)
 *
 * Forward application matches the patch's OLD side, so unselected deletions must
 * stay visible as context and unselected additions must disappear ("keep-old").
 * Reverse application matches the NEW side, so the roles flip ("keep-new").
 */

export type PatchLineKind = "context" | "add" | "del";

export interface PatchLine {
  kind: PatchLineKind;
  /** Line content without the leading sign character. */
  text: string;
  /** True when the original patch follows this line with "\ No newline at end of file". */
  noNewline: boolean;
}

export interface PatchHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Verbatim text after the closing "@@", usually the enclosing function. */
  heading: string;
  lines: PatchLine[];
}

export interface ParsedPatch {
  /** "diff --git a/<path> b/<path>" target path (new side). */
  path: string;
  /** Verbatim header lines before the first hunk. */
  headerLines: string[];
  hunks: PatchHunk[];
  /**
   * False for binary, rename, copy, mode-change, and new/deleted-file patches:
   * those only support whole-file operations, never hunk/line manipulation.
   */
  isEditable: boolean;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const NON_EDITABLE_HEADER_RE =
  /^(GIT binary patch|Binary files |rename (from|to) |copy (from|to) |old mode |new mode |new file mode|deleted file mode|similarity index )/;

/** Parse the first file of a unified diff, preserving lines byte-exactly. */
export function parsePatch(patchText: string): ParsedPatch | null {
  const lines = patchText.replaceAll("\r\n", "\n").split("\n");
  // A patch ending in "\n" splits into a trailing empty element; without this pop it
  // would parse as a phantom empty context line and corrupt every hunk count.
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  const headerLines: string[] = [];
  const hunks: PatchHunk[] = [];
  let path = "";
  let isEditable = true;
  let current: PatchHunk | null = null;
  let sawDiffHeader = false;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (sawDiffHeader) {
        break; // Only the first file: per-file loaders never produce more.
      }
      sawDiffHeader = true;
      headerLines.push(line);
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      current = {
        oldStart: Number(hunkMatch[1]),
        oldCount: hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1,
        newStart: Number(hunkMatch[3]),
        newCount: hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1,
        heading: hunkMatch[5] ?? "",
        lines: [],
      };
      hunks.push(current);
      continue;
    }

    if (!current) {
      if (line === "" && !sawDiffHeader) {
        continue;
      }
      headerLines.push(line);
      if (NON_EDITABLE_HEADER_RE.test(line)) {
        isEditable = false;
      }
      if (line.startsWith("+++ b/")) {
        path = line.slice("+++ b/".length);
      }
      continue;
    }

    if (line.startsWith("\\")) {
      const previous = current.lines[current.lines.length - 1];
      if (previous) {
        previous.noNewline = true;
      }
      continue;
    }

    const sign = line[0];
    if (sign === "+" || sign === "-" || sign === " ") {
      current.lines.push({
        kind: sign === "+" ? "add" : sign === "-" ? "del" : "context",
        text: line.slice(1),
        noNewline: false,
      });
    } else if (line === "") {
      // git omits the space on empty context lines in some configurations.
      current.lines.push({ kind: "context", text: "", noNewline: false });
    }
  }

  if (!sawDiffHeader) {
    return null;
  }

  // Hunkless patches (renames, mode changes) often lack a "+++ b/" line, so the
  // fallback below must run for them too.
  if (!path) {
    const fromDiffLine = /^diff --git a\/.+ b\/(.+)$/.exec(headerLines[0] ?? "");
    path = fromDiffLine?.[1] ?? "";
  }

  return { path, headerLines, hunks, isEditable };
}

/** Which side of the patch the produced hunks must match when git applies them. */
export type PatchTransform = "keep-old" | "keep-new";

/** Map a staging operation onto its transform. */
export function transformFor(operation: "stage" | "unstage" | "discard"): PatchTransform {
  return operation === "stage" ? "keep-old" : "keep-new";
}

export interface HunkSelection {
  hunkIndex: number;
  /** Indexes into hunk.lines. Only add/del lines matter; context indexes are ignored. */
  lineIndexes: Set<number>;
}

/** Select every changed line of one hunk (whole-hunk staging). */
export function wholeHunkSelection(patch: ParsedPatch, hunkIndex: number): HunkSelection {
  const hunk = patch.hunks[hunkIndex];
  const lineIndexes = new Set<number>();
  hunk?.lines.forEach((line, index) => {
    if (line.kind !== "context") {
      lineIndexes.add(index);
    }
  });
  return { hunkIndex, lineIndexes };
}

/**
 * Build a minimal applicable patch containing only the selected changed lines.
 * Returns null when nothing applicable is selected or the patch is not editable.
 */
export function buildSelectionPatch(
  patch: ParsedPatch,
  selections: HunkSelection[],
  transform: PatchTransform,
  options: {
    /** Keep the `index` header line. The STAGING flow strips it (stale after a
     *  previous partial apply); the patch BUILDER keeps it — its diffs come
     *  from immutable commits, and --3way needs the blob ids to merge onto
     *  content that matches neither side. */
    keepIndexLine?: boolean;
  } = {},
): string | null {
  if (!patch.isEditable) {
    return null;
  }

  const hunkTexts: string[] = [];

  for (const selection of [...selections].sort((a, b) => a.hunkIndex - b.hunkIndex)) {
    const hunk = patch.hunks[selection.hunkIndex];
    if (!hunk) {
      continue;
    }

    const emitted: Array<{ sign: "+" | "-" | " "; line: PatchLine }> = [];
    let hasChanges = false;

    hunk.lines.forEach((line, index) => {
      const selected = selection.lineIndexes.has(index);
      if (line.kind === "context") {
        emitted.push({ sign: " ", line });
        return;
      }
      if (selected) {
        emitted.push({ sign: line.kind === "add" ? "+" : "-", line });
        hasChanges = true;
        return;
      }
      // Unselected changes: the side that survives depends on what content git
      // will be matching against (see the directionality primer above).
      if (transform === "keep-old" && line.kind === "del") {
        emitted.push({ sign: " ", line });
      } else if (transform === "keep-new" && line.kind === "add") {
        emitted.push({ sign: " ", line });
      }
      // keep-old drops unselected adds; keep-new drops unselected dels.
    });

    if (!hasChanges) {
      continue;
    }

    // A "\ No newline at end of file" marker is only valid on the final line of
    // the side it belongs to: after the last old-side line (del/context), after
    // the last new-side line (add/context). Subsetting can move a marker-bearing
    // line into an invalid position (e.g. an unselected final-newline deletion
    // becomes a context line followed by selected adds) — git apply then exits 0
    // but stages corrupted content. Reject such selections instead; the caller
    // tells the user to stage the whole hunk (which is always marker-valid).
    for (let index = 0; index < emitted.length; index += 1) {
      const entry = emitted[index]!;
      if (!entry.line.noNewline) {
        continue;
      }
      const rest = emitted.slice(index + 1);
      const invalid =
        entry.sign === " "
          ? rest.length > 0
          : entry.sign === "-"
            ? rest.some((later) => later.sign !== "+")
            : rest.some((later) => later.sign !== "-");
      if (invalid) {
        return null;
      }
    }

    const oldCount = emitted.filter((entry) => entry.sign !== "+").length;
    const newCount = emitted.filter((entry) => entry.sign !== "-").length;
    // Forward application anchors on the old side, reverse application on the new
    // side; the other start column is advisory, so reuse the anchoring one.
    const start = transform === "keep-old" ? hunk.oldStart : hunk.newStart;
    const header = `@@ -${start},${oldCount} +${start},${newCount} @@${hunk.heading}`;

    const body = emitted
      .flatMap(({ sign, line }) => {
        const row = `${sign}${line.text}`;
        return line.noNewline ? [row, "\\ No newline at end of file"] : [row];
      })
      .join("\n");

    hunkTexts.push(`${header}\n${body}`);
  }

  if (hunkTexts.length === 0) {
    return null;
  }

  // Keep only the headers git needs to locate the file; "index" lines can go
  // stale after a previous partial apply and are not required — unless the
  // caller vouches for them (see keepIndexLine).
  const header = patch.headerLines
    .filter(
      (line) =>
        line.startsWith("diff --git ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        (options.keepIndexLine === true && line.startsWith("index ")),
    )
    .join("\n");

  return `${header}\n${hunkTexts.join("\n")}\n`;
}
