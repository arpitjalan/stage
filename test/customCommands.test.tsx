/**
 * Custom commands end-to-end through the real <App>: a config-defined command
 * binds a key in its panel, previews the RESOLVED (auto-quoted) command before
 * running, and executes against the current selection — asserted on the real
 * frame and the real filesystem.
 */

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { compileCustomCommands } from "../src/ui/customCommands";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedCommit,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(() => {
  harness?.dispose();
  harness = null;
});

describe("custom commands", () => {
  test("previews the resolved command, then runs it against the selection", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "a.txt", "a\n", "commit alpha");
    seedCommit(repo, "b.txt", "b\n", "commit beta");
    const { commands, errors } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{selectedCommit.hash}} > out.txt",
        description: "record sha",
      },
    ]);
    expect(errors).toEqual([]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("commit beta");

    await harness.press("4"); // commits panel
    await harness.press("g"); // top = commit beta (newest)
    await harness.press("T", { shift: true });

    // The preview shows the RESOLVED command, sha auto-quoted.
    const betaSha = repo.git("rev-parse HEAD").trim();
    const preview = await harness.waitForText("Run this command?");
    // The sha is auto-quoted in the preview (the modal may clip the tail).
    expect(preview).toContain(`echo '${betaSha}'`);

    await harness.press("y");
    await harness.waitForText("command finished");
    // It ran against the selected commit.
    expect(fs.readFileSync(path.join(repo.root, "out.txt"), "utf8").trim()).toBe(betaSha);
  });

  test("cancelling the preview does not run the command", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands } = compileCustomCommands([
      { key: "T", context: "commits", command: "echo ran > out.txt" },
    ]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    await harness.waitForText("Run this command?");
    await harness.press("n");
    await harness.waitForGone("Run this command?");
    expect(fs.existsSync(path.join(repo.root, "out.txt"))).toBe(false);
  });

  test("a placeholder with nothing selected errors instead of running", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // no stashes exist
    const { commands } = compileCustomCommands([
      { key: "Z", context: "commits", command: "echo {{selectedStash.ref}} > out.txt" },
    ]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("Z", { shift: true });
    await harness.waitForText("nothing selected for {{selectedStash.ref}}");
    expect(harness.screen()).not.toContain("Run this command?");
    expect(fs.existsSync(path.join(repo.root, "out.txt"))).toBe(false);
  });

  test("a custom key shadows the built-in in its context", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "a.txt", "a\n", "second");
    // `d` is drop in the commits panel; a custom command on `d` must win there.
    const { commands } = compileCustomCommands([
      { key: "d", context: "commits", command: "echo shadowed > out.txt" },
    ]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("second");

    await harness.press("4");
    await harness.press("d");
    // The custom preview, not the "Drop commit?" confirm.
    await harness.waitForText("Run this command?");
    expect(harness.screen()).not.toContain("Drop commit?");
  });
});
