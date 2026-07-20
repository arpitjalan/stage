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

afterEach(async () => {
  await harness?.dispose();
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
    await harness.press("<"); // top = commit beta (newest)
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

  test("a prompt chain (menu → input) collects answers, then previews + runs", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands, errors } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{form.kind}}-{{form.name}} > out.txt",
        prompts: [
          {
            type: "menu",
            key: "kind",
            title: "Branch kind?",
            options: [{ value: "feature" }, { value: "hotfix" }],
          },
          { type: "input", key: "name", title: "Branch name?" },
        ],
      },
    ]);
    expect(errors).toEqual([]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });

    // Prompt 1: the menu. Move to the second option, pick it.
    await harness.waitForText("Branch kind?");
    await harness.press("j"); // → hotfix
    await harness.press("RETURN");

    // Prompt 2: the input. The menu is gone (single slot never holds two).
    await harness.waitForText("Branch name?");
    expect(harness.screen()).not.toContain("Branch kind?");
    await harness.type("cool thing");
    await harness.press("RETURN");

    // Preview shows BOTH answers resolved and auto-quoted.
    const preview = await harness.waitForText("Run this command?");
    expect(preview).toContain("echo 'hotfix'-'cool thing'");

    await harness.press("y");
    await harness.waitForText("command finished");
    expect(fs.readFileSync(path.join(repo.root, "out.txt"), "utf8").trim()).toBe(
      "hotfix-cool thing",
    );
  });

  test("cancelling mid-chain aborts cleanly — no run, no leaked modal", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{form.name}} > out.txt",
        prompts: [{ type: "input", key: "name", title: "Branch name?" }],
      },
    ]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    await harness.waitForText("Branch name?");
    await harness.press("ESCAPE");

    // The modal is gone and nothing ran; the app is back to normal input.
    await harness.waitForGone("Branch name?");
    expect(harness.screen()).not.toContain("Run this command?");
    expect(fs.existsSync(path.join(repo.root, "out.txt"))).toBe(false);
  });

  test("the run preview needs an explicit y — a stray Enter does not execute it", async () => {
    // Guards the chain safety invariant: Enter advances/submits prompts, so it
    // must NOT double as "run" on the preview that opens right after.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{form.name}} > out.txt",
        prompts: [{ type: "input", key: "name", title: "Branch name?" }],
      },
    ]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    await harness.waitForText("Branch name?");
    await harness.type("hello");
    await harness.press("RETURN"); // submit → opens the preview

    await harness.waitForText("Run this command?");
    await harness.press("RETURN"); // a second Enter must be inert here
    // Give any (buggy) run a chance to land, then assert nothing happened.
    await harness.press("RETURN");
    expect(harness.screen()).toContain("Run this command?");
    expect(fs.existsSync(path.join(repo.root, "out.txt"))).toBe(false);

    await harness.press("y"); // the deliberate approval
    await harness.waitForText("command finished");
    expect(fs.readFileSync(path.join(repo.root, "out.txt"), "utf8").trim()).toBe("hello");
  });

  test("an unsatisfiable selection fails fast — before any prompt opens", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // no stashes exist
    const { commands } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{selectedStash.ref}}-{{form.name}} > out.txt",
        prompts: [{ type: "input", key: "name", title: "Branch name?" }],
      },
    ]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    // The selection error surfaces immediately; the prompt chain never starts.
    await harness.waitForText("nothing selected for {{selectedStash.ref}}");
    expect(harness.screen()).not.toContain("Branch name?");
    expect(fs.existsSync(path.join(repo.root, "out.txt"))).toBe(false);
  });

  test("a confirm prompt gates: declining aborts before the preview", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo ran > out.txt",
        prompts: [{ type: "confirm", key: "sure", title: "Force push?" }],
      },
    ]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    await harness.waitForText("Force push?");
    await harness.press("n"); // decline
    await harness.waitForGone("Force push?");
    expect(harness.screen()).not.toContain("Run this command?");
    expect(fs.existsSync(path.join(repo.root, "out.txt"))).toBe(false);
  });

  test("menuFromCommand builds options from a command's stdout, then runs the pick", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands, errors } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{form.pick}} > out.txt",
        prompts: [
          {
            type: "menuFromCommand",
            key: "pick",
            title: "Pick one?",
            // Distinct strings (not branch/file names) so a match means the
            // MENU loaded — not some panel that happens to echo the same text.
            command: "printf 'alpha\\nbeta\\ngamma\\n'",
          },
        ],
      },
    ]);
    expect(errors).toEqual([]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    await harness.waitForText("Pick one?");
    // The real options replace the "running…" row once the command returns.
    await harness.waitForText("gamma", 120);
    await harness.press("j"); // alpha → beta
    await harness.press("RETURN");

    const preview = await harness.waitForText("Run this command?");
    expect(preview).toContain("echo 'beta'");
    await harness.press("y");
    await harness.waitForText("command finished");
    expect(fs.readFileSync(path.join(repo.root, "out.txt"), "utf8").trim()).toBe("beta");
  });

  test("menuFromCommand with no matching lines aborts with a notice", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{form.br}} > out.txt",
        prompts: [
          {
            type: "menuFromCommand",
            key: "br",
            title: "Pick branch?",
            command: "git branch --list zzz-nonexistent-*", // matches nothing → empty
          },
        ],
      },
    ]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    await harness.waitForText('no options for "Pick branch?"', 120);
    expect(harness.screen()).not.toContain("Run this command?");
    expect(fs.existsSync(path.join(repo.root, "out.txt"))).toBe(false);
  });

  test("menuFromCommand whose command fails aborts with the error, no run", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{form.br}} > out.txt",
        prompts: [
          {
            type: "menuFromCommand",
            key: "br",
            title: "Pick branch?",
            command: "echo boom 1>&2; exit 2",
          },
        ],
      },
    ]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    await harness.waitForText("boom", 120);
    expect(harness.screen()).not.toContain("Run this command?");
    expect(fs.existsSync(path.join(repo.root, "out.txt"))).toBe(false);
  });

  test("esc on a loaded menuFromCommand aborts the chain cleanly", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{form.pick}} > out.txt",
        prompts: [
          {
            type: "menuFromCommand",
            key: "pick",
            title: "Pick one?",
            command: "printf 'alpha\\nbeta\\ngamma\\n'",
          },
        ],
      },
    ]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    await harness.waitForText("gamma", 120); // menu loaded (options, not panel text)
    await harness.press("ESCAPE");
    await harness.waitForGone("Pick one?");
    expect(harness.screen()).not.toContain("Run this command?");
    expect(fs.existsSync(path.join(repo.root, "out.txt"))).toBe(false);
  });

  test("a menuFromCommand's command interpolates an EARLIER answer (auto-quoted)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands, errors } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{form.item}} > out.txt",
        prompts: [
          { type: "input", key: "env", title: "Which env?" },
          {
            // The env answer is interpolated (auto-quoted) into this command —
            // so the options carry it, proving the dependent flow.
            type: "menuFromCommand",
            key: "item",
            title: "Which item?",
            command: "echo {{form.env}}-alpha; echo {{form.env}}-beta",
          },
        ],
      },
    ]);
    expect(errors).toEqual([]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    await harness.waitForText("Which env?");
    await harness.type("prod");
    await harness.press("RETURN"); // runs `echo 'prod'-alpha; echo 'prod'-beta`

    await harness.waitForText("Which item?");
    await harness.waitForText("prod-beta", 120); // options built FROM the env answer
    await harness.press("RETURN"); // index 0 = prod-alpha

    const preview = await harness.waitForText("Run this command?");
    expect(preview).toContain("echo 'prod-alpha'");
    await harness.press("y");
    await harness.waitForText("command finished");
    expect(fs.readFileSync(path.join(repo.root, "out.txt"), "utf8").trim()).toBe("prod-alpha");
  });

  test("a filter splits value from label — the menu shows labels, the pick yields the value", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands, errors } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{form.rev}} > out.txt",
        prompts: [
          {
            type: "menuFromCommand",
            key: "rev",
            title: "Pick?",
            command: "printf 'r1 Alpha\\nr2 Bravo\\n'",
            filter: "^(\\S+)\\s+(.*)$", // group 1 = value (r1), group 2 = label (Alpha)
          },
        ],
      },
    ]);
    expect(errors).toEqual([]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    const loaded = await harness.waitForText("Bravo", 120); // label shown
    expect(loaded).toContain("Alpha");
    expect(loaded).not.toContain("r1"); // the value is NOT shown, only the label
    await harness.press("RETURN"); // index 0 → value r1

    const preview = await harness.waitForText("Run this command?");
    expect(preview).toContain("echo 'r1'");
    await harness.press("y");
    await harness.waitForText("command finished");
    expect(fs.readFileSync(path.join(repo.root, "out.txt"), "utf8").trim()).toBe("r1");
  });

  test("j/k during the load does not strand the menu on running…", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const { commands } = compileCustomCommands([
      {
        key: "T",
        context: "commits",
        command: "echo {{form.pick}} > out.txt",
        prompts: [
          {
            type: "menuFromCommand",
            key: "pick",
            title: "Pick?",
            // A deliberately slow command so the j lands DURING the load.
            command: "sleep 0.4; printf 'alpha\\nbeta\\n'",
          },
        ],
      },
    ]);
    harness = await launchApp(repo, { width: 170, customCommands: commands });
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("T", { shift: true });
    await harness.waitForText("running…"); // loading state up
    await harness.press("j"); // nav during load must NOT wedge the swap
    // The real options still arrive despite the mid-load keypress.
    await harness.waitForText("beta", 120);
    expect(harness.screen()).not.toContain("running…");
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
