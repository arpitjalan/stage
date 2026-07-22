import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setRenameThreshold } from "./diffs";
import {
  applyCustomPatch,
  movePatchToCommit,
  movePatchToIndex,
  movePatchToNewCommit,
  movePatchToNewCommitBefore,
  removePatchFromCommit,
} from "./mutations";
import {
  EMPTY_TREE,
  listCommitFiles,
  loadCommitFilePatch,
  patchBaseOf,
  renderBuilderPatch,
} from "./patchBuild";
import type { HunkSelection } from "./patch";

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

function commitFile(file: string, content: string, subject: string): string {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
  git("add -A");
  git(`commit -qm "${subject}"`);
  return git("rev-parse HEAD").trim();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-patchbuild-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
});

afterEach(() => {
  // setRenameThreshold is module-global; a test that raised it must not leak.
  setRenameThreshold(null);
  fs.rmSync(root, { recursive: true, force: true });
});

/** The standard fixture: a target commit adding two lines to a base file,
 *  with a follow-up commit on top (so descendants must be replayed). */
function seedHistory() {
  commitFile("a.txt", "one\ntwo\nthree\n", "base");
  const target = commitFile("a.txt", "one\nALPHA\ntwo\nthree\nOMEGA\n", "target: alpha+omega");
  const tip = commitFile("b.txt", "unrelated\n", "tip");
  return { target, tip };
}

/** A builder patch selecting ONLY the ALPHA addition of the target commit. */
async function alphaOnlyPatch(target: string): Promise<{ forward: string; reverse: string }> {
  const loaded = await loadCommitFilePatch(root, target, "a.txt");
  if ("error" in loaded) throw new Error(loaded.error);
  const hunk = loaded.patch.hunks[0]!;
  const alphaIndex = hunk.lines.findIndex((line) => line.kind === "add" && line.text === "ALPHA");
  expect(alphaIndex).toBeGreaterThanOrEqual(0);
  const selection: HunkSelection[] = [{ hunkIndex: 0, lineIndexes: new Set([alphaIndex]) }];
  const forward = renderBuilderPatch(
    [{ patch: loaded.patch, rawText: loaded.rawText, selection }],
    "keep-old",
  );
  const reverse = renderBuilderPatch(
    [{ patch: loaded.patch, rawText: loaded.rawText, selection }],
    "keep-new",
  );
  if ("error" in forward) throw new Error(forward.error);
  if ("error" in reverse) throw new Error(reverse.error);
  return { forward: forward.patch, reverse: reverse.patch };
}

describe("patch source", () => {
  test("patchBaseOf: parent for normal commits, empty tree for root, merges refused", async () => {
    const rootSha = commitFile("a.txt", "one\n", "root");
    const second = commitFile("a.txt", "one\ntwo\n", "second");

    expect(await patchBaseOf(root, rootSha)).toEqual({ base: EMPTY_TREE });
    expect(await patchBaseOf(root, second)).toEqual({ base: rootSha });

    git("checkout -qb side HEAD~1");
    commitFile("c.txt", "side\n", "side work");
    git("checkout -q main");
    git("merge -q --no-edit side");
    const merge = git("rev-parse HEAD").trim();
    expect("error" in (await patchBaseOf(root, merge))).toBe(true);
  });

  test("listCommitFiles reports adds, modifies, and renames with both paths", async () => {
    commitFile("keep.txt", "k\n", "base");
    fs.writeFileSync(path.join(root, "keep.txt"), "k2\n");
    fs.writeFileSync(path.join(root, "new.txt"), "n\n");
    git("add -A");
    git('commit -qm "changes"');
    const sha = git("rev-parse HEAD").trim();

    const files = await listCommitFiles(root, sha);
    expect(files).toEqual([
      { status: "M", path: "keep.txt" },
      { status: "A", path: "new.txt" },
    ]);

    git("mv new.txt renamed.txt");
    git('commit -qm "rename"');
    const renameSha = git("rev-parse HEAD").trim();
    expect(await listCommitFiles(root, renameSha)).toEqual([
      { status: "R", origPath: "new.txt", path: "renamed.txt" },
    ]);
  });

  test("the picker honors the session rename threshold (no fork from the view)", async () => {
    // A commit that renames old.txt → new.txt while rewriting ~27% of its
    // lines: git reports ~73% similar — a rename above the 50% default, an
    // add+delete above 90%. The builder's picker MUST agree with the
    // threshold-aware commit view, so listCommitFiles has to see the same
    // split the view does when the threshold is raised.
    const base = Array.from({ length: 20 }, (_, i) => `line${i}`).join("\n") + "\n";
    commitFile("old.txt", base, "base");
    git("mv old.txt new.txt");
    const edited =
      Array.from({ length: 20 }, (_, i) =>
        [0, 7, 12, 16].includes(i) ? `CHANGED${i}` : `line${i}`,
      ).join("\n") + "\n";
    fs.writeFileSync(path.join(root, "new.txt"), edited);
    git("add -A");
    git('commit -qm "rename"');
    const sha = git("rev-parse HEAD").trim();

    // Default threshold: one rename entry (the picker treats it whole-file).
    expect(await listCommitFiles(root, sha)).toEqual([
      { status: "R", origPath: "old.txt", path: "new.txt" },
    ]);

    // Raised to 90%: the same pair now reads as delete + add — two
    // hunk-selectable files, exactly what the view shows at 90%.
    setRenameThreshold(90);
    expect(await listCommitFiles(root, sha)).toEqual([
      { status: "A", path: "new.txt" },
      { status: "D", path: "old.txt" },
    ]);
  });

  test("a root commit's file diffs against the empty tree", async () => {
    const rootSha = commitFile("a.txt", "hello\n", "root");
    const loaded = await loadCommitFilePatch(root, rootSha, "a.txt");
    if ("error" in loaded) throw new Error(loaded.error);
    expect(loaded.rawText).toContain("+hello");
    // New-file patches are whole-file-only (isEditable false) — the raw text
    // still renders verbatim through the builder.
    expect(loaded.patch.isEditable).toBe(false);
    const rendered = renderBuilderPatch(
      [{ patch: loaded.patch, rawText: loaded.rawText, selection: "whole" }],
      "keep-old",
    );
    if ("error" in rendered) throw new Error(rendered.error);
    expect(rendered.patch).toBe(loaded.rawText);
  });
});

describe("builder patch rendering", () => {
  test("a line selection renders a sub-patch that applies onto the PARENT", async () => {
    const { target } = seedHistory();
    const patchText = await alphaOnlyPatch(target);
    expect(patchText.forward).toContain("+ALPHA");
    expect(patchText.forward).not.toContain("+OMEGA");
    // The builder keeps the index line — --3way needs the blob ids.
    expect(patchText.forward).toContain("index ");

    // The ground truth: checked out at the parent, the FORWARD shape applies.
    git(`checkout -q ${target}^`);
    const check = execSync("git apply --check -", { cwd: root, input: patchText.forward });
    expect(check.toString()).toBe("");
  });
});

describe("the verbs (against real history)", () => {
  test("removePatchFromCommit strips only the selected line; descendants intact", async () => {
    const { target } = seedHistory();
    const patchText = await alphaOnlyPatch(target);

    await removePatchFromCommit(root, target, patchText.reverse);

    // The rewritten target keeps OMEGA, loses ALPHA; the tip still exists.
    expect(git("log --format=%s").trim().split("\n")).toEqual([
      "tip",
      "target: alpha+omega",
      "base",
    ]);
    expect(git("show HEAD~1:a.txt")).toBe("one\ntwo\nthree\nOMEGA\n");
    expect(git("show HEAD:b.txt")).toBe("unrelated\n");
    // Nothing leaked into the worktree.
    expect(git("status --porcelain").trim()).toBe("");
  });

  test("movePatchToIndex strips the line AND stages it in the worktree", async () => {
    const { target } = seedHistory();
    const patchText = await alphaOnlyPatch(target);

    await movePatchToIndex(root, target, patchText.reverse);

    expect(git("show HEAD~1:a.txt")).toBe("one\ntwo\nthree\nOMEGA\n");
    // The removed line came back as a STAGED change.
    expect(git("diff --cached")).toContain("+ALPHA");
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe(
      "one\nALPHA\ntwo\nthree\nOMEGA\n",
    );
  });

  test("movePatchToNewCommit splits the line into its own commit after the source", async () => {
    const { target } = seedHistory();
    const patchText = await alphaOnlyPatch(target);

    await movePatchToNewCommit(root, target, patchText.reverse, "alpha alone");

    expect(git("log --format=%s").trim().split("\n")).toEqual([
      "tip",
      "alpha alone",
      "target: alpha+omega",
      "base",
    ]);
    // Source lost ALPHA; the new commit adds exactly it.
    expect(git("show HEAD~2:a.txt")).toBe("one\ntwo\nthree\nOMEGA\n");
    expect(git("show HEAD~1:a.txt")).toBe("one\nALPHA\ntwo\nthree\nOMEGA\n");
    expect(git("status --porcelain").trim()).toBe("");
  });

  test("movePatchToNewCommitBefore lands the line below the source; the replay dedupes", async () => {
    const { target } = seedHistory();
    const patchText = await alphaOnlyPatch(target);

    await movePatchToNewCommitBefore(root, target, patchText.forward, "alpha first");

    expect(git("log --format=%s").trim().split("\n")).toEqual([
      "tip",
      "target: alpha+omega",
      "alpha first",
      "base",
    ]);
    expect(git("show HEAD~2:a.txt")).toBe("one\nALPHA\ntwo\nthree\n");
    // The source's replay deduped ALPHA but kept OMEGA.
    expect(git("show HEAD~1:a.txt")).toBe("one\nALPHA\ntwo\nthree\nOMEGA\n");
  });

  test("movePatchToCommit moves lines to an OLDER commit (single-stop shape)", async () => {
    const older = commitFile("a.txt", "one\ntwo\nthree\n", "older");
    const source = commitFile("a.txt", "one\nALPHA\ntwo\nthree\nOMEGA\n", "source");
    commitFile("b.txt", "unrelated\n", "tip");
    const patchText = await alphaOnlyPatch(source);

    await movePatchToCommit(root, source, older, patchText);

    // The older commit gained ALPHA; the source's replay deduped it.
    expect(git("show HEAD~2:a.txt")).toBe("one\nALPHA\ntwo\nthree\n");
    expect(git("show HEAD~1:a.txt")).toBe("one\nALPHA\ntwo\nthree\nOMEGA\n");
    expect(git("log --format=%s").trim().split("\n")).toEqual(["tip", "source", "older"]);
  });

  test("movePatchToCommit moves lines to a NEWER commit (two-stop shape)", async () => {
    commitFile("a.txt", "one\ntwo\nthree\n", "base");
    const source = commitFile("a.txt", "one\nALPHA\ntwo\nthree\nOMEGA\n", "source");
    const newer = commitFile("b.txt", "unrelated\n", "newer");
    const patchText = await alphaOnlyPatch(source);

    await movePatchToCommit(root, source, newer, patchText);

    // Source lost ALPHA; the newer commit now carries it.
    expect(git("show HEAD~1:a.txt")).toBe("one\ntwo\nthree\nOMEGA\n");
    expect(git("show HEAD:a.txt")).toBe("one\nALPHA\ntwo\nthree\nOMEGA\n");
    expect(git("log --format=%s").trim().split("\n")).toEqual(["newer", "source", "base"]);
  });

  test("applyCustomPatch lands the lines in worktree+index; reverse undoes", async () => {
    const { target } = seedHistory();
    const patchText = await alphaOnlyPatch(target);
    // Rewind below the target so the lines are genuinely absent.
    git("checkout -q main~2");
    git("checkout -qb apply-here");

    await applyCustomPatch(root, patchText.forward, false);
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("one\nALPHA\ntwo\nthree\n");
    expect(git("diff --cached")).toContain("+ALPHA");

    await applyCustomPatch(root, patchText.reverse, true);
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(git("diff --cached").trim()).toBe("");
  });

  test("removing a whole NEW file deletes it from the rewritten commit", async () => {
    // The divergence from lazygit's turnAddedFilesIntoDiffAgainstEmptyFile:
    // whole-file inclusion reverse-applies the raw new-file patch, which must
    // DELETE the file (partial selection of added files is unrepresentable).
    commitFile("a.txt", "one\n", "base");
    fs.writeFileSync(path.join(root, "added.txt"), "new content\n");
    git("add -A");
    git('commit -qm "adds a file"');
    const target = git("rev-parse HEAD").trim();
    commitFile("a.txt", "one\nmore\n", "tip");
    const loaded = await loadCommitFilePatch(root, target, "added.txt");
    if ("error" in loaded) throw new Error(loaded.error);
    const rendered = renderBuilderPatch(
      [{ patch: loaded.patch, rawText: loaded.rawText, selection: "whole" }],
      "keep-old",
    );
    if ("error" in rendered) throw new Error(rendered.error);

    await removePatchFromCommit(root, target, rendered.patch);

    expect(git("show HEAD~1 --name-only --format=").trim()).toBe("");
    expect(fs.existsSync(path.join(root, "added.txt"))).toBe(false);
    expect(git("log --format=%s").trim().split("\n")).toEqual(["tip", "adds a file", "base"]);
  });

  test("movePatchToIndex bridges cleanly when a DESCENDANT touched the same file", async () => {
    // The bridge patch's reason to exist: the tip appended to a.txt right
    // after OMEGA, so the removed ALPHA must land in the index via 3-way
    // against content the original selection never saw.
    commitFile("a.txt", "one\ntwo\nthree\n", "base");
    const target = commitFile("a.txt", "one\nALPHA\ntwo\nthree\nOMEGA\n", "target");
    commitFile("a.txt", "one\nALPHA\ntwo\nthree\nOMEGA\nTAIL\n", "tip touches same file");
    const patchText = await alphaOnlyPatch(target);

    await movePatchToIndex(root, target, patchText.reverse);

    expect(git("show HEAD~1:a.txt")).toBe("one\ntwo\nthree\nOMEGA\n");
    expect(git("show HEAD:a.txt")).toBe("one\ntwo\nthree\nOMEGA\nTAIL\n");
    expect(git("diff --cached")).toContain("+ALPHA");
  });

  test("a selection leaving a DELETION unselected still removes cleanly (keep-new)", async () => {
    // The review-caught HIGH: the commit deletes GAMMA and adds ALPHA in one
    // hunk; selecting only +ALPHA must reverse-apply at the commit — the
    // keep-old shape carried the deleted GAMMA as context (content the
    // commit does not have) and failed outright.
    commitFile("a.txt", "one\nGAMMA\ntwo\nthree\n", "base");
    const target = commitFile("a.txt", "one\nALPHA\ntwo\nthree\n", "swaps gamma for alpha");
    commitFile("b.txt", "unrelated\n", "tip");
    const patchText = await alphaOnlyPatch(target);

    await removePatchFromCommit(root, target, patchText.reverse);

    // ALPHA is out of the rewritten commit; the GAMMA deletion survived.
    expect(git("show HEAD~1:a.txt")).toBe("one\ntwo\nthree\n");
    expect(git("status --porcelain").trim()).toBe("");
  });

  test("movePatchToCommit refuses an unrelated destination BEFORE touching history", async () => {
    commitFile("a.txt", "one\ntwo\nthree\n", "base");
    const source = commitFile("a.txt", "one\nALPHA\ntwo\nthree\nOMEGA\n", "source");
    git("checkout -qb side HEAD~1");
    fs.writeFileSync(path.join(root, "side.txt"), "s\n");
    git("add -A");
    git('commit -qm "side"');
    const unrelated = git("rev-parse HEAD").trim();
    git("checkout -q main");
    const patchText = await alphaOnlyPatch(source);

    let refused: unknown = null;
    try {
      await movePatchToCommit(root, source, unrelated, patchText);
    } catch (error) {
      refused = error;
    }
    expect(String(refused)).toContain("not on this branch");
    // Nothing moved: the source still carries ALPHA, no rebase is running.
    expect(git("show HEAD:a.txt")).toBe("one\nALPHA\ntwo\nthree\nOMEGA\n");
    expect(fs.existsSync(path.join(root, ".git", "rebase-merge"))).toBe(false);
  });

  test("a conflicting replay pauses honestly as a rebase; abort restores", async () => {
    // Removing ALPHA from the target conflicts with a descendant that EDITED
    // the ALPHA line — the replay must pause (repo "rebasing"), not corrupt.
    const base = commitFile("a.txt", "one\ntwo\n", "base");
    const target = commitFile("a.txt", "one\nALPHA\ntwo\n", "adds alpha");
    commitFile("a.txt", "one\nALPHA-EDITED\ntwo\n", "edits alpha");
    const loaded = await loadCommitFilePatch(root, target, "a.txt");
    if ("error" in loaded) throw new Error(loaded.error);
    const rendered = renderBuilderPatch(
      [{ patch: loaded.patch, rawText: loaded.rawText, selection: "whole" }],
      "keep-old",
    );
    if ("error" in rendered) throw new Error(rendered.error);

    let failed: unknown = null;
    try {
      await removePatchFromCommit(root, target, rendered.patch);
    } catch (error) {
      failed = error;
    }
    expect(failed).not.toBeNull();
    // Paused, not corrupted: the standard C/x flow owns it from here.
    expect(fs.existsSync(path.join(root, ".git", "rebase-merge"))).toBe(true);
    git("rebase --abort");
    expect(git("rev-parse HEAD^^").trim()).toBe(base);
  });

  test("an UNTRACKED file is not dirt — the verbs run straight past it", async () => {
    // Regression: counting untracked files as dirt silently disabled every
    // verb the moment a scratch file existed. git rebases past them happily.
    const { target } = seedHistory();
    const patchText = await alphaOnlyPatch(target);
    fs.writeFileSync(path.join(root, "scratch.md"), "notes\n");

    await removePatchFromCommit(root, target, patchText.reverse);

    expect(git("show HEAD~1:a.txt")).toBe("one\ntwo\nthree\nOMEGA\n");
    // The untracked file survived, untouched and still untracked.
    expect(fs.readFileSync(path.join(root, "scratch.md"), "utf8")).toBe("notes\n");
    expect(git("status --porcelain").trim()).toBe("?? scratch.md");
  });

  test("the rebase verbs refuse a dirty worktree before touching anything", async () => {
    const { target } = seedHistory();
    const patchText = await alphaOnlyPatch(target);
    fs.appendFileSync(path.join(root, "b.txt"), "dirty\n");

    let refused: unknown = null;
    try {
      await removePatchFromCommit(root, target, patchText.reverse);
    } catch (error) {
      refused = error;
    }
    expect(String(refused)).toContain("commit or stash");
    expect(fs.existsSync(path.join(root, ".git", "rebase-merge"))).toBe(false);
  });
});
