import { describe, expect, test } from "bun:test";
import { CLI_COMMANDS, CLI_OPTIONS, CliError, HELP_TEXT, readArgs } from "./cli";

describe("readArgs", () => {
  test("no arguments launches the tui", () => {
    expect(readArgs([])).toEqual({
      theme: undefined,
      help: false,
      version: false,
      update: false,
      import: false,
      importFrom: undefined,
      licenses: false,
    });
  });

  test("--licenses is a flag with no short form", () => {
    expect(readArgs(["--licenses"]).licenses).toBe(true);
    expect(readArgs([]).licenses).toBe(false);
  });

  test("--theme takes a value in both forms", () => {
    expect(readArgs(["--theme", "github-light-default"]).theme).toBe("github-light-default");
    expect(readArgs(["--theme=github-light-default"]).theme).toBe("github-light-default");
    expect(readArgs(["-t", "github-light-default"]).theme).toBe("github-light-default");
  });

  test("boolean flags and their short forms", () => {
    expect(readArgs(["--version"]).version).toBe(true);
    expect(readArgs(["-v"]).version).toBe(true);
    expect(readArgs(["--help"]).help).toBe(true);
    expect(readArgs(["-h"]).help).toBe(true);
  });

  test("update is a command, not a flag", () => {
    expect(readArgs(["update"]).update).toBe(true);
    expect(readArgs(["update", "--theme", "x"])).toMatchObject({ update: true, theme: "x" });
  });

  test("--import's path is optional", () => {
    expect(readArgs(["--import"])).toMatchObject({ import: true, importFrom: undefined });
    expect(readArgs(["--import", "~/lg.yml"])).toMatchObject({
      import: true,
      importFrom: "~/lg.yml",
    });
  });

  // The hand-rolled loop accepted all four of these silently: a typo'd flag was
  // skipped, a valueless --theme swallowed the NEXT flag, and --theme=x never
  // matched at all.
  test("a typo'd flag is an error, not a silent no-op", () => {
    expect(() => readArgs(["--thmee", "dark"])).toThrow(CliError);
    expect(() => readArgs(["--thmee", "dark"])).toThrow(/unknown option/i);
  });

  test("a value-taking flag with no value is an error", () => {
    expect(() => readArgs(["--theme"])).toThrow(CliError);
    expect(() => readArgs(["--theme", "--version"]).theme).not.toBe("--version");
  });

  test("an unknown command is an error", () => {
    expect(() => readArgs(["updaet"])).toThrow(/unknown command 'updaet'/);
  });

  test("a stray extra argument is an error", () => {
    expect(() => readArgs(["update", "please"])).toThrow(/unexpected argument 'please'/);
  });

  test("errors point at --help", () => {
    expect(() => readArgs(["--nope"])).toThrow(/try --help/);
  });
});

// The footer and help modal derive from KEY_BINDINGS for exactly this reason;
// the CLI's help is still a string, so pin it to the parser instead.
describe("HELP_TEXT matches the parser", () => {
  test("every option is documented", () => {
    for (const [name, spec] of Object.entries(CLI_OPTIONS)) {
      expect(HELP_TEXT).toContain(`--${name}`);
      if ("short" in spec) expect(HELP_TEXT).toContain(`-${spec.short}`);
    }
  });

  test("every command is documented", () => {
    for (const command of CLI_COMMANDS) expect(HELP_TEXT).toContain(command);
  });

  test("every flag the help claims is real", () => {
    const claimed = new Set(
      [...HELP_TEXT.matchAll(/--([a-z][a-z-]*)/g)].map((match) => match[1] as string),
    );
    for (const name of claimed) expect(Object.keys(CLI_OPTIONS)).toContain(name);
  });
});
