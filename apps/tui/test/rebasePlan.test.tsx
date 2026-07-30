/**
 * The rebase-plan editor (i on a commits row): build a plan in memory —
 * reorder, retag, capture reword messages — then execute as ONE rebase.
 * Asserted against real git history, not just the frame. Cancel must leave
 * the repo untouched; execute rewrites it.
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
  type FixtureRepo,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** initial + alpha + beta + gamma; opens the plan spanning alpha..HEAD, so the
 *  editor holds [gamma, beta, alpha] (newest first), cursor on gamma. */
async function openPlanFromAlpha() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  seedCommit(repo, "a.txt", "a\n", "commit alpha");
  seedCommit(repo, "b.txt", "b\n", "commit beta");
  seedCommit(repo, "c.txt", "c\n", "commit gamma");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("commit gamma"); // real commit row loaded, not chrome

  await harness.press("4");
  await harness.press("<"); // top = gamma
  await harness.press("j"); // beta
  await harness.press("j"); // alpha
  await harness.press("i");
  await harness.waitForText("Rebase plan:");
  return repo;
}

function subjects(repo: FixtureRepo) {
  return repo.git("log --format=%s --reverse").trim().split("\n");
}

describe("rebase plan editor", () => {
  test("drop a commit: it is gone from history after execute", async () => {
    const repo = await openPlanFromAlpha();
    await harness!.press("j"); // cursor 0 = gamma → beta
    await harness!.press("d");
    await harness!.waitForText("removed"); // the drop note
    await harness!.press("RETURN");
    await harness!.waitForText("Execute rebase plan?");
    await harness!.press("y");
    await harness!.waitForText("rebased");

    expect(subjects(repo)).toEqual(["initial commit", "commit alpha", "commit gamma"]);
  });

  test("reword through the modal: the captured message lands", async () => {
    const repo = await openPlanFromAlpha();
    await harness!.press("r"); // reword gamma (cursor 0)
    await harness!.waitForText("Reword"); // commit modal, prefilled with "commit gamma"
    await harness!.type("reworded-gamma-msg");
    await harness!.press("s", { ctrl: true }); // submit → captured
    await harness!.waitForGone("Reword"); // modal closed, back in the plan
    await harness!.press("RETURN");
    await harness!.waitForText("Execute rebase plan?");
    await harness!.press("y");
    await harness!.waitForText("rebased");

    // The other commits are intact; the reworded one carries the typed text
    // (containment, not equality — the modal's cursor position is its own).
    const heads = subjects(repo);
    expect(heads.slice(0, 3)).toEqual(["initial commit", "commit alpha", "commit beta"]);
    expect(heads[3]).toContain("reworded-gamma-msg");
  });

  test("reorder with J: the moved commit changes position", async () => {
    const repo = await openPlanFromAlpha();
    await harness!.press("J", { shift: true }); // gamma moves down past beta
    await harness!.press("RETURN");
    await harness!.waitForText("Execute rebase plan?");
    await harness!.press("y");
    await harness!.waitForText("rebased");

    // Display [beta, gamma, alpha] → todo [alpha, gamma, beta] → history:
    expect(subjects(repo)).toEqual([
      "initial commit",
      "commit alpha",
      "commit gamma",
      "commit beta",
    ]);
  });

  test("squash melds a commit into the one below it", async () => {
    const repo = await openPlanFromAlpha();
    await harness!.press("s"); // squash gamma into beta
    await harness!.press("RETURN");
    await harness!.waitForText("Execute rebase plan?");
    await harness!.press("y");
    await harness!.waitForText("rebased");

    expect(subjects(repo)).toEqual(["initial commit", "commit alpha", "commit beta"]);
    const combined = repo.git("log --format=%B -1 HEAD");
    expect(combined).toContain("commit beta");
    expect(combined).toContain("commit gamma");
  });

  test("s at an edit stop refuses instead of resetting the amend away", async () => {
    const repo = await openPlanFromAlpha();
    await harness!.press("j"); // cursor 0 = gamma → beta
    await harness!.press("e"); // tag beta as edit
    await harness!.waitForText("stops to amend");
    await harness!.press("RETURN");
    await harness!.waitForText("Execute rebase plan?");
    await harness!.press("y");
    await harness!.waitForText("EDITING");

    // Uncommitted work `rebase --skip` would reset --hard away.
    fs.writeFileSync(path.join(repo.root, "wip.txt"), "wip\n");
    repo.git("add wip.txt");

    // Skip IS offered here (a rebase can skip), so the refusal must come from
    // the handler's own edit-stop guard, not from the row's absence.
    await harness!.press("m");
    await harness!.waitForText("rebasing options");
    await harness!.press("s");
    await harness!.waitForText("stopped to edit, not a conflict");
    // No confirm modal opened; the staged work survived.
    expect(repo.git("status --porcelain")).toContain("A  wip.txt");
  });

  test("edit stops the rebase at the commit; amend + C completes it", async () => {
    const repo = await openPlanFromAlpha();
    await harness!.press("j"); // cursor 0 = gamma → beta
    await harness!.press("e"); // tag beta as edit
    await harness!.waitForText("stops to amend"); // the edit note
    await harness!.press("RETURN");
    await harness!.waitForText("Execute rebase plan?");
    await harness!.press("y");

    // The rebase parks at beta: the banner names it, not a conflict.
    await harness!.waitForText("stopped to edit"); // corrective notice
    await harness!.waitForText("EDITING"); // status banner

    // Amend beta's content from the shell (an editor would), then continue.
    fs.writeFileSync(path.join(repo.root, "beta.txt"), "beta amended\n");
    repo.git("add beta.txt");
    repo.git("commit --amend --no-edit -q");
    await harness!.press("m");
    await harness!.waitForText("rebasing options");
    await harness!.press("c"); // continue, by item shortcut
    await harness!.waitForText("rebasing continued");
    await harness!.waitForGone("EDITING");

    expect(subjects(repo)).toEqual([
      "initial commit",
      "commit alpha",
      "commit beta",
      "commit gamma",
    ]);
    // The amend landed inside the middle commit's tree.
    expect(repo.git("show HEAD^:beta.txt")).toBe("beta amended\n");
    expect(repo.git("status --porcelain").trim()).toBe("");
  });

  test("an edit whose pick conflicts shows the conflict banner, not EDITING", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // A and B rewrite the same file; dropping A makes B's edit-pick conflict.
    repo.write("src/app.ts", "const x = 1;\n");
    repo.git("add -A");
    repo.git('commit -qm "commit A"');
    repo.write("src/app.ts", "const x = 2;\n");
    repo.git("add -A");
    repo.git('commit -qm "commit B"');
    harness = await launchApp(repo, { width: 170 });
    await harness.waitForText("commit B");

    await harness.press("4");
    await harness.press("<"); // top = B
    await harness.press("j"); // A → open the plan spanning A..HEAD
    await harness.press("i");
    await harness.waitForText("Rebase plan:");
    await harness.press("e"); // tag B (cursor 0) edit
    await harness.press("j"); // → A
    await harness.press("d"); // drop A
    await harness.press("RETURN");
    await harness.waitForText("Execute rebase plan?");
    await harness.press("y");

    // B's edit-pick conflicts: the red conflict banner, never the calm EDITING
    // one, even though git wrote `edit` to the rebase `done` file.
    await harness.waitForText("UU src/app.ts");
    await harness.waitForText("REBASING — m for options");
    expect(harness.screen()).not.toContain("EDITING");

    // Stage the resolution: the file leaves UU, but the banner must NOT flip to
    // a false EDITING (there is no `amend` marker — HEAD is the parent).
    await harness.press("2"); // files panel
    await harness.press("<"); // select the conflicted entry
    await harness.press(" "); // stage it whole (marks resolved)
    await harness.waitForGone("UU src/app.ts");
    expect(harness.screen()).not.toContain("EDITING");
    expect(harness.screen()).toContain("REBASING");
  });

  test("cancel with esc leaves history untouched", async () => {
    const repo = await openPlanFromAlpha();
    const before = repo.git("rev-parse HEAD").trim();
    await harness!.press("d"); // stage an edit in the plan
    await harness!.waitForText("removed");
    await harness!.press("ESCAPE");
    await harness!.waitForGone("Rebase plan:");
    expect(repo.git("rev-parse HEAD").trim()).toBe(before);
  });

  test("squashing the oldest commit is refused with a notice", async () => {
    const repo = await openPlanFromAlpha();
    await harness!.press("j"); // beta
    await harness!.press("j"); // alpha (oldest in the plan)
    await harness!.press("s");
    await harness!.press("RETURN");
    await harness!.waitForText("cannot squash the oldest commit");
    expect(subjects(repo)).toEqual([
      "initial commit",
      "commit alpha",
      "commit beta",
      "commit gamma",
    ]);
  });
});
