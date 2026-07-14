import { describe, expect, test } from "bun:test";
import { compileCustomCommands } from "./customCommands";

describe("compileCustomCommands", () => {
  test("compiles valid entries and defaults output to none", () => {
    const { commands, errors } = compileCustomCommands([
      { key: "P", context: "commits", command: "git cherry-pick {{selectedCommit.hash}}" },
      {
        key: "<c-o>",
        context: "branches",
        command: "gh pr create --head {{currentBranch}}",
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
      label: "git cherry-pick {{selectedCommit.hash}}",
    });
    expect(commands[1]).toMatchObject({ id: "custom.1", output: "terminal", label: "open PR" });
  });

  test("collects per-entry errors and keeps the good ones", () => {
    const { commands, errors } = compileCustomCommands([
      { key: "x", context: "commits", command: "git show {{selectedCommit.hash}}" }, // ok
      { key: "y", context: "staging", command: "echo hi" }, // bad context (isolated mode)
      { key: "<nope>", context: "files", command: "echo hi" }, // bad key
      { key: "z", context: "files", command: "echo {{selectedCommit.author}}" }, // bad placeholder
    ]);
    expect(commands.map((c) => c.id)).toEqual(["custom.0"]); // only the valid one
    expect(errors).toHaveLength(3);
    expect(errors[0]).toContain('cannot bind in context "staging"');
    expect(errors[1]).toContain('invalid key "<nope>"');
    expect(errors[2]).toContain("unknown placeholder {{selectedCommit.author}}");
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
});
