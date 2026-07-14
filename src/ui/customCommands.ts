import type { CustomCommand, CustomCommandOutput } from "../core/config";
import { validateCommandTemplate } from "../core/customCommands";
import { parseKeyNotation, type KeyContext, type KeySpec } from "./keys";

/** Contexts a custom command may attach to: the panels + global. The isolated
 *  modes (staging, resolve, plan, filter, conflict) own their whole key chain
 *  and are deliberately excluded. */
const CUSTOM_CONTEXTS = new Set<KeyContext>([
  "global",
  "files",
  "branches",
  "commits",
  "stash",
  "explorer",
]);

/** A validated custom command ready to bind: the App turns `command` into a
 *  resolve → preview → run handler keyed by `id`. */
export interface CompiledCommand {
  id: string;
  keys: KeySpec[];
  context: KeyContext;
  command: string;
  output: CustomCommandOutput;
  label: string;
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
    const templateError = validateCommandTemplate(entry.command);
    if (templateError !== null) {
      errors.push(`custom command "${name}": ${templateError}`);
      return;
    }
    commands.push({
      id: `custom.${index}`,
      keys,
      context: entry.context as KeyContext,
      command: entry.command,
      output: entry.output ?? "none",
      label: entry.description?.trim() || entry.command.trim(),
    });
  });
  return { commands, errors };
}
