import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIFF_PREFIX_ARGS, runGit, runGitText } from "./gitRunner";
import {
  buildSelectionPatch,
  parsePatch,
  transformFor,
  wholeHunkSelection,
  type ParsedPatch,
  type PatchTransform,
} from "./patch";

/** Whole-hunk patch via the two production primitives (no app-code wrapper). */
function buildHunkPatch(patch: ParsedPatch, hunkIndex: number, transform: PatchTransform) {
  return buildSelectionPatch(patch, [wholeHunkSelection(patch, hunkIndex)], transform);
}

let root: string;

async function git(args: string[], input?: string) {
  return runGit(args, { cwd: root, input });
}

async function writeFile(relative: string, content: string) {
  const absolute = path.join(root, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

async function commitAll(message: string) {
  await git(["add", "-A"]);
  await git(["commit", "-qm", message]);
}

async function unstagedPatch(file: string) {
  return runGitText([...DIFF_PREFIX_ARGS, "diff", "--no-ext-diff", "--no-color", "--", file], {
    cwd: root,
  });
}

async function stagedPatch(file: string) {
  return runGitText(
    [...DIFF_PREFIX_ARGS, "diff", "--no-ext-diff", "--no-color", "--staged", "--", file],
    { cwd: root },
  );
}

async function indexContent(file: string) {
  return runGitText(["show", `:${file}`], { cwd: root });
}

function worktreeContent(file: string) {
  return fs.readFileSync(path.join(root, file), "utf8");
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chunk-patch-test-"));
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test"]);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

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

describe("parsePatch", () => {
  test("parses hunks, counts, and no-newline markers", async () => {
    await writeFile("file.txt", BASE);
    await commitAll("base");
    await writeFile("file.txt", BASE.replace("charlie\n", "charlie-changed\n") + "india"); // no trailing newline

    const parsed = parsePatch(await unstagedPatch("file.txt"));
    expect(parsed).not.toBeNull();
    expect(parsed!.path).toBe("file.txt");
    expect(parsed!.isEditable).toBe(true);
    expect(parsed!.hunks.length).toBeGreaterThan(0);
    const allLines = parsed!.hunks.flatMap((hunk) => hunk.lines);
    expect(allLines.some((line) => line.noNewline)).toBe(true);
  });

  test("marks rename and binary patches as non-editable", async () => {
    await writeFile("old.txt", BASE);
    await commitAll("base");
    await git(["mv", "old.txt", "new.txt"]);
    const renamePatch = await runGitText(
      [...DIFF_PREFIX_ARGS, "diff", "--no-ext-diff", "--no-color", "--staged", "--find-renames"],
      { cwd: root },
    );
    const parsed = parsePatch(renamePatch);
    expect(parsed).not.toBeNull();
    expect(parsed!.isEditable).toBe(false);
  });
});

describe("stage (git apply --cached)", () => {
  test("whole hunk stages exactly that hunk", async () => {
    await writeFile("file.txt", BASE);
    await commitAll("base");
    // Two separated edits → two hunks.
    await writeFile(
      "file.txt",
      BASE.replace("alpha\n", "alpha-edited\n").replace("papa\n", "papa-edited\n"),
    );

    const parsed = parsePatch(await unstagedPatch("file.txt"))!;
    expect(parsed.hunks.length).toBe(2);

    const patch = buildHunkPatch(parsed, 0, transformFor("stage"))!;
    await git(["apply", "--cached", "--whitespace=nowarn", "-"], patch);

    const staged = await indexContent("file.txt");
    expect(staged).toContain("alpha-edited");
    expect(staged).toContain("papa\n"); // second hunk untouched
    expect(staged).not.toContain("papa-edited");
  });

  test("line subset stages only selected lines", async () => {
    await writeFile("file.txt", BASE);
    await commitAll("base");
    // One hunk with two adds and one delete.
    await writeFile(
      "file.txt",
      BASE.replace("charlie\n", "added-one\nadded-two\n"), // del charlie, add two lines
    );

    const parsed = parsePatch(await unstagedPatch("file.txt"))!;
    const hunk = parsed.hunks[0]!;
    const addIndexes = hunk.lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line.kind === "add")
      .map(({ index }) => index);
    const delIndexes = hunk.lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line.kind === "del")
      .map(({ index }) => index);
    expect(addIndexes.length).toBe(2);
    expect(delIndexes.length).toBe(1);

    // Stage only the first added line (keep charlie, skip added-two).
    const patch = buildSelectionPatch(
      parsed,
      [{ hunkIndex: 0, lineIndexes: new Set([addIndexes[0]!]) }],
      transformFor("stage"),
    )!;
    await git(["apply", "--cached", "--whitespace=nowarn", "-"], patch);

    const staged = await indexContent("file.txt");
    expect(staged).toContain("added-one\n");
    expect(staged).toContain("charlie\n"); // unselected delete stays
    expect(staged).not.toContain("added-two");
  });

  test("multi-hunk selection applies in one patch", async () => {
    await writeFile("file.txt", BASE);
    await commitAll("base");
    await writeFile(
      "file.txt",
      BASE.replace("alpha\n", "alpha-edited\n").replace("papa\n", "papa-edited\n"),
    );

    const parsed = parsePatch(await unstagedPatch("file.txt"))!;
    const patch = buildSelectionPatch(
      parsed,
      [wholeHunkSelection(parsed, 0), wholeHunkSelection(parsed, 1)],
      transformFor("stage"),
    )!;
    await git(["apply", "--cached", "--whitespace=nowarn", "-"], patch);

    const staged = await indexContent("file.txt");
    expect(staged).toContain("alpha-edited");
    expect(staged).toContain("papa-edited");
  });

  test("staging from a file without trailing newline", async () => {
    await writeFile("file.txt", "one\ntwo\nthree"); // no trailing newline
    await commitAll("base");
    await writeFile("file.txt", "one\ntwo\nthree\nfour"); // still no trailing newline

    const parsed = parsePatch(await unstagedPatch("file.txt"))!;
    const patch = buildHunkPatch(parsed, 0, transformFor("stage"))!;
    await git(["apply", "--cached", "--whitespace=nowarn", "-"], patch);

    expect(await indexContent("file.txt")).toBe("one\ntwo\nthree\nfour");
  });
});

describe("unstage (git apply --cached --reverse)", () => {
  test("whole hunk unstages exactly that hunk", async () => {
    await writeFile("file.txt", BASE);
    await commitAll("base");
    await writeFile(
      "file.txt",
      BASE.replace("alpha\n", "alpha-edited\n").replace("papa\n", "papa-edited\n"),
    );
    await git(["add", "file.txt"]);

    const parsed = parsePatch(await stagedPatch("file.txt"))!;
    expect(parsed.hunks.length).toBe(2);

    const patch = buildHunkPatch(parsed, 1, transformFor("unstage"))!;
    await git(["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"], patch);

    const staged = await indexContent("file.txt");
    expect(staged).toContain("alpha-edited"); // first hunk still staged
    expect(staged).toContain("papa\n");
    expect(staged).not.toContain("papa-edited");
    // Worktree must be untouched by --cached.
    expect(worktreeContent("file.txt")).toContain("papa-edited");
  });

  test("line subset unstages only selected lines", async () => {
    await writeFile("file.txt", BASE);
    await commitAll("base");
    await writeFile("file.txt", BASE.replace("charlie\n", "added-one\nadded-two\n"));
    await git(["add", "file.txt"]);

    const parsed = parsePatch(await stagedPatch("file.txt"))!;
    const hunk = parsed.hunks[0]!;
    const secondAdd = hunk.lines.findLastIndex((line) => line.kind === "add");

    const patch = buildSelectionPatch(
      parsed,
      [{ hunkIndex: 0, lineIndexes: new Set([secondAdd]) }],
      transformFor("unstage"),
    )!;
    await git(["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"], patch);

    const staged = await indexContent("file.txt");
    expect(staged).toContain("added-one\n");
    expect(staged).not.toContain("added-two");
    expect(staged).not.toContain("charlie\n"); // delete stays staged
  });
});

describe("discard (git apply --reverse)", () => {
  test("discards one hunk from the worktree only", async () => {
    await writeFile("file.txt", BASE);
    await commitAll("base");
    await writeFile(
      "file.txt",
      BASE.replace("alpha\n", "alpha-edited\n").replace("papa\n", "papa-edited\n"),
    );

    const parsed = parsePatch(await unstagedPatch("file.txt"))!;
    const patch = buildHunkPatch(parsed, 0, transformFor("discard"))!;
    await git(["apply", "--reverse", "--whitespace=nowarn", "-"], patch);

    const worktree = worktreeContent("file.txt");
    expect(worktree).toContain("alpha\n");
    expect(worktree).not.toContain("alpha-edited");
    expect(worktree).toContain("papa-edited"); // other hunk preserved
  });

  test("discards a single deleted line (restores it)", async () => {
    await writeFile("file.txt", BASE);
    await commitAll("base");
    await writeFile("file.txt", BASE.replace("delta\n", ""));

    const parsed = parsePatch(await unstagedPatch("file.txt"))!;
    const hunk = parsed.hunks[0]!;
    const delIndex = hunk.lines.findIndex((line) => line.kind === "del");

    const patch = buildSelectionPatch(
      parsed,
      [{ hunkIndex: 0, lineIndexes: new Set([delIndex]) }],
      transformFor("discard"),
    )!;
    await git(["apply", "--reverse", "--whitespace=nowarn", "-"], patch);

    expect(worktreeContent("file.txt")).toBe(BASE);
  });
});

describe("no-newline marker safety", () => {
  test("rejects a line subset that would emit a mid-hunk no-newline marker", async () => {
    // Index "a\nb" (no trailing NL); worktree "a\nb\nc" (no trailing NL). Staging
    // only "+c" would place "\ No newline" on a context line followed by an add —
    // git apply accepts that patch but silently merges b and c in the index.
    await writeFile("file.txt", "a\nb");
    await commitAll("base");
    await writeFile("file.txt", "a\nb\nc");

    const parsed = parsePatch(await unstagedPatch("file.txt"))!;
    const hunk = parsed.hunks[0]!;
    const lastAdd = hunk.lines.findLastIndex((line) => line.kind === "add");

    const patch = buildSelectionPatch(
      parsed,
      [{ hunkIndex: 0, lineIndexes: new Set([lastAdd]) }],
      transformFor("stage"),
    );
    expect(patch).toBeNull();

    // The whole hunk keeps every marker in a valid position and must still work.
    const whole = buildHunkPatch(parsed, 0, transformFor("stage"))!;
    await git(["apply", "--cached", "--whitespace=nowarn", "-"], whole);
    expect(await indexContent("file.txt")).toBe("a\nb\nc");
  });
});

describe("round trips", () => {
  test("stage then unstage returns to the original index", async () => {
    await writeFile("file.txt", BASE);
    await commitAll("base");
    await writeFile("file.txt", BASE.replace("bravo\n", "bravo-edited\nbravo-extra\n"));

    const original = await indexContent("file.txt");

    const forward = parsePatch(await unstagedPatch("file.txt"))!;
    const stagePatch = buildHunkPatch(forward, 0, transformFor("stage"))!;
    await git(["apply", "--cached", "--whitespace=nowarn", "-"], stagePatch);
    expect(await indexContent("file.txt")).not.toBe(original);

    const backward = parsePatch(await stagedPatch("file.txt"))!;
    const unstagePatch = buildHunkPatch(backward, 0, transformFor("unstage"))!;
    await git(["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"], unstagePatch);
    expect(await indexContent("file.txt")).toBe(original);
  });
});
