/**
 * The conflict RESOLVE mode: enter on a UU file opens a block cursor over
 * the conflict lens; space takes the highlighted side (j/k flips it), b
 * takes both, h/l moves between conflicts, z undoes the last pick, and
 * resolving the last conflict offers to stage the file. Every pick is
 * asserted against the REAL worktree file, not just the frame.
 */

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedMergeConflict,
  type AppHarness,
  type FixtureRepo,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** Two well-separated conflicts in one file (context keeps git from merging
 *  them into a single region). */
function seedTwoConflicts(repo: FixtureRepo) {
  const base = ["top", "one", "s1", "s2", "s3", "s4", "two", "bot"];
  repo.write("data.txt", base.join("\n") + "\n");
  repo.git("add -A");
  repo.git('commit -qm "base data"');
  repo.git("checkout -qb side2");
  repo.write(
    "data.txt",
    base
      .map((line) => (line === "one" ? "one-side" : line === "two" ? "two-side" : line))
      .join("\n") + "\n",
  );
  repo.git('commit -qam "side data"');
  repo.git("checkout -q main");
  repo.write(
    "data.txt",
    base
      .map((line) => (line === "one" ? "one-main" : line === "two" ? "two-main" : line))
      .join("\n") + "\n",
  );
  repo.git('commit -qam "main data"');
  try {
    repo.git("merge side2");
  } catch {
    // Expected: both regions conflict.
  }
}

describe("resolve mode", () => {
  test("enter → j → space takes the incoming side; staging is offered and works", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo); // one conflict: "# fixture MAIN" vs "# fixture SIDE"
    harness = await launchApp(repo);
    await harness.waitForText("UU README.md");

    await harness.press("RETURN");
    await harness.waitForText("Resolve: README.md");
    await harness.waitForText("take ⊖ HEAD · 1/1"); // header names the pick target
    await harness.press("j"); // flip the highlight to the incoming side
    await harness.waitForText("take ⊕ side · 1/1");
    await harness.press(" ");
    // The last conflict resolved: the mode exits and offers to stage.
    await harness.waitForText("Conflicts resolved");
    await harness.press("y");
    await harness.waitForText("staged README.md");

    expect(fs.readFileSync(path.join(repo.root, "README.md"), "utf8")).toBe("# fixture SIDE\n");
    // Staged: the index entry left the unmerged (UU) state.
    expect(repo.git("status --porcelain")).toContain("M  README.md");
    expect(repo.git("status --porcelain")).not.toContain("UU README.md");
    expect(harness.screen()).not.toContain("Resolve:");
    // The merge itself is still paused — staging one file never continues it.
    expect(harness.screen()).toContain("MERGING");
  });

  test("b takes both sides, declining the stage offer leaves it unstaged", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    harness = await launchApp(repo);
    await harness.waitForText("UU README.md");

    await harness.press("RETURN");
    await harness.waitForText("Resolve: README.md");
    await harness.press("b");
    await harness.waitForText("Conflicts resolved");
    await harness.press("n");

    expect(fs.readFileSync(path.join(repo.root, "README.md"), "utf8")).toBe(
      "# fixture MAIN\n# fixture SIDE\n",
    );
    // Declined: the index entry is still unmerged.
    expect(repo.git("status --porcelain")).toContain("UU README.md");
  });

  test("h/l move between conflicts; a pick reduces the count; z restores it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedTwoConflicts(repo);
    harness = await launchApp(repo);
    await harness.waitForText("UU data.txt");

    await harness.press("RETURN");
    await harness.waitForText("Resolve: data.txt");
    await harness.waitForText("1/2");
    await harness.press("l");
    await harness.waitForText("2/2");
    await harness.press("h");
    await harness.waitForText("1/2");

    // Take ours on the FIRST conflict: one remains.
    await harness.press(" ");
    await harness.waitForText("1/1");
    const midway = fs.readFileSync(path.join(repo.root, "data.txt"), "utf8");
    expect(midway).toContain("one-main");
    expect(midway).not.toContain("one-side");
    expect(midway).toContain("<<<<<<<"); // the second conflict still marked

    // z restores the pre-pick file byte-for-byte.
    await harness.press("z");
    await harness.waitForText("1/2");
    expect(fs.readFileSync(path.join(repo.root, "data.txt"), "utf8")).toContain("one-side");

    // esc leaves without further writes; both conflicts remain on disk.
    await harness.press("ESCAPE");
    await harness.waitForGone("Resolve: data.txt");
    const untouched = fs.readFileSync(path.join(repo.root, "data.txt"), "utf8");
    expect(untouched.match(/<{7}/g)).toHaveLength(2);
  });

  test("an EMPTY picked side is named in the header and still picks correctly", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // ours deleted the line, theirs modified it → the conflict's ours side
    // is EMPTY: picking it must warn, and taking ⊕ must keep theirs.
    const base = ["top", "mid", "bot"];
    repo.write("e.txt", base.join("\n") + "\n");
    repo.git("add -A");
    repo.git('commit -qm "base e"');
    repo.git("checkout -qb side3");
    repo.write("e.txt", ["top", "mid-side", "bot"].join("\n") + "\n");
    repo.git('commit -qam "side e"');
    repo.git("checkout -q main");
    repo.write("e.txt", ["top", "bot"].join("\n") + "\n");
    repo.git('commit -qam "main e"');
    try {
      repo.git("merge side3");
    } catch {
      // Expected.
    }
    harness = await launchApp(repo);
    await harness.waitForText("UU e.txt");

    await harness.press("RETURN");
    await harness.waitForText("Resolve: e.txt");
    // side defaults to ours, which is EMPTY here: the header must say so.
    await harness.waitForText("EMPTY (deletes the block)");
    await harness.press("j"); // take theirs instead
    await harness.waitForText("take ⊕ side3");
    await harness.press(" ");
    await harness.waitForText("Conflicts resolved");
    await harness.press("n");
    expect(fs.readFileSync(path.join(repo.root, "e.txt"), "utf8")).toBe("top\nmid-side\nbot\n");
  });

  test("a non-UTF-8 conflicted file refuses (a pick would corrupt its bytes)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    // Overwrite the conflicted file with latin1 content (0xE9 = é, no NUL:
    // classifies as text but decodes lossily) that still carries markers.
    fs.writeFileSync(
      path.join(repo.root, "README.md"),
      Buffer.concat([
        Buffer.from("caf"),
        Buffer.from([0xe9]),
        Buffer.from("\n<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> side\n"),
      ]),
    );
    harness = await launchApp(repo);
    await harness.waitForText("UU README.md");

    await harness.press("RETURN");
    await harness.waitForText("file is not valid UTF-8");
    expect(harness.screen()).not.toContain("Resolve:");
    // The bytes are untouched.
    const bytes = fs.readFileSync(path.join(repo.root, "README.md"));
    expect(bytes.includes(0xe9)).toBe(true);
    expect(bytes.includes(0xef)).toBe(false); // no U+FFFD (EF BF BD) written
  });

  test("z after an EXTERNAL edit skips the undo instead of clobbering it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedTwoConflicts(repo);
    harness = await launchApp(repo);
    await harness.waitForText("UU data.txt");

    await harness.press("RETURN");
    await harness.waitForText("Resolve: data.txt");
    await harness.waitForText("1/2");
    await harness.press(" "); // pick ours on conflict #1
    await harness.waitForText("1/1");

    // Edit the file OUTSIDE the app; the watcher reload shows the new line.
    const file = path.join(repo.root, "data.txt");
    fs.writeFileSync(file, "external-note\n" + fs.readFileSync(file, "utf8"));
    await harness.waitForText("external-note");

    await harness.press("z");
    await harness.waitForText("file changed since that pick — undo skipped");
    const after = fs.readFileSync(file, "utf8");
    expect(after).toContain("external-note"); // the editor work survived
    expect(after).toContain("one-main"); // and the pick was NOT rewound
  });

  test("a file over the render budget refuses with the too-large notice", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    // Rewrite the conflicted file to ~150k short lines around real markers:
    // under the 1MB byte cap, over the 100k-row render circuit breaker.
    const filler = Array.from({ length: 150_000 }, (_, index) => `l${index}`);
    fs.writeFileSync(
      path.join(repo.root, "README.md"),
      [...filler, "<<<<<<< HEAD", "A", "=======", "B", ">>>>>>> side", ""].join("\n"),
    );
    harness = await launchApp(repo);
    await harness.waitForText("UU README.md");

    await harness.press("RETURN");
    await harness.waitForText("file too large for the resolve view");
    expect(harness.screen()).not.toContain("Resolve:");
  });

  test("a conflict without markers (delete/modify) refuses with a notice", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb side");
    repo.write("README.md", "# fixture SIDE\n");
    repo.git('commit -qam "side edit"');
    repo.git("checkout -q main");
    repo.git("rm -q README.md");
    repo.git('commit -qm "main deletes readme"');
    try {
      repo.git("merge side");
    } catch {
      // Expected: modify/delete conflict, no markers.
    }
    harness = await launchApp(repo);
    await harness.waitForText("MERGING");

    await harness.press("RETURN");
    await harness.waitForText("no conflict markers — space stages the file as-is");
    expect(harness.screen()).not.toContain("Resolve:");
  });
});
