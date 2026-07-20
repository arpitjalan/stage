/**
 * TUI flow tests for in-view content search (`/` in the diff, n/N, esc peeling):
 * the bottom strip, live count, centered jump, cross-file navigation, the split
 * refusal, and the hints-style old-side behavior. Real keys in, real frames +
 * git out (the harness contract; shared afterEach boilerplate per file).
 *
 * Recorded hazards honored: never burst esc+key (await the strip/footer between
 * escs — the parser merges them in its escape-disambiguation window); assert
 * behavior, not notice timing.
 */

import { afterEach, expect, test } from "bun:test";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** A committed clean file with a unique needle deep in the body (line 80). */
function seedDeepNeedleRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const lines = Array.from({ length: 120 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}`);
  lines[79] = "the DEEPNEEDLE sits here";
  repo.write("zz.txt", lines.join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -m "add zz"');
  return repo;
}

/** 6 → last row (zz.txt sorts after src/) → enter = focused file view. */
async function openDeepNeedleView(app: AppHarness) {
  await app.waitForText("[2] Files");
  await app.press("6");
  await app.waitForText("▸  src/");
  await app.press(">");
  await app.waitForText("zz.txt (file)");
  await app.waitForText("line 001");
  await app.press("RETURN");
}

test("/ type deep needle, enter → the view centers on the match", async () => {
  harness = await launchApp(seedDeepNeedleRepo());
  await openDeepNeedleView(harness);
  // The target is far below the fold before the search.
  expect(harness.screen()).not.toContain("the DEEPNEEDLE sits here");

  await harness.press("/");
  await harness.waitForText("jump"); // the mainSearch footer (editing)
  await harness.type("DEEPNEEDLE");
  await harness.press("RETURN");

  // Committed: the match line is now on screen (centered), the top is not.
  await harness.waitForText("the DEEPNEEDLE sits here");
  await harness.waitForText("1/1"); // the committed strip
  expect(harness.screen()).not.toContain("line 001");
});

test("a matching needle highlights live but does NOT jump until RETURN", async () => {
  harness = await launchApp(seedDeepNeedleRepo());
  await openDeepNeedleView(harness);
  expect(harness.screen()).not.toContain("the DEEPNEEDLE sits here");

  await harness.press("/");
  await harness.waitForText("jump");
  await harness.type("DEEPNEEDLE"); // a real match, deep below the fold
  // The live count proves the query matched — but the view must stay put while
  // editing (the design's no-auto-jump rule): the match is still off-screen and
  // the top line has not scrolled away.
  await harness.waitForText("1 match");
  expect(harness.screen()).not.toContain("the DEEPNEEDLE sits here");
  expect(harness.screen()).toContain("line 001");

  await harness.press("RETURN"); // only now does the view center on the match
  await harness.waitForText("the DEEPNEEDLE sits here");
  expect(harness.screen()).not.toContain("line 001");
});

test("zero matches keeps the input open; esc clears it", async () => {
  harness = await launchApp(seedDeepNeedleRepo());
  await openDeepNeedleView(harness);

  await harness.press("/");
  await harness.waitForText("jump");
  await harness.type("NOSUCHTERM");
  await harness.press("RETURN"); // enter on zero matches keeps editing
  await harness.waitForText("no matches");
  expect(harness.screen()).toContain("jump"); // still editing

  await harness.press("ESCAPE"); // esc clears the search
  await harness.waitForGone("no matches");
  expect(harness.screen()).toContain("zz.txt (file)"); // still the file view
});

test("esc peels editing → committed → main.back in order", async () => {
  harness = await launchApp(seedDeepNeedleRepo());
  await openDeepNeedleView(harness);

  await harness.press("/");
  await harness.type("DEEPNEEDLE");
  await harness.press("RETURN");
  await harness.waitForText("1/1"); // committed

  // Re-open editing, then peel one layer per esc, awaiting each layer.
  await harness.press("/");
  await harness.waitForText("jump"); // editing again
  await harness.press("ESCAPE"); // layer 1: editing → committed
  await harness.waitForGone("jump");
  await harness.waitForText("1/1");
  await harness.press("ESCAPE"); // layer 2: committed → cleared
  await harness.waitForGone("n/N");
  expect(harness.screen()).toContain("zz.txt (file)");
  await harness.press("ESCAPE"); // layer 3: main.back → focus the panel
  await harness.waitForText("view changes"); // the explorer panel footer
});

test("printable keys type into the query while editing (no quit, no scroll)", async () => {
  harness = await launchApp(seedDeepNeedleRepo());
  await openDeepNeedleView(harness);
  expect(harness.screen()).toContain("line 001");

  await harness.press("/");
  await harness.waitForText("jump");
  // q would quit, j would scroll — both belong to the input here.
  await harness.type("qj");
  expect(harness.quitCalled()).toBe(false);
  expect(harness.screen()).toContain("line 001"); // j did not scroll the view
  expect(harness.screen()).toContain("qj"); // the strip echoes the typed query
});

/** A commit touching two files, each carrying the needle once. */
function seedTwoFileCommitRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("f1.txt", "alpha zzneedle one\nmore f1 content\n");
  repo.write("f2.txt", "beta zzneedle two\nmore f2 content\n");
  repo.git("add -A");
  repo.git('commit -qm "two file needle commit"');
  return repo;
}

test("n crosses a file boundary in a commit view; N wraps backward", async () => {
  // Width 120 → the commit view renders stack (mainWidth-2 < split min).
  harness = await launchApp(seedTwoFileCommitRepo());
  await harness.waitForText("[2] Files");
  await harness.press("4"); // commits panel
  await harness.waitForText("two file needle commit");
  await harness.press("RETURN"); // focus the commit view
  await harness.waitForText("Author:");

  await harness.press("/");
  await harness.waitForText("jump");
  await harness.type("zzneedle");
  await harness.press("RETURN");
  await harness.waitForText("1/2"); // first match (f1)

  await harness.press("n"); // → f2's match (the next file)
  await harness.waitForText("2/2");
  expect(harness.screen()).toContain("beta zzneedle two");

  await harness.press("N"); // back to f1
  await harness.waitForText("1/2");
  await harness.press("N"); // wraps backward to the last
  await harness.waitForText("2/2");
});

const baseRows = () =>
  Array.from({ length: 60 }, (_, i) => `row ${String(i + 1).padStart(3, "0")}`);

/** HEAD has no needle; the WORKTREE adds the needle on `slots` (so the matches
 *  are additions on the new side — a later shrink genuinely reduces the count,
 *  where editing a committed line would leave the old text as an old-side match). */
function seedThreeNeedleRepo(slots = [10, 30, 50]) {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("zz.txt", baseRows().join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -m "add zz"');
  const lines = baseRows();
  for (const slot of slots) {
    lines[slot] = "here NEEDLEWORD now";
  }
  repo.write("zz.txt", lines.join("\n") + "\n"); // modified worktree
  return repo;
}

async function openZzView(app: AppHarness) {
  await app.waitForText("[2] Files");
  await app.press("6");
  await app.waitForText("▸  src/");
  await app.press(">");
  await app.waitForText("zz.txt (file)");
  await app.press("RETURN");
}

test("the strip count tracks n; a same-title refresh re-clamps the index", async () => {
  const repo = seedThreeNeedleRepo();
  harness = await launchApp(repo);
  await openZzView(harness);

  await harness.press("/");
  await harness.waitForText("jump");
  await harness.type("NEEDLEWORD");
  await harness.press("RETURN");
  await harness.waitForText("1/3");
  await harness.press("n");
  await harness.waitForText("2/3");
  await harness.press("n");
  await harness.waitForText("3/3"); // cursor parked on the last match

  // Shrink to ONE occurrence under the open search: the same-title refresh
  // rebuilds the match list and re-clamps the index (3/3 → 1/1), never wedges.
  const lines = baseRows();
  lines[10] = "here NEEDLEWORD now";
  repo.write("zz.txt", lines.join("\n") + "\n");
  await harness.waitForText("1/1", 120);
});

test("v from a committed match enters select mode on that row", async () => {
  harness = await launchApp(seedThreeNeedleRepo());
  await openZzView(harness);

  await harness.press("/");
  await harness.waitForText("jump");
  await harness.type("NEEDLEWORD");
  await harness.press("RETURN");
  await harness.waitForText("1/3");

  await harness.press("v"); // select mode opens ON the current match
  await harness.waitForText("v anchor"); // the select-mode footer
  expect(harness.screen()).toContain("here NEEDLEWORD now"); // the match row
});

test("split layout refuses with a notice; a log view is unaffected", async () => {
  // Width 170 → the commit view renders split (search is refused there).
  harness = await launchApp(seedTwoFileCommitRepo(), { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("4");
  await harness.waitForText("two file needle commit");
  await harness.press("RETURN");
  await harness.waitForText("Author:");
  await harness.press("/");
  await harness.waitForText("search needs stack layout");
  expect(harness.screen()).not.toContain("jump"); // no strip opened

  // A branch log: `/` has no meaning there (list filtering's territory) and
  // must not open the in-view search.
  await harness.press("3"); // branches panel
  await harness.waitForText("[3] Branches");
  await harness.press("RETURN"); // its recent-commits log in the main pane
  await harness.waitForText("recent commits");
  await harness.press("/");
  await harness.waitForText("recent commits"); // still the log
  expect(harness.screen()).not.toContain("jump");
});

/** A tracked file whose one changed line carries the needle on its OLD side. */
function seedOldSideRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const orig = Array.from({ length: 60 }, (_, i) => `row ${String(i + 1).padStart(3, "0")}`);
  orig[40] = "OLDNEEDLE goes here";
  repo.write("mod.txt", orig.join("\n") + "\n");
  repo.git("add mod.txt");
  repo.git('commit -qm "add mod"');
  const changed = [...orig];
  changed[40] = "brand fresh replacement";
  repo.write("mod.txt", changed.join("\n") + "\n");
  return repo;
}

test("hints-style old-side match: counted, scroll lands on the visible neighbor", async () => {
  harness = await launchApp(seedOldSideRepo());
  await harness.waitForText("[2] Files");
  await harness.press("2"); // files panel (mod.txt is the only change)
  await harness.waitForText("mod.txt");
  await harness.press("v"); // cycle to the hints file view (drops deletion rows)
  await harness.waitForText("mod.txt (file)");
  await harness.press("l"); // focus the main pane

  await harness.press("/");
  await harness.waitForText("jump");
  await harness.type("OLDNEEDLE"); // only on the (hidden) deletion row
  await harness.press("RETURN");
  // The old-side match still COUNTS; the jump lands on the new-side neighbor.
  await harness.waitForText("1/1");
  await harness.waitForText("brand fresh replacement");
});

test("backspace deletes into the query; on an empty query it dismisses the search", async () => {
  harness = await launchApp(seedDeepNeedleRepo());
  await openDeepNeedleView(harness);
  await harness.press("/");
  await harness.waitForText("jump");
  await harness.type("z"); // matches nothing in the body
  await harness.waitForText("no matches");
  // First backspace deletes the "z" — still editing.
  await harness.press("BACKSPACE");
  await harness.waitForGone("no matches");
  expect(harness.screen()).toContain("jump");
  // Second backspace hits the empty query — the whole search dismisses.
  await harness.press("BACKSPACE");
  await harness.waitForGone("jump");
  await harness.waitForText("j/k scroll"); // the plain main-context footer
});
