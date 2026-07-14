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

/**
 * Static validation (no selection needed): every placeholder must be in the
 * catalog. Returns an error string for the first unknown placeholder, or null
 * when the template is sound. Run at config load, all-or-nothing.
 */
export function validateCommandTemplate(template: string): string | null {
  for (const { name } of scanPlaceholders(template)) {
    if (!KNOWN.has(name)) {
      return `unknown placeholder {{${name}}}`;
    }
  }
  return null;
}

/**
 * Resolve a template against the live selection. Each placeholder's value is
 * shell-quoted (POSIX single-quote) unless it carries `:raw`. Returns the
 * resolved command, or an error when a placeholder is unknown (should be caught
 * at load) or has no current value (names what to select).
 */
export function resolveCommandTemplate(
  template: string,
  context: CommandContext,
): { command: string } | { error: string } {
  let error: string | null = null;
  const command = template.replace(PLACEHOLDER, (_token, name: string, rawSuffix?: string) => {
    if (!KNOWN.has(name)) {
      error ??= `unknown placeholder {{${name}}}`;
      return "";
    }
    const value = context[name as CommandPlaceholder];
    if (value === undefined) {
      error ??= `nothing selected for {{${name}}}`;
      return "";
    }
    return rawSuffix === ":raw" ? value : shellQuote(value);
  });
  return error === null ? { command } : { error };
}
