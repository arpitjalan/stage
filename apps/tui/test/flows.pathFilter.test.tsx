/**
 * TUI flow tests: the commits-panel path filter (ctrl+s "filter by path").
 * Same harness contract as the other flows.* files — real keys in, real frames
 * + git state out.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createFixtureRepo, launchApp, seedCommit, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** Three commits: a.txt · b.txt · a.txt again — newest first in the panel. */
function seedPathRepo() {
  const repo = createFixtureRepo();
  seedCommit(repo, "a.txt", "a1\n", "alpha one");
  seedCommit(repo, "b.txt", "b1\n", "beta one");
  seedCommit(repo, "a.txt", "a1\na2\n", "alpha two");
  return repo;
}

/**
 * A tracked file whose history crosses a rename: old.txt is created, an
 * unrelated commit lands, then old.txt is renamed to new.txt. Filtering
 * new.txt only surfaces the pre-rename "create old" commit when --follow is
 * derived (new.txt names a tracked file) — the fixture that tells follow=true
 * apart from follow=false.
 */
function seedRenameRepo() {
  const repo = createFixtureRepo();
  seedCommit(repo, "old.txt", "l1\n", "create old");
  seedCommit(repo, "b.txt", "b1\n", "unrelated beta");
  repo.git("mv old.txt new.txt");
  repo.git('commit -qm "rename to new"');
  return repo;
}

/** Enter the path filter on the commits panel by typing `path` into the prompt. */
async function filterBy(h: AppHarness, path: string) {
  await h.press("4"); // commits panel
  await h.press("s", { ctrl: true });
  await h.waitForText("Filter log by path");
  await h.type(path);
  await h.press("RETURN");
  await h.waitForText(`log filtered to ${path}`);
}

describe("commits path filter", () => {
  test("ctrl+s narrows the log to a typed path; esc restores the full list", async () => {
    const repo = seedPathRepo();
    harness = await launchApp(repo);
    await harness.waitForText("beta one");

    await harness.press("4"); // commits panel
    await harness.press("s", { ctrl: true });
    await harness.waitForText("Filter log by path");
    await harness.type("a.txt");
    await harness.press("RETURN");

    await harness.waitForText("log filtered to a.txt");
    // The b-only commit drops; both a-touching commits stay.
    await harness.waitForGone("beta one");
    expect(harness.screen()).toContain("alpha two");
    expect(harness.screen()).toContain("alpha one");
    // The title carries the pathspec so the emptied-of-b list is legible.
    expect(harness.screen()).toContain("-- a.txt");

    // esc on the commits panel clears the filter and brings b back.
    await harness.press("ESCAPE");
    await harness.waitForText("log filter cleared");
    await harness.waitForText("beta one");
    expect(harness.screen()).not.toContain("-- a.txt");
  });

  test("a gated verb (squash) is refused while the log is filtered", async () => {
    const repo = seedPathRepo();
    harness = await launchApp(repo);
    await harness.waitForText("beta one");

    await harness.press("4");
    await harness.press("s", { ctrl: true });
    await harness.waitForText("Filter log by path");
    await harness.type("a.txt");
    await harness.press("RETURN");
    await harness.waitForText("log filtered to a.txt");

    await harness.press("s"); // commits.squash
    await harness.waitForText("not available while log is filtered");
    // No squash modal, and history is untouched.
    expect(harness.screen()).not.toContain("Squash");
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "alpha two",
      "beta one",
      "alpha one",
    ]);
  });

  test("move commit (ctrl+k) is refused while the log is filtered", async () => {
    const repo = seedPathRepo();
    harness = await launchApp(repo);
    await harness.waitForText("beta one");

    await filterBy(harness, "a.txt");

    await harness.press("\x0b"); // ctrl+k = commits.moveUp (an adjacency verb)
    await harness.waitForText("not available while log is filtered");
    // History is untouched — no rebase ran under the narrowed list.
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "alpha two",
      "beta one",
      "alpha one",
    ]);
  });

  test("author menu (a) is refused while the log is filtered", async () => {
    const repo = seedPathRepo();
    harness = await launchApp(repo);
    await harness.waitForText("beta one");

    await filterBy(harness, "a.txt");

    await harness.press("a"); // commits.amendAttribute
    await harness.waitForText("not available while log is filtered");
    // The attribute menu never opens — no HEAD author gets rewritten.
    expect(harness.screen()).not.toContain("Amend attribute");
    expect(repo.git("log --format=%an").trim().split("\n")).toEqual(["Test", "Test", "Test"]);
  });

  test("rebase plan (i) is refused while the log is filtered", async () => {
    const repo = seedPathRepo();
    harness = await launchApp(repo);
    await harness.waitForText("beta one");

    await filterBy(harness, "a.txt");

    await harness.press("i"); // commits.rebasePlan
    await harness.waitForText("not available while log is filtered");
    // No plan editor, and history is untouched.
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "alpha two",
      "beta one",
      "alpha one",
    ]);
  });

  test("paste picks (V) is refused while the log is filtered", async () => {
    const repo = seedPathRepo();
    harness = await launchApp(repo);
    await harness.waitForText("beta one");

    await filterBy(harness, "a.txt");

    await harness.press("V", { shift: true }); // commits.pastePick
    // The filter gate fires before the copy buffer is consulted — the notice is
    // the filter message, not "nothing to paste".
    await harness.waitForText("not available while log is filtered");
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "alpha two",
      "beta one",
      "alpha one",
    ]);
  });

  test("filtering a renamed file follows history across the rename (--follow)", async () => {
    const repo = seedRenameRepo();
    harness = await launchApp(repo);
    await harness.waitForText("rename to new");

    // new.txt names a tracked file, so --follow is derived: the pre-rename
    // "create old" commit (under the old name) must surface.
    await filterBy(harness, "new.txt");

    await harness.waitForText("create old");
    expect(harness.screen()).toContain("rename to new");
    // The unrelated commit is filtered out; "create old" only appears BECAUSE
    // follow crossed the rename — a follow=false query would drop it too.
    await harness.waitForGone("unrelated beta");
  });

  test("ctrl+s on a files row filters the log by that file", async () => {
    const repo = seedPathRepo();
    // An uncommitted a.txt edit gives the files panel a row to act on.
    repo.write("a.txt", "a1\na2\na3\n");
    harness = await launchApp(repo);
    await harness.waitForText("beta one");

    await harness.press("2"); // files panel
    await harness.waitForText("a.txt");
    await harness.press("s", { ctrl: true });

    await harness.waitForText("log filtered to a.txt");
    await harness.waitForGone("beta one");
    expect(harness.screen()).toContain("alpha two");
    expect(harness.screen()).toContain("-- a.txt");
  });
});
