import { describe, expect, test } from "bun:test";
import { resolveCommandTemplate, validateCommandTemplate } from "./customCommands";

const CTX = {
  "selectedCommit.hash": "abc123",
  "selectedCommit.subject": "fix the bug",
  selectedBranch: "feature/x",
  "selectedFile.path": "src/a b.ts",
  currentBranch: "main",
};

describe("validateCommandTemplate", () => {
  test("accepts known placeholders and plain commands", () => {
    expect(validateCommandTemplate("git cherry-pick {{selectedCommit.hash}}")).toBeNull();
    expect(validateCommandTemplate("git fetch --all")).toBeNull();
    expect(validateCommandTemplate("echo {{selectedBranch:raw}}")).toBeNull();
  });

  test("rejects an unknown placeholder, naming it", () => {
    expect(validateCommandTemplate("git show {{selectedCommit.author}}")).toBe(
      "unknown placeholder {{selectedCommit.author}}",
    );
    expect(validateCommandTemplate("do {{nope}}")).toBe("unknown placeholder {{nope}}");
  });

  test("leaves non-placeholder braces as literal text", () => {
    // No word char after {{, or math-like content: not a placeholder → literal.
    expect(validateCommandTemplate("echo {{1+1}}")).toBeNull();
    expect(validateCommandTemplate("awk '{print $1}'")).toBeNull();
  });
});

describe("resolveCommandTemplate", () => {
  test("auto-quotes each interpolated value (POSIX single-quote)", () => {
    expect(resolveCommandTemplate("git cherry-pick {{selectedCommit.hash}}", CTX)).toEqual({
      command: "git cherry-pick 'abc123'",
    });
    // A path with a space is safely one argument.
    expect(resolveCommandTemplate("wc -l {{selectedFile.path}}", CTX)).toEqual({
      command: "wc -l 'src/a b.ts'",
    });
  });

  test("quoting neutralizes shell injection from repo-controlled names", () => {
    const evil = { selectedBranch: "$(rm -rf ~)" };
    expect(resolveCommandTemplate("git checkout {{selectedBranch}}", evil)).toEqual({
      command: "git checkout '$(rm -rf ~)'", // literal, never executed
    });
    const quoteInName = { selectedBranch: "a'b`c" };
    expect(resolveCommandTemplate("echo {{selectedBranch}}", quoteInName)).toEqual({
      command: "echo 'a'\\''b`c'", // the ' is closed, escaped, reopened
    });
  });

  test(":raw interpolates unquoted (the explicit opt-out)", () => {
    expect(resolveCommandTemplate("git log {{selectedBranch:raw}}", CTX)).toEqual({
      command: "git log feature/x",
    });
  });

  test("multiple placeholders and whitespace tolerance", () => {
    expect(
      resolveCommandTemplate("git commit -m {{ selectedCommit.subject }} # {{currentBranch}}", CTX),
    ).toEqual({ command: "git commit -m 'fix the bug' # 'main'" });
  });

  test("a placeholder with no current value errors, naming what to select", () => {
    expect(resolveCommandTemplate("git cherry-pick {{selectedCommit.hash}}", {})).toEqual({
      error: "nothing selected for {{selectedCommit.hash}}",
    });
    // The first missing one is reported.
    expect(
      resolveCommandTemplate("{{selectedFile.path}} {{selectedBranch}}", {
        selectedBranch: "main",
      }),
    ).toEqual({ error: "nothing selected for {{selectedFile.path}}" });
  });

  test("a command with no placeholders resolves to itself", () => {
    expect(resolveCommandTemplate("git fetch --all --prune", CTX)).toEqual({
      command: "git fetch --all --prune",
    });
  });
});
