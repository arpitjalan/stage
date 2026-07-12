/**
 * Seeded mini-fuzzer for the staging patch engine: random file mutations →
 * random line selections → build patch → real `git apply --cached` → assert
 * the index matches an INDEPENDENTLY computed expectation (derived from the
 * parsed patch + selection semantics, not from the builder under test).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIFF_PREFIX_ARGS, runGit, runGitText } from "./gitRunner";
import {
  buildStackRows,
  createHunkDiffFilesFromPatch,
  resolveTheme,
  toInternalDiffFile,
} from "../hunkdiff/opentui";
import { buildPatchRows } from "../ui/lib/patchLayout";
import { buildSelectionPatch, parsePatch, type HunkSelection, type ParsedPatch } from "./patch";

/** Deterministic PRNG so failures reproduce (log the seed on failure). */
function mulberry32(seed: number) {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let root: string;
const git = (args: string[]) => runGit(args, { cwd: root });

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chunk-fuzz-"));
  execSync("git init -q -b main && git config user.email t@t && git config user.name t", {
    cwd: root,
  });
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Compute what the index SHOULD contain after staging `selections`, using only
 * the parsed patch (keep-old semantics): walk the base content, applying
 * selected changes and ignoring unselected ones.
 */
function expectedIndexContent(
  base: string,
  parsed: ParsedPatch,
  selections: HunkSelection[],
): string {
  const selectedByHunk = new Map(selections.map((s) => [s.hunkIndex, s.lineIndexes]));
  const baseLines = base.split("\n");
  if (base.endsWith("\n")) {
    baseLines.pop();
  }
  const output: string[] = [];
  let baseCursor = 0; // 0-indexed into baseLines

  parsed.hunks.forEach((hunk, hunkIndex) => {
    const selected = selectedByHunk.get(hunkIndex) ?? new Set<number>();
    // Copy untouched lines before the hunk.
    while (baseCursor < hunk.oldStart - 1) {
      output.push(baseLines[baseCursor]!);
      baseCursor += 1;
    }
    hunk.lines.forEach((line, lineIndex) => {
      if (line.kind === "context") {
        output.push(baseLines[baseCursor]!);
        baseCursor += 1;
      } else if (line.kind === "del") {
        if (selected.has(lineIndex)) {
          baseCursor += 1; // deleted from the result
        } else {
          output.push(baseLines[baseCursor]!); // unselected: keep old line
          baseCursor += 1;
        }
      } else if (selected.has(lineIndex)) {
        output.push(line.text); // selected add
      }
      // unselected add: ignored entirely
    });
  });
  while (baseCursor < baseLines.length) {
    output.push(baseLines[baseCursor]!);
    baseCursor += 1;
  }
  return output.length === 0 ? "" : `${output.join("\n")}\n`;
}

// One pre-resolved theme shared by every iteration; highlighting is skipped (null) so the
// alignment check stays cheap enough to run inside the fuzz loop.
const ROW_MAP_THEME = resolveTheme(undefined, null);

/**
 * Staging-migration invariant: hunkdiff's buildStackRows for the same patch text, with
 * `collapsed` gap rows excluded, must align 1:1 with chunk's buildPatchRows — same
 * hunk indexes, matching line kinds (context/add→addition/del→deletion), and identical
 * old/new line numbers (absent on their side ↔ null on ours). Collapsed rows are pure
 * inter-hunk gap markers (see src/hunkdiff/stagingRowMap.test.ts) and are skipped.
 */
let alignmentChecks = 0;

function assertStackRowAlignment(iteration: number, patchText: string, parsed: ParsedPatch) {
  alignmentChecks += 1;
  const patchRows = buildPatchRows(parsed);
  const files = createHunkDiffFilesFromPatch(patchText, `fuzz-${iteration}`);
  if (files.length !== 1) {
    throw new Error(`iteration ${iteration}: expected 1 renderer file, got ${files.length}`);
  }
  const internal = toInternalDiffFile(files[0]!);
  const aligned = buildStackRows(internal, null, ROW_MAP_THEME).filter(
    (row) => row.type !== "collapsed",
  );

  const fail = (index: number, detail: string) => {
    throw new Error(`iteration ${iteration}: row map divergence at row ${index}: ${detail}`);
  };

  if (aligned.length !== patchRows.length) {
    fail(-1, `length ${aligned.length} !== ${patchRows.length}`);
  }
  for (const [index, patchRow] of patchRows.entries()) {
    const diffRow = aligned[index]!;
    if (patchRow.type === "hunk") {
      if (diffRow.type !== "hunk-header" || diffRow.hunkIndex !== patchRow.hunkIndex) {
        fail(index, `expected hunk-header #${patchRow.hunkIndex}, got ${diffRow.type}`);
      }
      continue;
    }
    if (diffRow.type !== "stack-line") {
      fail(index, `expected stack-line, got ${diffRow.type}`);
      continue;
    }
    const expectedKind =
      patchRow.kind === "add" ? "addition" : patchRow.kind === "del" ? "deletion" : "context";
    if (diffRow.hunkIndex !== patchRow.hunkIndex || diffRow.cell.kind !== expectedKind) {
      fail(
        index,
        `expected ${expectedKind} in hunk ${patchRow.hunkIndex}, got ${diffRow.cell.kind} in hunk ${diffRow.hunkIndex}`,
      );
    }
    if (
      (diffRow.cell.oldLineNumber ?? null) !== patchRow.oldNo ||
      (diffRow.cell.newLineNumber ?? null) !== patchRow.newNo
    ) {
      fail(
        index,
        `line numbers ${diffRow.cell.oldLineNumber}/${diffRow.cell.newLineNumber} !== ${patchRow.oldNo}/${patchRow.newNo}`,
      );
    }
  }
}

function randomFile(rand: () => number, lineCount: number) {
  return (
    Array.from(
      { length: lineCount },
      // ~1 in 7 lines is blank: parsePatch has a dedicated empty-context
      // branch and Pierre parses blank lines too — the row map must agree.
      (_, index) => (rand() < 0.15 ? "" : `line-${index}-${Math.floor(rand() * 1000)}`),
    ).join("\n") + "\n"
  );
}

function mutate(rand: () => number, content: string): string {
  const lines = content.split("\n");
  lines.pop();
  const operations = 1 + Math.floor(rand() * 4);
  for (let i = 0; i < operations; i += 1) {
    const kind = rand();
    const at = Math.floor(rand() * lines.length);
    if (kind < 0.4 && lines.length > 2) {
      lines.splice(at, 1); // delete
    } else if (kind < 0.7) {
      // Occasionally insert a blank line (same empty-line parser concern).
      lines.splice(at, 0, rand() < 0.15 ? "" : `inserted-${Math.floor(rand() * 1000)}`); // insert
    } else {
      lines[at] = `changed-${Math.floor(rand() * 1000)}`; // modify
    }
  }
  return `${lines.join("\n")}\n`;
}

describe("patch engine fuzz (seeded)", () => {
  const SEED = 20260711;
  const ITERATIONS = 40;

  test(`random line selections stage exactly the selected changes (seed ${SEED})`, async () => {
    const rand = mulberry32(SEED);

    for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
      const base = randomFile(rand, 8 + Math.floor(rand() * 20));
      fs.writeFileSync(path.join(root, "fuzz.txt"), base);
      await git(["add", "fuzz.txt"]);
      await git(["commit", "-qm", `base ${iteration}`, "--allow-empty"]);

      fs.writeFileSync(path.join(root, "fuzz.txt"), mutate(rand, base));
      const raw = await runGitText(
        [...DIFF_PREFIX_ARGS, "diff", "--no-ext-diff", "--no-color", "--", "fuzz.txt"],
        { cwd: root },
      );
      const parsed = raw.trim() ? parsePatch(raw) : null;
      if (!parsed || parsed.hunks.length === 0) {
        continue; // mutation happened to be a no-op
      }

      // Staging-migration row-map invariant, checked on every fuzz-generated patch.
      assertStackRowAlignment(iteration, raw, parsed);

      // Random subset of changed lines across all hunks.
      const selections: HunkSelection[] = parsed.hunks.map((hunk, hunkIndex) => ({
        hunkIndex,
        lineIndexes: new Set(
          hunk.lines.flatMap((line, lineIndex) =>
            line.kind !== "context" && rand() < 0.5 ? [lineIndex] : [],
          ),
        ),
      }));
      if (!selections.some((s) => s.lineIndexes.size > 0)) {
        continue;
      }

      const patch = buildSelectionPatch(parsed, selections, "keep-old");
      if (patch === null) {
        // Marker-validity rejection is a legitimate outcome; whole file has a
        // trailing newline here so it should not occur — flag if it does.
        throw new Error(`iteration ${iteration}: unexpected null patch`);
      }

      await runGit(["apply", "--cached", "--whitespace=nowarn", "-"], {
        cwd: root,
        input: patch,
      }).catch((error) => {
        throw new Error(`iteration ${iteration}: git rejected the built patch: ${error}`);
      });
      const staged = await runGitText(["show", ":fuzz.txt"], { cwd: root });
      const expected = expectedIndexContent(base, parsed, selections);
      if (staged !== expected) {
        throw new Error(
          `iteration ${iteration}: index mismatch\n--- expected ---\n${expected}\n--- got ---\n${staged}`,
        );
      }
      // Reset for the next iteration.
      await git(["reset", "-q", "--hard", "HEAD"]);
    }
    // The loop can `continue` past no-op mutations; a green run must still
    // prove the row-map invariant was actually exercised.
    expect(alignmentChecks).toBeGreaterThan(10);
  });
});
