/**
 * The keybinding reference, generated from the TUI's own table.
 *
 * `KEY_BINDINGS` already drives dispatch, the footer and the `?` modal; this
 * makes the docs a fourth consumer rather than a transcription, so a moved key
 * cannot leave a stale table behind. Section titles come from `HELP_SECTIONS`
 * for the same reason — the docs name a context exactly as the app does.
 *
 * The import chain is dependency-free: keys.ts takes `@opentui/core` as a TYPE
 * only (erased at runtime) and lazygitKeys.ts is pure data, so this runs without
 * apps/tui's node_modules installed.
 */

import {
  KEY_BINDINGS,
  HELP_SECTIONS,
  bindingDisplay,
  bindingDisplayById,
} from "../../../tui/src/ui/keys.ts";

/** A table cell: `|` would end the column, and the strings are user-facing. */
function cell(text: string): string {
  return text.replace(/\|/g, "\\|");
}

/** `code` spans need a longer fence when the content itself holds a backtick. */
function code(text: string): string {
  return text.includes("`") ? `<code>${cell(text)}</code>` : `\`${cell(text)}\``;
}

/**
 * HELP_SECTIONS titles carry a `{key}` placeholder resolved against the LIVE
 * binding, so a section that names the key you press to reach it keeps naming
 * the right one after a config override or a move.
 */
function sectionTitle(title: string, keyId?: string): string {
  if (!keyId) {
    return title;
  }
  const display = bindingDisplayById(keyId);
  return title.replace(/\{key\}/g, display ? `\`${display}\`` : "(unbound)");
}

export function keysMarkdown(): string {
  const out: string[] = [];

  for (const section of HELP_SECTIONS) {
    const bindings = KEY_BINDINGS[section.context];
    if (!bindings?.length) {
      continue;
    }
    out.push(`### ${sectionTitle(section.title, section.keyId)}`, "");
    out.push("| Key | Action | Binding id |", "| --- | --- | --- |");
    for (const binding of bindings) {
      // An empty `keys` array is a binding disabled by config; in the shipped
      // table it never happens, but the reference should say so rather than
      // print an empty cell that reads as a formatting bug.
      const display = bindingDisplay(binding);
      const key = display ? code(display) : "_(disabled)_";
      out.push(`| ${key} | ${cell(binding.label)} | ${code(binding.id)} |`);
    }
    out.push("");
  }

  const contexts = HELP_SECTIONS.length;
  const rows = Object.values(KEY_BINDINGS).reduce((sum, list) => sum + list.length, 0);
  out.push(`_${rows} bindings across ${contexts} contexts._`);

  return out.join("\n");
}
