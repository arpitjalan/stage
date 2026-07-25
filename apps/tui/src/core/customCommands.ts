/**
 * Custom-command templating — user-defined shell commands with placeholders
 * interpolated from the current selection. Unlike lazygit, placeholders are
 * AUTO-QUOTED by default (POSIX single-quote, injection-safe on repo-controlled
 * ref/file names); an explicit `:raw` suffix opts out. Templates are validated
 * statically at config load (unknown placeholder = loud failure) and resolved
 * against the live selection at run time (nothing selected = named error).
 */

import { shellQuote } from "./shell";

/**
 * The placeholder catalog: every path a command template may interpolate. Each
 * resolves against the CURRENT selection when the command runs; a placeholder
 * with no value then (e.g. no commit selected) is a run-time error. Placeholders
 * are globally available regardless of the command's panel context, matching
 * lazygit — a files command can reference the selected commit.
 */
export const COMMAND_PLACEHOLDERS = [
  "selectedCommit.hash",
  "selectedCommit.subject",
  "selectedBranch",
  "selectedFile.path",
  "selectedStash.ref",
  "currentBranch",
  "repoRoot",
] as const;

export type CommandPlaceholder = (typeof COMMAND_PLACEHOLDERS)[number];

/** Live values keyed by placeholder path; a missing/undefined key means the
 *  corresponding thing isn't selected right now. */
export type CommandContext = Partial<Record<CommandPlaceholder, string>>;

const KNOWN = new Set<string>(COMMAND_PLACEHOLDERS);

// `{{ name }}` or `{{ name:raw }}`. Names are dotted word chars; `:raw` (which
// starts with a non-word `:`) is caught after the greedy name. A `{{ … }}` that
// does not match this shape is left as literal text.
const PLACEHOLDER = /\{\{\s*([\w.]+)\s*(:raw)?\s*\}\}/g;

interface ParsedPlaceholder {
  name: string;
  raw: boolean;
}

function scanPlaceholders(template: string): ParsedPlaceholder[] {
  return [...template.matchAll(PLACEHOLDER)].map((match) => ({
    name: match[1]!,
    raw: match[2] === ":raw",
  }));
}

const FORM_PREFIX = "form.";

/**
 * Static validation (no selection needed): every placeholder must be in the
 * catalog. Returns an error string for the first unknown placeholder, or null
 * when the template is sound. Run at config load, all-or-nothing.
 *
 * `formKeys`, when given, is the set of prompt keys THIS command declares:
 * a `{{form.X}}` placeholder is command-scoped and must name a declared prompt
 * (unlike the global catalog). Omit it to reject every `{{form.*}}` outright
 * (a command with no prompts can't reference form answers).
 */
export function validateCommandTemplate(
  template: string,
  formKeys?: ReadonlySet<string>,
): string | null {
  for (const { name } of scanPlaceholders(template)) {
    if (name.startsWith(FORM_PREFIX)) {
      const key = name.slice(FORM_PREFIX.length);
      if (!formKeys?.has(key)) {
        return `unknown placeholder {{${name}}}`;
      }
    } else if (!KNOWN.has(name)) {
      return `unknown placeholder {{${name}}}`;
    }
  }
  return null;
}

/** The set of prompt keys a template actually interpolates ({{form.X}} → "X"),
 *  so compile can flag a declared-but-unused prompt. */
export function referencedFormKeys(template: string): Set<string> {
  const keys = new Set<string>();
  for (const { name } of scanPlaceholders(template)) {
    if (name.startsWith(FORM_PREFIX)) {
      keys.add(name.slice(FORM_PREFIX.length));
    }
  }
  return keys;
}

/**
 * Resolve a template against the live selection (and, for a command with
 * prompts, the collected `form` answers keyed by prompt key). Each placeholder's
 * value is shell-quoted (POSIX single-quote) unless it carries `:raw` — form
 * answers route through the SAME quoting, so user-typed input is injection-safe
 * exactly like a selection value. Returns the resolved command, or an error
 * when a placeholder is unknown (should be caught at load) or has no current
 * value (names what to select / which prompt was empty).
 */
export function resolveCommandTemplate(
  template: string,
  context: CommandContext,
  form?: Record<string, string>,
): { command: string } | { error: string } {
  let error: string | null = null;
  const command = template.replace(PLACEHOLDER, (_token, name: string, rawSuffix?: string) => {
    let value: string | undefined;
    if (name.startsWith(FORM_PREFIX)) {
      const key = name.slice(FORM_PREFIX.length);
      value = form?.[key];
      if (value === undefined) {
        error ??= `nothing entered for {{${name}}}`;
        return "";
      }
    } else if (!KNOWN.has(name)) {
      error ??= `unknown placeholder {{${name}}}`;
      return "";
    } else {
      value = context[name as CommandPlaceholder];
      if (value === undefined) {
        error ??= `nothing selected for {{${name}}}`;
        return "";
      }
    }
    return rawSuffix === ":raw" ? value : shellQuote(value);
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
