import { describe, expect, test } from "bun:test";
import {
  parseMenuOptions,
  referencedFormKeys,
  resolveCommandTemplate,
  validateCommandTemplate,
} from "./customCommands";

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

  test("form placeholders validate against THIS command's declared prompt keys", () => {
    const keys = new Set(["kind", "name"]);
    expect(validateCommandTemplate("git checkout -b {{form.kind}}/{{form.name}}", keys)).toBeNull();
    expect(validateCommandTemplate("echo {{form.name:raw}}", keys)).toBeNull();
    // Referenced but not declared.
    expect(validateCommandTemplate("echo {{form.oops}}", keys)).toBe(
      "unknown placeholder {{form.oops}}",
    );
    // No prompts declared at all → any form ref is unknown.
    expect(validateCommandTemplate("echo {{form.name}}")).toBe("unknown placeholder {{form.name}}");
  });
});

describe("parseMenuOptions", () => {
  test("no filter — each non-blank line is its own value and label (trimmed)", () => {
    expect(parseMenuOptions("main\n  feature/x  \n\nhotfix\n")).toEqual([
      { value: "main", label: "main" },
      { value: "feature/x", label: "feature/x" },
      { value: "hotfix", label: "hotfix" },
    ]);
  });

  test("filter group 1 = value, whole line = label; non-matching lines drop", () => {
    const out = "a1b2c3 fix the bug\nd4e5f6 add feature\n(no sha here)\n";
    expect(parseMenuOptions(out, /^([0-9a-f]+) (.*)$/)).toEqual([
      { value: "a1b2c3", label: "fix the bug" }, // group 2 overrides the label
      { value: "d4e5f6", label: "add feature" },
    ]);
  });

  test("filter group 1 only — label falls back to the whole line", () => {
    expect(parseMenuOptions("main   abc123  msg\n", /^(\S+)/)).toEqual([
      { value: "main", label: "main   abc123  msg" },
    ]);
  });

  test("a group-less filter is a pure line filter (value = label = line)", () => {
    const out = "feature/a\nmain\nfeature/b\n";
    expect(parseMenuOptions(out, /feature\//)).toEqual([
      { value: "feature/a", label: "feature/a" },
      { value: "feature/b", label: "feature/b" },
    ]);
  });

  test("empty stdout yields no options", () => {
    expect(parseMenuOptions("")).toEqual([]);
    expect(parseMenuOptions("\n  \n")).toEqual([]);
  });
});

describe("referencedFormKeys", () => {
  test("collects the form keys a template interpolates, ignoring catalog ones", () => {
    expect([...referencedFormKeys("git checkout -b {{form.kind}}/{{form.name}}")]).toEqual([
      "kind",
      "name",
    ]);
    expect([...referencedFormKeys("git show {{selectedCommit.hash}} {{form.x:raw}}")]).toEqual([
      "x",
    ]);
    expect(referencedFormKeys("git fetch --all").size).toBe(0);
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

  test("form answers interpolate and are auto-quoted like selections", () => {
    const form = { kind: "feature", name: "cool thing" };
    expect(
      resolveCommandTemplate("git checkout -b {{form.kind}}/{{form.name}}", CTX, form),
    ).toEqual({ command: "git checkout -b 'feature'/'cool thing'" });
  });

  test("form answers get the same injection quoting as selection values", () => {
    const form = { msg: "$(rm -rf ~)" };
    expect(resolveCommandTemplate("git commit -m {{form.msg}}", {}, form)).toEqual({
      command: "git commit -m '$(rm -rf ~)'", // literal, never executed
    });
  });

  test("form :raw opts a typed answer out of quoting", () => {
    expect(
      resolveCommandTemplate("git log {{form.args:raw}}", {}, { args: "--oneline -n 5" }),
    ).toEqual({ command: "git log --oneline -n 5" });
  });

  test("a form placeholder with no answer errors, naming the prompt", () => {
    expect(resolveCommandTemplate("echo {{form.name}}", {}, {})).toEqual({
      error: "nothing entered for {{form.name}}",
    });
    // No form object at all is the same as no answers.
    expect(resolveCommandTemplate("echo {{form.name}}", {})).toEqual({
      error: "nothing entered for {{form.name}}",
    });
  });

  test("selection and form placeholders resolve together in one command", () => {
    expect(
      resolveCommandTemplate("git commit --fixup {{selectedCommit.hash}} -m {{form.note}}", CTX, {
        note: "wip",
      }),
    ).toEqual({ command: "git commit --fixup 'abc123' -m 'wip'" });
  });
});
