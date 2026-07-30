import { describe, expect, test } from "bun:test";
import { compileCustomCommands } from "./customCommands";

describe("compileCustomCommands", () => {
  test("compiles valid entries and defaults output to none", () => {
    const { commands, errors } = compileCustomCommands([
      { key: "P", context: "commits", command: "git cherry-pick {{.SelectedCommit.Hash}}" },
      {
        key: "<c-o>",
        context: "branches",
        command: "gh pr create --head {{.CheckedOutBranch.Name}}",
        output: "terminal",
        description: "open PR",
      },
    ]);
    expect(errors).toEqual([]);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toMatchObject({
      id: "custom.0",
      context: "commits",
      output: "none",
      keys: [{ char: "p", shift: true }],
      label: "git cherry-pick {{.SelectedCommit.Hash}}",
    });
    expect(commands[1]).toMatchObject({ id: "custom.1", output: "terminal", label: "open PR" });
  });

  test("collects per-entry errors and keeps the good ones", () => {
    const { commands, errors } = compileCustomCommands([
      { key: "x", context: "commits", command: "git show {{.SelectedCommit.Hash}}" }, // ok
      { key: "y", context: "staging", command: "echo hi" }, // bad context (isolated mode)
      { key: "<nope>", context: "files", command: "echo hi" }, // bad key
      { key: "z", context: "files", command: "echo {{.SelectedCommit.AuthorEmail}}" }, // bad placeholder
    ]);
    expect(commands.map((c) => c.id)).toEqual(["custom.0"]); // only the valid one
    expect(errors).toHaveLength(3);
    expect(errors[0]).toContain('cannot bind in context "staging"');
    expect(errors[1]).toContain('invalid key "<nope>"');
    expect(errors[2]).toContain("unknown field {{.SelectedCommit.AuthorEmail}}");
  });

  test("refuses to bind Ctrl+C (the un-shadowable quit)", () => {
    const { commands, errors } = compileCustomCommands([
      { key: "<c-c>", context: "global", command: "echo nope" },
    ]);
    expect(commands).toEqual([]);
    expect(errors[0]).toContain("cannot bind Ctrl+C");
  });

  test("indexes ids by position so a skipped entry doesn't shift later ids", () => {
    const { commands } = compileCustomCommands([
      { key: "<bad>", context: "files", command: "echo a" }, // index 0, dropped
      { key: "b", context: "files", command: "echo b" }, // index 1
    ]);
    expect(commands).toHaveLength(1);
    expect(commands[0]!.id).toBe("custom.1"); // keeps its config position
  });

  test("undefined config yields no commands", () => {
    expect(compileCustomCommands(undefined)).toEqual({ commands: [], errors: [] });
  });

  test("a no-prompt command compiles with an empty prompt chain", () => {
    const { commands } = compileCustomCommands([
      { key: "x", context: "commits", command: "git show {{.SelectedCommit.Hash}}" },
    ]);
    expect(commands[0]!.prompts).toEqual([]);
  });

  test("compiles a full prompt chain (menu + input) with form placeholders", () => {
    const { commands, errors } = compileCustomCommands([
      {
        key: "b",
        context: "branches",
        command: "git checkout -b {{.Form.kind}}/{{.Form.name}}",
        prompts: [
          {
            type: "menu",
            key: "kind",
            title: "Type?",
            options: [{ value: "feature" }, { value: "hotfix", label: "Hot fix" }],
          },
          { type: "input", key: "name", title: "Name?" },
        ],
      },
    ]);
    expect(errors).toEqual([]);
    expect(commands[0]!.prompts).toEqual([
      {
        type: "menu",
        key: "kind",
        title: "Type?",
        // label defaults to value when absent.
        options: [
          { value: "feature", label: "feature" },
          { value: "hotfix", label: "Hot fix" },
        ],
      },
      { type: "input", key: "name", title: "Name?" },
    ]);
  });

  test("a confirm prompt is a gate — its key may go unreferenced", () => {
    const { commands, errors } = compileCustomCommands([
      {
        key: "d",
        context: "commits",
        command: "git reset --hard {{.SelectedCommit.Hash}}",
        prompts: [{ type: "confirm", key: "sure", title: "Really?" }],
      },
    ]);
    expect(errors).toEqual([]);
    expect(commands[0]!.prompts).toEqual([{ type: "confirm", key: "sure", title: "Really?" }]);
  });

  test("rejects an unknown prompt type", () => {
    const { commands, errors } = compileCustomCommands([
      {
        key: "x",
        context: "commits",
        command: "echo hi",
        prompts: [{ type: "slider", key: "n", title: "?" }],
      },
    ]);
    expect(commands).toEqual([]);
    expect(errors[0]).toContain('invalid prompt type "slider"');
  });

  test("rejects a bad prompt key and a duplicate key", () => {
    expect(
      compileCustomCommands([
        {
          key: "x",
          context: "commits",
          command: "echo {{.Form.a}}",
          prompts: [{ type: "input", key: "a b", title: "?" }],
        },
      ]).errors[0],
    ).toContain('invalid prompt key "a b"');
    expect(
      compileCustomCommands([
        {
          key: "x",
          context: "commits",
          command: "echo {{.Form.a}}",
          prompts: [
            { type: "input", key: "a", title: "?" },
            { type: "input", key: "a", title: "?" },
          ],
        },
      ]).errors[0],
    ).toContain('duplicate prompt key "a"');
  });

  test("rejects a menu with no options", () => {
    const { errors } = compileCustomCommands([
      {
        key: "x",
        context: "commits",
        command: "echo {{.Form.k}}",
        prompts: [{ type: "menu", key: "k", title: "?" }],
      },
    ]);
    expect(errors[0]).toContain('menu prompt "k" has no options');
  });

  test("rejects a command referencing an undeclared form key", () => {
    const { errors } = compileCustomCommands([
      {
        key: "x",
        context: "commits",
        command: "echo {{.Form.name}}",
        prompts: [{ type: "input", key: "other", title: "?" }],
      },
    ]);
    expect(errors[0]).toContain("unknown field {{.Form.name}}");
  });

  test("rejects a data prompt whose answer is never used", () => {
    const { errors } = compileCustomCommands([
      {
        key: "x",
        context: "commits",
        command: "git fetch",
        prompts: [{ type: "input", key: "unused", title: "?" }],
      },
    ]);
    expect(errors[0]).toContain('prompt "unused" is never used');
  });

  test("compiles a menuFromCommand prompt, compiling its filter to a RegExp", () => {
    const { commands, errors } = compileCustomCommands([
      {
        key: "b",
        context: "global",
        command: "git checkout {{.Form.branch}}",
        prompts: [
          {
            type: "menuFromCommand",
            key: "branch",
            title: "Checkout?",
            command: "git branch --format='%(refname:short)'",
            filter: "^(\\S+)",
          },
        ],
      },
    ]);
    expect(errors).toEqual([]);
    const prompt = commands[0]!.prompts[0]!;
    expect(prompt).toMatchObject({
      type: "menuFromCommand",
      key: "branch",
      command: "git branch --format='%(refname:short)'",
    });
    expect((prompt as { filter: RegExp }).filter).toBeInstanceOf(RegExp);
    expect((prompt as { filter: RegExp }).filter.flags).toBe(""); // non-global
  });

  test("a menuFromCommand's command may reference EARLIER answers but not itself/later", () => {
    // remote (input) is declared before branch (menuFromCommand) → allowed.
    const ok = compileCustomCommands([
      {
        key: "b",
        context: "global",
        command: "git checkout {{.Form.branch}}",
        prompts: [
          { type: "input", key: "remote", title: "Remote?" },
          {
            type: "menuFromCommand",
            key: "branch",
            title: "Branch?",
            command: "git branch -r --list {{.Form.remote}}/*",
          },
        ],
      },
    ]);
    expect(ok.errors).toEqual([]);
    // Referencing a LATER prompt's key (or its own) is unknown at that point.
    const bad = compileCustomCommands([
      {
        key: "b",
        context: "global",
        command: "echo {{.Form.branch}} {{.Form.remote}}",
        prompts: [
          {
            type: "menuFromCommand",
            key: "branch",
            title: "Branch?",
            command: "git branch --list {{.Form.remote}}/*", // remote declared AFTER
          },
          { type: "input", key: "remote", title: "Remote?" },
        ],
      },
    ]);
    expect(bad.errors[0]).toContain("unknown field {{.Form.remote}}");
  });

  test("rejects a menuFromCommand with no command and an invalid filter regex", () => {
    expect(
      compileCustomCommands([
        {
          key: "b",
          context: "global",
          command: "echo {{.Form.x}}",
          prompts: [{ type: "menuFromCommand", key: "x", title: "?" }],
        },
      ]).errors[0],
    ).toContain('menuFromCommand prompt "x" has no command');
    expect(
      compileCustomCommands([
        {
          key: "b",
          context: "global",
          command: "echo {{.Form.x}}",
          prompts: [{ type: "menuFromCommand", key: "x", title: "?", command: "ls", filter: "(" }],
        },
      ]).errors[0],
    ).toContain("invalid filter regex");
  });

  test("a menuFromCommand answer is subject to the unused-data-prompt rule", () => {
    const { errors } = compileCustomCommands([
      {
        key: "b",
        context: "global",
        command: "git status",
        prompts: [{ type: "menuFromCommand", key: "x", title: "?", command: "git branch" }],
      },
    ]);
    expect(errors[0]).toContain('prompt "x" is never used');
  });
});
