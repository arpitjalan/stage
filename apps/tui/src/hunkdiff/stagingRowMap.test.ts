// STAGE: stage-authored test, not vendored from hunk — guards the staging migration
// invariant: for a file built from the SAME patch text, the buildStackRows sequence
// with `collapsed` rows excluded aligns 1:1 with stage's buildPatchRows sequence
// (hunk ↔ hunk-header, line ↔ stack-line with matching kind and line numbers).
//
// Finding encoded here (decides the migration design): Pierre's parsePatchFiles
// computes hunk.collapsedBefore from the gap between hunks (and before the first
// hunk), even for patch-only (isPartial) files. So buildStackRows DOES emit
// `collapsed` rows whenever a hunk does not start at line 1 — "zero collapsed rows"
// does NOT hold. The collapsed rows are, however, strictly gap markers: every one
// sits immediately before a hunk-header (position "before"), never between line
// rows, and no trailing collapsed row appears for isPartial files. The cursor
// mapping must therefore skip collapsed rows, nothing more.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIFF_PREFIX_ARGS, runGit, runGitText } from "../core/gitRunner";
import { parsePatch } from "../core/patch";
import { buildPatchRows } from "../ui/lib/patchLayout";
import {
  buildStackRows,
  createHunkDiffFilesFromPatch,
  resolveTheme,
  toInternalDiffFile,
} from "./opentui";
import { buildSplitRows } from "./ui/diff/pierre";

const THEME = resolveTheme(undefined, null);

let root: string;

async function git(args: string[]) {
  return runGit(args, { cwd: root });
}

function writeFile(relative: string, content: string) {
  const absolute = path.join(root, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

async function commitAll(message: string) {
  await git(["add", "-A"]);
  await git(["commit", "-qm", message]);
}

async function unstagedPatch(file: string) {
  // Mirror loadRawUnstagedPatch's flags (incl. --find-renames): the invariant
  // must hold for the exact patch text production feeds the staging editor.
  return runGitText(
    [...DIFF_PREFIX_ARGS, "diff", "--no-ext-diff", "--no-color", "--find-renames", "--", file],
    {
      cwd: root,
    },
  );
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-staging-rowmap-test-"));
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test"]);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const KIND_MAP = { context: "context", add: "addition", del: "deletion" } as const;

/** Assert the collapsed-excluded buildStackRows sequence aligns 1:1 with buildPatchRows. */
function assertRowAlignment(patchText: string) {
  const parsed = parsePatch(patchText);
  expect(parsed).not.toBeNull();
  const patchRows = buildPatchRows(parsed!);

  const files = createHunkDiffFilesFromPatch(patchText, "rowmap");
  expect(files.length).toBe(1);
  const internal = toInternalDiffFile(files[0]!);
  const stackRows = buildStackRows(internal, null, THEME);

  // Collapsed rows exist for inter-hunk / leading gaps even in patch-only files
  // (see the header comment). Pin down that they are pure gap markers: each one
  // is a "before" gap immediately followed by its hunk-header, so excluding them
  // can never desynchronize the line mapping. DELIBERATELY stricter than the
  // runtime (which filters ALL collapsed rows, trailing included): if Pierre
  // ever starts emitting trailing gaps for partial files, this fails loudly
  // here first while staging itself would remain correct.
  for (const [index, row] of stackRows.entries()) {
    if (row.type !== "collapsed") {
      continue;
    }
    expect(row.position).toBe("before");
    const next = stackRows[index + 1];
    expect(next?.type).toBe("hunk-header");
    expect(next?.hunkIndex).toBe(row.hunkIndex);
  }

  const aligned = stackRows.filter((row) => row.type !== "collapsed");
  expect(aligned.length).toBe(patchRows.length);

  for (const [index, patchRow] of patchRows.entries()) {
    const diffRow = aligned[index]!;
    if (patchRow.type === "hunk") {
      expect(diffRow.type).toBe("hunk-header");
      expect(diffRow.hunkIndex).toBe(patchRow.hunkIndex);
      continue;
    }

    expect(diffRow.type).toBe("stack-line");
    if (diffRow.type !== "stack-line") {
      continue; // narrow for TS; unreachable after the expect above
    }
    expect(diffRow.hunkIndex).toBe(patchRow.hunkIndex);
    expect(diffRow.cell.kind).toBe(KIND_MAP[patchRow.kind]);
    // StackLineCell carries optional oldLineNumber/newLineNumber; stage's PatchRow
    // uses explicit nulls. Absent must correspond to null on our side.
    expect(diffRow.cell.oldLineNumber ?? null).toBe(patchRow.oldNo);
    expect(diffRow.cell.newLineNumber ?? null).toBe(patchRow.newNo);
  }
}

// Long enough that edits near the top and bottom sit >6 context lines apart and
// therefore produce two separate hunks.
const BASE = [
  "alpha",
  "bravo",
  "charlie",
  "delta",
  "echo",
  "foxtrot",
  "golf",
  "hotel",
  "india",
  "juliett",
  "kilo",
  "lima",
  "mike",
  "november",
  "oscar",
  "papa",
]
  .map((word) => `${word}\n`)
  .join("");

describe("staging row map invariant (buildPatchRows ↔ buildStackRows)", () => {
  test("single-hunk modify aligns", async () => {
    writeFile("file.txt", BASE);
    await commitAll("base");
    writeFile("file.txt", BASE.replace("echo\n", "echo-changed\n"));

    assertRowAlignment(await unstagedPatch("file.txt"));
  });

  test("multi-hunk modify aligns", async () => {
    writeFile("file.txt", BASE);
    await commitAll("base");
    writeFile(
      "file.txt",
      BASE.replace("charlie\n", "charlie-changed\n").replace("november\n", "november-changed\n"),
    );

    assertRowAlignment(await unstagedPatch("file.txt"));
  });

  test("mixed additions and deletions align", async () => {
    writeFile("file.txt", BASE);
    await commitAll("base");
    writeFile(
      "file.txt",
      BASE.replace("alpha\n", "alpha-changed\nalpha-inserted\n") // change at line 1: no leading gap
        .replace("delta\n", "") // pure deletion
        .replace("golf\n", "golf\ngolf-inserted-1\ngolf-inserted-2\n") // pure insertion
        .replace("oscar\n", "oscar-a\noscar-b\n"), // 1-line del + 2-line add
    );

    assertRowAlignment(await unstagedPatch("file.txt"));
  });

  test("a leading insertion can change split pairing without reordering staging rows", async () => {
    writeFile("file.ts", "start();\n  return computeTotal(items, taxRate);\nend();\n");
    await commitAll("base");
    writeFile(
      "file.ts",
      "start();\n  const items = loadItems();\n  const taxRate = getTaxRate();\n  return computeTotal(items, taxRate, discount);\nend();\n",
    );

    const patch = await unstagedPatch("file.ts");
    assertRowAlignment(patch);

    const [file] = createHunkDiffFilesFromPatch(patch);
    const split = buildSplitRows(toInternalDiffFile(file!), null, THEME);
    expect(
      split.find((row) => row.type === "split-line" && row.left.kind === "deletion"),
    ).toMatchObject({
      left: { lineNumber: 2 },
      right: { lineNumber: 4 },
    });
  });

  test("file with no trailing newline aligns (\\ No newline marker)", async () => {
    writeFile("file.txt", BASE + "quebec"); // committed base already lacks the trailing newline
    await commitAll("base");
    writeFile("file.txt", BASE.replace("papa\n", "papa-changed\n") + "quebec-changed");

    const patchText = await unstagedPatch("file.txt");
    expect(patchText).toContain("\\ No newline at end of file");
    assertRowAlignment(patchText);
  });

  test("single hunk starting at line 1 aligns (zero collapsed rows)", async () => {
    // The collapsed-lemma loop above is vacuous here — this case pins the
    // pure no-gap shape explicitly.
    writeFile("first.txt", "alpha\nbravo\ncharlie\n");
    await commitAll("base");
    writeFile("first.txt", "ALPHA\nbravo\ncharlie\n");
    assertRowAlignment(await unstagedPatch("first.txt"));
  });

  test("blank lines in content and context align", async () => {
    // parsePatch has a dedicated empty-context branch (git configs may omit
    // the leading space on blank context lines); Pierre parses blanks its own
    // way — the two parsers must agree row-for-row.
    writeFile("gaps.txt", "one\n\ntwo\n\n\nthree\n");
    await commitAll("base");
    writeFile("gaps.txt", "one\n\nTWO\n\n\nthree\n\nfour\n");
    assertRowAlignment(await unstagedPatch("gaps.txt"));
  });

  test("tab-containing lines align", async () => {
    const tabbed = "def fn():\n\tif x:\n\t\treturn\t1\n\tpass\nplain\n";
    writeFile("file.py", tabbed);
    await commitAll("base");
    writeFile("file.py", tabbed.replace("\t\treturn\t1\n", "\t\treturn\t2\n\t\telse:\tpass\n"));

    assertRowAlignment(await unstagedPatch("file.py"));
  });
});
