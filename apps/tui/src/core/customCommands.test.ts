import { describe, expect, test } from "bun:test";
import {
  parseMenuOptions,
  referencedFormKeys,
  resolveCommandTemplate,
  validateCommandTemplate,
} from "./customCommands";

const CTX = {
  ".SelectedCommit.Hash": "abc123",
  ".SelectedCommit.Name": "fix the bug", // lazygit's naming: Name IS the subject
  ".SelectedLocalBranch.Name": "feature/x",
  ".SelectedFile.Name": "src/a b.ts",
  ".CheckedOutBranch.Name": "main",
};

describe("validateCommandTemplate", () => {
  test("accepts lazygit's field spellings, with and without | quote", () => {
    expect(validateCommandTemplate("git cherry-pick {{.SelectedCommit.Hash}}")).toBeNull();
    expect(validateCommandTemplate("git fetch --all")).toBeNull();
    expect(validateCommandTemplate("echo {{ .SelectedLocalBranch.Name | quote }}")).toBeNull();
    // The deprecated panel-specific commit slots lazygit still documents.
    expect(validateCommandTemplate("git show {{.SelectedLocalCommit.Sha}}")).toBeNull();
  });

  test("rejects an unknown field, naming it", () => {
    // Real lazygit fields stage cannot serve are refused like any other: they
    // need an extra git call per row, so the importer reports them instead.
    expect(validateCommandTemplate("git show {{.SelectedCommit.AuthorEmail}}")).toBe(
      "unknown field {{.SelectedCommit.AuthorEmail}}",
    );
    expect(validateCommandTemplate("do {{.Nope}}")).toBe("unknown field {{.Nope}}");
  });

  test("an unsupported ACTION is refused, never passed through as text", () => {
    // Why the scanner matches `{{ … }}` loosely: the old shape-based regex left
    // anything it did not recognise as LITERAL TEXT, which would put Go template
    // control flow straight into a shell command.
    const conditional = validateCommandTemplate(
      "git {{if .SelectedFile.HasUnstagedChanges}} add {{else}} reset {{end}} x",
    );
    expect(conditional).toContain("is not supported");
    expect(conditional).toContain("{{if .SelectedFile.HasUnstagedChanges}}");
    expect(validateCommandTemplate('{{runCommand "date +%Y"}}')).toContain("is not supported");
    expect(validateCommandTemplate("{{index .PromptResponses 0}}")).toContain("is not supported");
    // Another tool's Go templates collide the same way they do in lazygit, where
    // this is equally a template error — parity, not a stage limitation.
    expect(validateCommandTemplate("docker inspect -f '{{.State.Running}}'")).toBe(
      "unknown field {{.State.Running}}",
    );
  });

  test("single braces are ordinary shell text", () => {
    expect(validateCommandTemplate("awk '{print $1}'")).toBeNull();
    expect(validateCommandTemplate("git log --format='%h %s'")).toBeNull();
  });

  test("form fields validate against THIS command's declared prompt keys", () => {
    const keys = new Set(["kind", "name"]);
    expect(
      validateCommandTemplate("git checkout -b {{.Form.kind}}/{{.Form.name}}", keys),
    ).toBeNull();
    expect(validateCommandTemplate("echo {{.Form.name | quote}}", keys)).toBeNull();
    // Referenced but not declared.
    expect(validateCommandTemplate("echo {{.Form.oops}}", keys)).toBe(
      "unknown field {{.Form.oops}}",
    );
    // No prompts declared at all → any form ref is unknown.
    expect(validateCommandTemplate("echo {{.Form.name}}")).toBe("unknown field {{.Form.name}}");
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
    expect([...referencedFormKeys("git checkout -b {{.Form.kind}}/{{.Form.name}}")]).toEqual([
      "kind",
      "name",
    ]);
    expect([
      ...referencedFormKeys("git show {{.SelectedCommit.Hash}} {{.Form.x | quote}}"),
    ]).toEqual(["x"]);
    expect(referencedFormKeys("git fetch --all").size).toBe(0);
  });
});

describe("resolveCommandTemplate", () => {
  test("interpolates RAW by default — lazygit's semantics", () => {
    expect(resolveCommandTemplate("git cherry-pick {{.SelectedCommit.Hash}}", CTX)).toEqual({
      command: "git cherry-pick abc123",
    });
    // The reason parity beat safety here: a field already inside shell quotes
    // stays correct. stage's old auto-quoting produced "commit/'abc123'" — a
    // wrong URL, silently, from a config lazygit ran fine.
    expect(resolveCommandTemplate('hub browse -- "commit/{{.SelectedCommit.Hash}}"', CTX)).toEqual({
      command: 'hub browse -- "commit/abc123"',
    });
  });

  test("| quote shell-quotes (POSIX single-quote)", () => {
    expect(resolveCommandTemplate("wc -l {{.SelectedFile.Name | quote}}", CTX)).toEqual({
      command: "wc -l 'src/a b.ts'",
    });
    const quoteInName = { ".SelectedLocalBranch.Name": "a'b`c" };
    expect(
      resolveCommandTemplate("echo {{.SelectedLocalBranch.Name | quote}}", quoteInName),
    ).toEqual({
      command: "echo 'a'\\''b`c'", // the ' is closed, escaped, reopened
    });
  });

  test("| quote is what neutralizes a repo-controlled name; bare does NOT", () => {
    // Recorded deliberately: raw-by-default IS lazygit's exposure, adopted for
    // parity (Niko, 2026-07-30). Safety is one pipe away and spelled the same as
    // there, so a config brought over behaves identically either way.
    const evil = { ".SelectedLocalBranch.Name": "$(rm -rf ~)" };
    expect(resolveCommandTemplate("git checkout {{.SelectedLocalBranch.Name}}", evil)).toEqual({
      command: "git checkout $(rm -rf ~)",
    });
    expect(
      resolveCommandTemplate("git checkout {{.SelectedLocalBranch.Name | quote}}", evil),
    ).toEqual({ command: "git checkout '$(rm -rf ~)'" });
  });

  test("multiple fields, whitespace tolerance, and lazygit's pipe spacings", () => {
    expect(
      resolveCommandTemplate(
        "git commit -m {{ .SelectedCommit.Name|quote }} # {{.CheckedOutBranch.Name}}",
        CTX,
      ),
    ).toEqual({ command: "git commit -m 'fix the bug' # main" });
  });

  test("a brace-wrapped action is refused — as Go refuses it", () => {
    // `stash@{{{.Index}}}` looks like the obvious way to build `stash@{2}`, and it
    // is a PARSE ERROR in text/template ('unexpected "{" in command' — probed
    // against Go itself), so lazygit cannot run it either. Refusing is parity;
    // the workaround is the same one lazygit users need.
    expect(
      resolveCommandTemplate("git stash apply stash@{{{.SelectedStashEntry.Index}}}", {
        ".SelectedStashEntry.Index": "2",
      }),
    ).toEqual({ error: "{{{.SelectedStashEntry.Index}} is not supported" });
    expect(
      resolveCommandTemplate('git stash apply stash@"{"{{.SelectedStashEntry.Index}}"}"', {
        ".SelectedStashEntry.Index": "2",
      }),
    ).toEqual({ command: 'git stash apply stash@"{"2"}"' });
  });

  test("a field with no current value errors, naming what to select", () => {
    expect(resolveCommandTemplate("git cherry-pick {{.SelectedCommit.Hash}}", {})).toEqual({
      error: "nothing selected for {{.SelectedCommit.Hash}}",
    });
    // The first missing one is reported.
    expect(
      resolveCommandTemplate("{{.SelectedFile.Name}} {{.SelectedLocalBranch.Name}}", {
        ".SelectedLocalBranch.Name": "main",
      }),
    ).toEqual({ error: "nothing selected for {{.SelectedFile.Name}}" });
  });

  test("a command with no fields resolves to itself", () => {
    expect(resolveCommandTemplate("git fetch --all --prune", CTX)).toEqual({
      command: "git fetch --all --prune",
    });
  });

  test("form answers follow the same raw/quote rule as selections", () => {
    const form = { kind: "feature", name: "cool thing" };
    expect(
      resolveCommandTemplate("git checkout -b {{.Form.kind}}/{{.Form.name | quote}}", CTX, form),
    ).toEqual({ command: "git checkout -b feature/'cool thing'" });
    // Raw is what lets a multi-word answer expand to several arguments.
    expect(
      resolveCommandTemplate("git log {{.Form.args}}", {}, { args: "--oneline -n 5" }),
    ).toEqual({ command: "git log --oneline -n 5" });
  });

  test("a form field with no answer errors, naming the prompt", () => {
    expect(resolveCommandTemplate("echo {{.Form.name}}", {}, {})).toEqual({
      error: "nothing entered for {{.Form.name}}",
    });
    // No form object at all is the same as no answers.
    expect(resolveCommandTemplate("echo {{.Form.name}}", {})).toEqual({
      error: "nothing entered for {{.Form.name}}",
    });
  });

  test("an unsupported action is an error at RUN time too, not silent text", () => {
    // Load-time validation is the gate, but resolve must not be the weak link: a
    // template reaching it unvalidated (a future call site) still refuses.
    expect(resolveCommandTemplate("git {{if .X}} add {{end}}", CTX)).toEqual({
      error: "{{if .X}} is not supported",
    });
  });

  test("selection and form fields resolve together in one command", () => {
    expect(
      resolveCommandTemplate(
        "git commit --fixup {{.SelectedCommit.Hash}} -m {{.Form.note | quote}}",
        CTX,
        { note: "wip" },
      ),
    ).toEqual({ command: "git commit --fixup abc123 -m 'wip'" });
  });
});
