/**
 * TUI flow tests for the cherry-pick copy buffer (C copy · V paste · ctrl+r
 * reset). Same harness contract as the other flow files: real keys through the
 * real parser, assertions on the captured frame (the title count — the tint's
 * COLOR is PTY territory a char frame can't see) and on git's actual state.
 *
 * The buffer's count surfaces in the COMMITS panel title ("Commits · N copied"),
 * so text assertions target that; the sha tint is exercised by the same wiring
 * but only its presence (count) is frame-observable.
 */

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedCommit,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** base + two more commits, so the commits panel has three rows to select. */
function seedThreeCommits() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo); // "initial commit"
  seedCommit(repo, "b.txt", "b\n", "add b");
  seedCommit(repo, "c.txt", "c\n", "add c"); // HEAD, commits-panel row 0
  return repo;
}

describe("cherry-pick copy buffer", () => {
  test("C copies the cursor commit (title shows the count); C again un-copies", async () => {
    harness = await launchApp(seedThreeCommits());
    await harness.waitForText("add c");

    await harness.press("4"); // commits panel
    await harness.type("C"); // copy HEAD ("add c")
    await harness.waitForText("1 copied");

    await harness.type("C"); // toggle the same commit off
    await harness.waitForGone("copied");
  });

  test("range-select then C copies the whole span and consumes the range", async () => {
    harness = await launchApp(seedThreeCommits());
    await harness.waitForText("add c");

    await harness.press("4");
    await harness.press("v"); // anchor a range at row 0
    await harness.press("j"); // extend to row 1 (two commits)
    await harness.type("C");
    // Copy consumes the range like every other range verb: the anchor clears
    // (badge gone), so the count fits the title even at sidebar width.
    await harness.waitForText("2 copied");
    await harness.waitForGone("selected");

    await harness.type("C"); // no range left → cursor-toggle removes row 1 only
    await harness.waitForText("1 copied");
  });

  test("re-selecting a fully-copied range and pressing C un-copies the whole span", async () => {
    harness = await launchApp(seedThreeCommits());
    await harness.waitForText("add c");

    await harness.press("4");
    await harness.press("v"); // anchor at row 0
    await harness.press("j"); // extend to row 1
    await harness.type("C");
    await harness.waitForText("2 copied");

    // The consumed range left the cursor on row 1: re-anchor the same span
    // upward. Every commit in it is buffered → C bulk-un-copies the lot.
    await harness.press("v");
    await harness.press("k");
    await harness.type("C");
    await harness.waitForGone("copied");
  });

  test("copying from the reflog after the commits panel resets the buffer to that source", async () => {
    harness = await launchApp(seedThreeCommits());
    await harness.waitForText("add c");

    await harness.press("4");
    await harness.type("C"); // copy row 0 ("add c")
    await harness.press("j");
    await harness.type("C"); // copy row 1 ("add b") too
    await harness.waitForText("2 copied");

    await harness.press("]"); // → reflog tab (count title hidden while it shows)
    await harness.waitForText("reflog:");
    await harness.type("C"); // different source → buffer resets to this one entry

    await harness.press("["); // back to the commits panel
    // Reset to a single reflog entry: the count is 1, not 3 (2 + 1).
    await harness.waitForText("1 copied");
  });

  test("V pastes the copied commits onto HEAD, hides the buffer, and re-pastes (hidden-but-pastable)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb feature");
    seedCommit(repo, "feat.txt", "cherry\n", "feature commit");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("feature");

    // Open feature's branch log and copy its tip commit into the buffer.
    await harness.press("3"); // branches
    await harness.press("<");
    for (let presses = 0; presses < 3; presses += 1) {
      try {
        await harness.waitForText("feature — recent commits", 20);
        break;
      } catch {
        await harness.press("j");
      }
    }
    await harness.waitForText("feature — recent commits");
    await harness.press("RETURN"); // enter the log
    await harness.waitForText("cherry-pick"); // log footer hint
    await harness.type("C"); // copy the tip (feature commit)

    // Jump to the commits panel and paste.
    await harness.press("4");
    await harness.waitForText("1 copied");
    await harness.type("V");
    await harness.waitForText("Cherry-pick 1 commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");

    expect(repo.git("log -1 --format=%s")).toContain("feature commit");
    expect(fs.existsSync(path.join(repo.root, "feat.txt"))).toBe(true);
    // A clean paste hides the buffer: the count disappears.
    await harness.waitForGone("copied");

    // …but V re-pastes the same set (the confirm reappears).
    await harness.type("V");
    await harness.waitForText("Cherry-pick 1 commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");
  });

  test("after a clean paste, C on a new commit starts fresh (didPaste drops the stale buffer)", async () => {
    harness = await launchApp(seedThreeCommits());
    await harness.waitForText("add c");

    await harness.press("4");
    await harness.type("C"); // copy HEAD ("add c")
    await harness.waitForText("1 copied");

    // Paste it onto HEAD — already applied, so --keep-redundant keeps an empty
    // commit and the ORIGINAL "add c" stays in the list. The hidden buffer's
    // sha is therefore still a member of the full commits list.
    await harness.type("V");
    await harness.waitForText("Cherry-pick 1 commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");
    await harness.waitForGone("copied"); // clean paste hid the buffer (didPaste)

    // Copy a DIFFERENT commit. didPaste must start a fresh buffer; if that
    // disjunct were dropped, the still-listed "add c" would merge back in and
    // the title would read "2 copied" (and a later V would re-apply it).
    await harness.press("/");
    await harness.type("add b");
    await harness.press("RETURN");
    await harness.waitForGone("add c"); // narrowed to "add b"
    await harness.type("C");
    await harness.press("ESCAPE"); // clear the filter; the buffer survives
    await harness.waitForText("add c"); // full list back, count shown plainly
    await harness.waitForText("1 copied");
    expect(harness.screen()).not.toContain("2 copied");
  });

  test("a PICK conflict keeps the buffer VISIBLE (count retained) for the abort → re-paste flow", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // README.md = "# fixture"
    repo.git("checkout -qb feature");
    seedCommit(repo, "README.md", "# feature\n", "feature readme");
    repo.git("checkout -q main");
    seedCommit(repo, "README.md", "# main\n", "main readme"); // diverges → conflict
    harness = await launchApp(repo);
    await harness.waitForText("main readme");

    // Copy feature's tip from its branch log.
    await harness.press("3"); // branches
    await harness.press("<");
    for (let presses = 0; presses < 3; presses += 1) {
      try {
        await harness.waitForText("feature — recent commits", 20);
        break;
      } catch {
        await harness.press("j");
      }
    }
    await harness.waitForText("feature — recent commits");
    await harness.press("RETURN");
    await harness.waitForText("cherry-pick");
    await harness.type("C"); // copy "feature readme"

    await harness.press("4"); // commits
    await harness.waitForText("1 copied");
    await harness.type("V");
    await harness.waitForText("Cherry-pick 1 commit?");
    await harness.press("y");

    // The pick conflicts on README.md: it throws inside runAction, so the
    // buffer is NOT marked pasted and its count stays for the re-paste workflow.
    await harness.waitForText("conflict — resolve files");
    expect(harness.screen()).toContain("1 copied");
  });

  test("ctrl+r clears the buffer", async () => {
    harness = await launchApp(seedThreeCommits());
    await harness.waitForText("add c");

    await harness.press("4");
    await harness.type("C");
    await harness.waitForText("1 copied");

    await harness.press("r", { ctrl: true });
    await harness.waitForGone("copied");
  });

  test("esc clears the buffer only after the filter and the range have peeled", async () => {
    harness = await launchApp(seedThreeCommits());
    await harness.waitForText("add c");

    await harness.press("4");
    await harness.type("C"); // buffer holds HEAD ("add c")
    await harness.waitForText("1 copied");

    // A committed filter is the first esc layer. It narrows away "add c"; esc
    // brings it back (the sync point) while the buffer count stays.
    await harness.press("/");
    await harness.type("add b");
    await harness.press("RETURN");
    await harness.waitForGone("add c"); // filter applied
    await harness.press("ESCAPE");
    await harness.waitForText("add c"); // filter cleared, not the buffer
    expect(harness.screen()).toContain("1 copied");

    // A range is the next layer. Its badge ("selected") is the sync point; esc
    // clears it while the buffer count still stays.
    await harness.press("v");
    await harness.press("j");
    await harness.waitForText("selected");
    // While the badge shares the row the count yields (both fit sidebar width
    // only as truncation noise); the tint still marks membership.
    expect(harness.screen()).not.toContain("copied");
    await harness.press("ESCAPE");
    await harness.waitForGone("selected"); // range cleared, not the buffer
    expect(harness.screen()).toContain("1 copied");

    // Nothing left above it: esc finally clears the buffer.
    await harness.press("ESCAPE");
    await harness.waitForGone("copied");
  });

  test("regression: the direct space pick still works in the branch log", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb picksource");
    seedCommit(repo, "picked.txt", "cherry\n", "pickable commit");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("picksource");

    await harness.press("3");
    await harness.press("<");
    for (let presses = 0; presses < 3; presses += 1) {
      try {
        await harness.waitForText("picksource — recent commits", 20);
        break;
      } catch {
        await harness.press("j");
      }
    }
    await harness.waitForText("picksource — recent commits");
    await harness.press("RETURN");
    await harness.waitForText("cherry-pick");

    await harness.press(" "); // the direct, single-commit pick (log.pick)
    await harness.waitForText("Cherry-pick commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");

    expect(repo.git("log -1 --format=%s")).toContain("pickable commit");
    expect(fs.existsSync(path.join(repo.root, "picked.txt"))).toBe(true);
  });

  test("regression: the reflog's direct c pick still works alongside C copy", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    repo.git("reset --hard HEAD~1"); // "add b" survives only in the reflog
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("]");
    await harness.waitForText("reflog:");
    await harness.press("/");
    await harness.type("add b");
    await harness.press("RETURN");
    await harness.waitForText("commit: add b");

    await harness.press("c"); // direct pick (reflog.cherryPick), NOT C copy
    await harness.waitForText("Cherry-pick commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");

    expect(repo.git("log -1 --format=%s").trim()).toBe("add b");
  });
});
