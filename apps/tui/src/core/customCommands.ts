/**
 * Custom-command templating — lazygit's own template surface, so a lazygit
 * user's `command:` strings are valid here VERBATIM.
 *
 * `{{ .SelectedFile.Name }}` interpolates raw and `{{ .SelectedFile.Name | quote }}`
 * shell-quotes, exactly as lazygit does (its `quote` template func). stage used
 * to invert this — auto-quote with a `:raw` opt-out — which was safer but meant
 * every imported command needed rewriting, and silently broke a placeholder that
 * already sat inside shell quotes (`hub browse -- "commit/{{.Hash}}"` became
 * `"commit/'abc'"`). Parity won: the exposure is the one their config already
 * had, and `| quote` is right there.
 *
 * NOT lazygit's engine, only its syntax: this is a scanner, not Go
 * text/template. There is no `{{if}}`, `{{range}}`, `{{index}}` or `runCommand`,
 * and an action that is not a supported field (optionally piped through `quote`)
 * is a LOUD config error — never passed through as literal text, which would put
 * `{{if …}}` into a shell command.
 *
 * Templates are validated statically at config load (unknown field = refuse the
 * whole config) and resolved against the live selection at run time (nothing
 * selected = named error).
 */

import { shellQuote } from "./shell";

/**
 * The field catalog: every path a command template may interpolate, spelled as
 * lazygit spells it. Each resolves against the CURRENT selection when the
 * command runs; a field with no value then (no commit selected, say) is a
 * run-time error naming what to select.
 *
 * Fields are globally available regardless of the command's panel context,
 * matching lazygit — a files command may reference the selected commit.
 *
 * This is lazygit's vocabulary INTERSECTED with what stage can serve from data
 * the panels already load. lazygit exposes 62 leaf fields; the ones missing here
 * either need an extra git call per row (`Commit.AuthorEmail`,
 * `Branch.Subject`, `Branch.CommitHash`), describe lazygit's own rendering
 * (`DisplayString`, `ExtraInfo`, `Status`, `Action`), or are booleans that are
 * only useful with the `{{if}}` this scanner does not have. The importer reports
 * a command that names one instead of guessing.
 */
export const COMMAND_PLACEHOLDERS = [
  ".SelectedFile.Name",
  ".SelectedFile.PreviousName",
  ".SelectedFile.ShortStatus",
  // lazygit's files panel exposes the path twice: SelectedPath is the cursor's
  // path whether or not it is a file (a collapsed directory row has one).
  ".SelectedPath",
  ".SelectedCommit.Hash",
  ".SelectedCommit.Sha", // lazygit's own deprecated alias for Hash
  ".SelectedCommit.Name", // the SUBJECT, in lazygit's naming
  ".SelectedCommit.AuthorName",
  // lazygit keeps three panel-specific commit slots and deprecates them in
  // favour of SelectedCommit. stage has one selected commit-ish at a time, so
  // all three resolve to it — which is what they mean in every context where
  // the user could have pressed the key.
  ".SelectedLocalCommit.Hash",
  ".SelectedLocalCommit.Sha",
  ".SelectedLocalCommit.Name",
  ".SelectedLocalCommit.AuthorName",
  ".SelectedReflogCommit.Hash",
  ".SelectedReflogCommit.Sha",
  ".SelectedReflogCommit.Name",
  ".SelectedReflogCommit.AuthorName",
  ".SelectedSubCommit.Hash",
  ".SelectedSubCommit.Sha",
  ".SelectedSubCommit.Name",
  ".SelectedSubCommit.AuthorName",
  ".SelectedLocalBranch.Name",
  ".SelectedLocalBranch.UpstreamRemote",
  ".SelectedLocalBranch.UpstreamBranch",
  ".CheckedOutBranch.Name",
  ".SelectedRemote.Name",
  ".SelectedRemoteBranch.Name",
  ".SelectedRemoteBranch.RemoteName",
  ".SelectedTag.Name",
  ".SelectedStashEntry.Index",
  ".SelectedStashEntry.Name",
  ".SelectedWorktree.Name",
  ".SelectedWorktree.Path",
  ".SelectedSubmodule.Name",
  ".SelectedSubmodule.Path",
  // stage-only: lazygit has no field for it because it chdirs to the repo root
  // before running. stage does too, so this is for commands that need the path
  // as an ARGUMENT.
  ".RepoRoot",
] as const;

export type CommandPlaceholder = (typeof COMMAND_PLACEHOLDERS)[number];

/** Live values keyed by placeholder path; a missing/undefined key means the
 *  corresponding thing isn't selected right now. */
export type CommandContext = Partial<Record<CommandPlaceholder, string>>;

const KNOWN = new Set<string>(COMMAND_PLACEHOLDERS);

/**
 * Every `{{ … }}` action in the template, matched WHOLE — the body is captured
 * loosely on purpose so an unsupported action (`{{if …}}`, `{{index …}}`,
 * `{{runCommand "…"}}`) is still SEEN and can be refused. A shape-based regex
 * would leave those as literal text, i.e. inside the shell command.
 *
 * `[^}]*` rather than a lazy `.*?`: a Go template action cannot contain `}`. It
 * also makes `stash@{{{.Index}}}` scan as the body `{.Index`, which is refused —
 * matching Go, where that string is a parse error ("unexpected \"{\" in
 * command", probed against text/template). A brace-wrapped action needs the same
 * workaround here as there: `stash@"{"{{.Index}}"}"`.
 */
const ACTION = /\{\{([^}]*)\}\}/g;

/** A supported action body: a field path, optionally piped through `quote`. */
const FIELD_ACTION = /^\s*(\.[\w.]+)\s*(?:\|\s*quote\s*)?$/;

/** Whether that body ended in `| quote` — lazygit's own shell-quoting func. */
const QUOTED = /\|\s*quote\s*$/;

interface ParsedAction {
  /** The whole `{{ … }}` token, so an error can quote the source. */
  token: string;
  /** The field path (`.SelectedFile.Name`), or null for an unsupported action. */
  field: string | null;
  quoted: boolean;
}

function scanActions(template: string): ParsedAction[] {
  return [...template.matchAll(ACTION)].map((match) => {
    const body = match[1] ?? "";
    const field = FIELD_ACTION.exec(body);
    return {
      token: match[0],
      field: field?.[1] ?? null,
      quoted: field !== null && QUOTED.test(body),
    };
  });
}

/** lazygit's prompt-answer namespace: a prompt with `key: Branch` is read as
 *  `{{.Form.Branch}}`. */
const FORM_PREFIX = ".Form.";

/**
 * Static validation (no selection needed): every action must be a known field,
 * optionally piped through `quote`. Returns an error string for the first bad
 * one, or null when the template is sound. Run at config load, all-or-nothing.
 *
 * An UNSUPPORTED action is an error, not literal text — `{{if …}}` passed
 * through would end up in the shell. The message names the construct so a
 * lazygit user reading it knows it is a missing feature, not a typo.
 *
 * `formKeys`, when given, is the set of prompt keys THIS command declares: a
 * `{{.Form.X}}` action is command-scoped and must name a declared prompt (unlike
 * the global catalog). Omit it to reject every `{{.Form.*}}` outright (a command
 * with no prompts cannot reference form answers).
 */
export function validateCommandTemplate(
  template: string,
  formKeys?: ReadonlySet<string>,
): string | null {
  for (const { token, field } of scanActions(template)) {
    if (field === null) {
      return `${token} is not supported (a field, optionally "| quote", is all stage's templater reads)`;
    }
    if (field.startsWith(FORM_PREFIX)) {
      const key = field.slice(FORM_PREFIX.length);
      if (!formKeys?.has(key)) {
        return `unknown field ${token}`;
      }
    } else if (!KNOWN.has(field)) {
      return `unknown field ${token}`;
    }
  }
  return null;
}

/** The set of prompt keys a template actually interpolates ({{.Form.X}} → "X"),
 *  so compile can flag a declared-but-unused prompt. */
export function referencedFormKeys(template: string): Set<string> {
  const keys = new Set<string>();
  for (const { field } of scanActions(template)) {
    if (field?.startsWith(FORM_PREFIX)) {
      keys.add(field.slice(FORM_PREFIX.length));
    }
  }
  return keys;
}

/**
 * Resolve a template against the live selection (and, for a command with
 * prompts, the collected `form` answers keyed by prompt key).
 *
 * Values interpolate RAW unless the action pipes through `quote` — lazygit's
 * semantics, including for form answers, so a template someone brought over
 * behaves identically here. Returns the resolved command, or an error when a
 * field is unknown (should have been caught at load) or has no current value
 * (names what to select / which prompt was empty).
 */
export function resolveCommandTemplate(
  template: string,
  context: CommandContext,
  form?: Record<string, string>,
): { command: string } | { error: string } {
  let error: string | null = null;
  const command = template.replace(ACTION, (token) => {
    const [action] = scanActions(token);
    if (!action || action.field === null) {
      error ??= `${token} is not supported`;
      return "";
    }
    const { field, quoted } = action;
    let value: string | undefined;
    if (field.startsWith(FORM_PREFIX)) {
      const key = field.slice(FORM_PREFIX.length);
      value = form?.[key];
      if (value === undefined) {
        error ??= `nothing entered for ${token}`;
        return "";
      }
    } else if (!KNOWN.has(field)) {
      error ??= `unknown field ${token}`;
      return "";
    } else {
      value = context[field as CommandPlaceholder];
      if (value === undefined) {
        error ??= `nothing selected for ${token}`;
        return "";
      }
    }
    return quoted ? shellQuote(value) : value;
  });
  return error === null ? { command } : { error };
}

export interface MenuOption {
  value: string;
  label: string;
}

/**
 * Turn a menuFromCommand's stdout into menu options. Lines are trimmed and
 * blank lines dropped. Without a filter, each line is its own value AND label.
 * With a filter regex: a non-matching line is dropped, and on a match capture
 * group 1 (if it participated) is the value — else the whole line, so a
 * group-less pattern like `feature/` acts as a pure line filter — while group 2
 * (if present) is the label, else the whole trimmed line. So `git branch -v`
 * filtered by `^(\S+)` shows the full row but yields the bare name.
 *
 * `filter` must be non-global: a `g`-flagged regex carries `lastIndex` state
 * across the per-line `exec` calls and would skip lines. compileCustomCommands
 * builds it without flags.
 */
export function parseMenuOptions(stdout: string, filter?: RegExp): MenuOption[] {
  const options: MenuOption[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    if (filter === undefined) {
      options.push({ value: line, label: line });
      continue;
    }
    const match = filter.exec(line);
    if (match === null) {
      continue;
    }
    options.push({ value: match[1] ?? line, label: match[2]?.trim() || line });
  }
  return options;
}
