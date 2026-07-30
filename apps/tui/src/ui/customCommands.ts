import type { CommandPrompt, CustomCommand, CustomCommandOutput } from "../core/config";
import { referencedFormKeys, validateCommandTemplate } from "../core/customCommands";
import { parseKeyNotation, type KeyContext, type KeySpec } from "./keys";

/** Contexts a custom command may attach to: every LIST panel plus global. The
 *  isolated modes (staging, resolve, plan, filter, conflict) own their whole key
 *  chain and are deliberately excluded.
 *
 *  The tab panels (remotes, tags, worktrees, submodules, reflog) were excluded
 *  when this shipped for no reason beyond being newer than the list — they are
 *  ordinary key contexts, and lazygit lets a custom command name each of them,
 *  so an imported command targeting one now has a home. */
const CUSTOM_CONTEXTS = new Set<KeyContext>([
  "global",
  "files",
  "branches",
  "commits",
  "stash",
  "explorer",
  "remotes",
  "tags",
  "worktrees",
  "submodules",
  "reflog",
]);

/** A validated prompt in a compiled command's chain. `input` reads text,
 *  `menu` picks one static option, `menuFromCommand` picks a line of a command's
 *  stdout, `confirm` gates (declining aborts). Answers bind to {{form.<key>}}. */
export type CompiledPrompt =
  | { type: "input"; key: string; title: string }
  | { type: "confirm"; key: string; title: string }
  | { type: "menu"; key: string; title: string; options: { value: string; label: string }[] }
  | { type: "menuFromCommand"; key: string; title: string; command: string; filter?: RegExp };

/** Prompt types that produce a data answer meant to be interpolated. A
 *  `confirm` is a gate — its key may be referenced but need not be, so it is
 *  exempt from the declared-but-unused check. */
const DATA_PROMPT_TYPES = new Set(["input", "menu", "menuFromCommand"]);
/** Prompt keys are interpolated as {{form.<key>}}; the placeholder scanner
 *  reads dotted word chars, so keep keys to bare word chars (no dots) to avoid
 *  an ambiguous {{form.a.b}}. */
const PROMPT_KEY = /^\w+$/;

/** A validated custom command ready to bind: the App turns `command` into a
 *  resolve → (prompt chain) → preview → run handler keyed by `id`. */
export interface CompiledCommand {
  id: string;
  keys: KeySpec[];
  context: KeyContext;
  command: string;
  output: CustomCommandOutput;
  label: string;
  /** Questions asked before the command runs; empty = run immediately. */
  prompts: CompiledPrompt[];
}

/**
 * Validate a command's prompt chain into CompiledPrompts, or return the first
 * error. Checks each prompt's type/key, unique keys, non-empty menus, and —
 * against the command template — that every referenced {{form.X}} is declared
 * and every declared data prompt is used.
 */
function compilePrompts(
  command: string,
  prompts: CommandPrompt[] | undefined,
): { prompts: CompiledPrompt[] } | { error: string } {
  const compiled: CompiledPrompt[] = [];
  const seen = new Set<string>();
  for (const prompt of prompts ?? []) {
    if (
      prompt.type !== "input" &&
      prompt.type !== "menu" &&
      prompt.type !== "menuFromCommand" &&
      prompt.type !== "confirm"
    ) {
      return { error: `invalid prompt type "${prompt.type}"` };
    }
    if (!PROMPT_KEY.test(prompt.key)) {
      return { error: `invalid prompt key "${prompt.key}" (letters, digits, _ only)` };
    }
    if (seen.has(prompt.key)) {
      return { error: `duplicate prompt key "${prompt.key}"` };
    }
    // `seen` here holds only EARLIER prompts' keys (this one isn't added until
    // the end), so a menuFromCommand's own command can reference prior answers
    // but never its own or a later prompt's.
    if (prompt.type === "menu") {
      const options = (prompt.options ?? []).map((opt) => ({
        value: opt.value,
        label: opt.label?.trim() || opt.value,
      }));
      if (options.length === 0) {
        return { error: `menu prompt "${prompt.key}" has no options` };
      }
      compiled.push({ type: "menu", key: prompt.key, title: prompt.title, options });
    } else if (prompt.type === "menuFromCommand") {
      const command = prompt.command ?? "";
      if (command.trim() === "") {
        return { error: `menuFromCommand prompt "${prompt.key}" has no command` };
      }
      const templateError = validateCommandTemplate(command, seen);
      if (templateError !== null) {
        return { error: `menuFromCommand "${prompt.key}": ${templateError}` };
      }
      let filter: RegExp | undefined;
      if (prompt.filter !== undefined) {
        try {
          // No flags: parseMenuOptions runs exec() per line and a global regex
          // would carry lastIndex across them.
          filter = new RegExp(prompt.filter);
        } catch {
          return { error: `menuFromCommand "${prompt.key}": invalid filter regex` };
        }
      }
      compiled.push({
        type: "menuFromCommand",
        key: prompt.key,
        title: prompt.title,
        command,
        filter,
      });
    } else {
      compiled.push({ type: prompt.type, key: prompt.key, title: prompt.title });
    }
    seen.add(prompt.key);
  }

  const templateError = validateCommandTemplate(command, seen);
  if (templateError !== null) {
    return { error: templateError };
  }
  // A prompt's answer counts as used if the outer command OR any later
  // menuFromCommand's sub-command references it (the dependent-menu pattern:
  // an input feeds a menuFromCommand's command, not the final command).
  const used = referencedFormKeys(command);
  for (const prompt of compiled) {
    if (prompt.type === "menuFromCommand") {
      for (const key of referencedFormKeys(prompt.command)) {
        used.add(key);
      }
    }
  }
  for (const prompt of compiled) {
    if (DATA_PROMPT_TYPES.has(prompt.type) && !used.has(prompt.key)) {
      return { error: `prompt "${prompt.key}" is never used in the command` };
    }
  }
  return { prompts: compiled };
}

/**
 * Validate config custom commands into bindings, collecting per-entry errors
 * instead of failing the batch — one bad command must not disable the rest
 * (unlike key overrides, which are all-or-nothing because a partial keymap is
 * dangerous; custom commands are purely additive). Checks the context is
 * attachable, the key notation parses, and every template placeholder is known.
 */
export function compileCustomCommands(raw: CustomCommand[] | undefined): {
  commands: CompiledCommand[];
  errors: string[];
} {
  const commands: CompiledCommand[] = [];
  const errors: string[] = [];
  (raw ?? []).forEach((entry, index) => {
    const name = entry.description?.trim() || entry.command.trim() || `#${index + 1}`;
    if (!CUSTOM_CONTEXTS.has(entry.context as KeyContext)) {
      errors.push(`custom command "${name}": cannot bind in context "${entry.context}"`);
      return;
    }
    const keys = parseKeyNotation(entry.key);
    if (keys === null || keys === "disabled") {
      errors.push(`custom command "${name}": invalid key "${entry.key}"`);
      return;
    }
    // Ctrl+C is the un-shadowable hard quit — binding it would trap the user.
    if (keys.some((spec) => "char" in spec && spec.char === "c" && spec.ctrl)) {
      errors.push(`custom command "${name}": cannot bind Ctrl+C (quit)`);
      return;
    }
    // compilePrompts owns BOTH the prompt chain and the template validation
    // (the template's {{form.X}} placeholders are scoped to this command's
    // declared prompt keys, so the two checks can't be separated).
    const prompts = compilePrompts(entry.command, entry.prompts);
    if ("error" in prompts) {
      errors.push(`custom command "${name}": ${prompts.error}`);
      return;
    }
    commands.push({
      id: `custom.${index}`,
      keys,
      context: entry.context as KeyContext,
      command: entry.command,
      output: entry.output ?? "none",
      label: entry.description?.trim() || entry.command.trim(),
      prompts: prompts.prompts,
    });
  });
  return { commands, errors };
}
