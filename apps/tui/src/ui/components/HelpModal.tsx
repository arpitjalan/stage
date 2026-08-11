import type { ScrollBoxRenderable } from "@opentui/core";
import type { RefObject } from "react";
import {
  bindingDisplay,
  bindingDisplayById,
  HELP_SECTIONS,
  KEY_BINDINGS,
  type KeyHint,
} from "../keys";
import type { CompiledCommand } from "../customCommands";
import { fitText, measureTextWidth, padText } from "../../lib/text";
import { scrollboxChrome } from "../lib/scroll";
import type { StageTheme } from "../theme";
import { ModalFrame } from "./Modals";

// Rendered straight from the LIVE dispatch table (config overrides mutate it
// before render), so help can never disagree with what the keys actually do.
// Computed per call, not at module scope — imports happen before overrides.
// Hints carry the binding id: display strings can collide under overrides, so
// they are not usable as React keys.
function helpGroups(
  customCommands: CompiledCommand[],
): Array<{ title: string; hints: Array<KeyHint & { id: string }> }> {
  const groups = HELP_SECTIONS.map((section) => ({
    // {key} → the LIVE display, so a moved key or a config override cannot
    // leave a stale hint in a title (see HELP_SECTIONS).
    title:
      section.keyId === undefined
        ? section.title
        : section.title.replaceAll("{key}", bindingDisplayById(section.keyId)),
    hints: KEY_BINDINGS[section.context]
      .filter((binding) => binding.help !== false && binding.keys.length > 0)
      .map((binding) => ({ id: binding.id, keys: bindingDisplay(binding), label: binding.label })),
  }));
  if (customCommands.length > 0) {
    groups.push({
      title: "Custom commands (config.json)",
      hints: customCommands.map((cmd) => ({
        id: cmd.id,
        keys: bindingDisplay({ id: cmd.id, keys: cmd.keys, label: cmd.label }),
        label: cmd.label,
      })),
    });
  }
  return groups;
}

/**
 * Narrow to rows matching `query`, dropping groups left empty. The KEY is
 * matched as well as the label — "what does d do" is the question this table
 * exists to answer — and the binding id too, which is what a config override
 * names. Headings survive because the same key means different things per
 * context, which a flat list would throw away.
 */
export function filterHelpGroups(
  groups: Array<{ title: string; hints: Array<KeyHint & { id: string }> }>,
  query: string,
): Array<{ title: string; hints: Array<KeyHint & { id: string }> }> {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return groups;
  }
  return groups.flatMap((group) => {
    const hints = group.hints.filter(
      (hint) =>
        hint.label.toLowerCase().includes(needle) ||
        hint.keys.toLowerCase().includes(needle) ||
        hint.id.toLowerCase().includes(needle),
    );
    return hints.length > 0 ? [{ ...group, hints }] : [];
  });
}

/** Centered keybinding reference, framed like hunk's dialogs. */
export function HelpModal({
  scrollRef,
  terminalHeight,
  terminalWidth,
  theme,
  customCommands,
  filter,
  filterEditing,
  onClose,
}: {
  /** Driven by the shell's keymap (j/k) — content can outgrow short terminals. */
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  terminalHeight: number;
  terminalWidth: number;
  theme: StageTheme;
  customCommands: CompiledCommand[];
  filter: string;
  filterEditing: boolean;
  onClose: () => void;
}) {
  const all = helpGroups(customCommands);
  const groups = filterHelpGroups(all, filter);
  const shown = groups.reduce((sum, group) => sum + group.hints.length, 0);
  const total = all.reduce((sum, group) => sum + group.hints.length, 0);
  // Per-GROUP key column: grows to the section's longest live display
  // ("ctrl+k / alt+↑" — config overrides can lengthen any of them), capped so
  // a pathological override cannot squeeze the labels out of the fixed-width
  // modal. Per group, not global, so one wide section cannot narrow every
  // other section's labels on small terminals.
  const keyColumnOf = (hints: Array<KeyHint & { id: string }>) =>
    Math.min(
      16,
      hints.reduce((max, hint) => Math.max(max, measureTextWidth(hint.keys)), 10),
    );
  const contentRows = groups.reduce((sum, group) => sum + group.hints.length + 2, 0);
  // The query row only exists once `/` has been pressed; an unfiltered
  // reference is exactly as tall as before.
  const queryRows = filterEditing || filter !== "" ? 1 : 0;
  // The blank + hint row under the list render whenever a query is up (when
  // clipped too, but there the height is capped at maxHeight regardless).
  // They must be counted: sized without them, they squeezed the scrollbox
  // below its own content, so a filter with one match showed only the
  // group's blank spacer — and no scrollbar, since nothing read as clipped.
  const footerRows = queryRows > 0 ? 2 : 0;
  // The title row plus everything under it.
  const wanted = contentRows + 1 + queryRows + footerRows;
  // A tenth short of the room available: the reference is scrollable anyway, so
  // the last rows cost nothing, and leaving the panes visible top and bottom
  // keeps it reading as an overlay rather than a screen of its own.
  const maxHeight = Math.max(4, Math.floor((terminalHeight - 4) * 0.9));
  const contentHeight = Math.min(wanted, maxHeight);
  // Advertise scrolling only when there IS something below the fold — a
  // hint on a fully-visible reference would lie.
  const clipped = wanted > maxHeight;
  const width = Math.min(52, Math.max(30, terminalWidth - 4));
  const textWidth = Math.max(1, width - 4);
  // The gate scrolls via the LIVE list bindings, so the hint must read the
  // same table (an override would otherwise make "j/k" a lie).
  const scrollKeys = bindingDisplayById("list.down") || "j/k";

  return (
    <ModalFrame
      width={width}
      contentHeight={contentHeight}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onClose}
    >
      <box style={{ width: "100%", height: 1, flexDirection: "row" }}>
        <text fg={theme.text}>
          {padText("stage — keyboard reference", Math.max(1, textWidth - 6))}
        </text>
        <text fg={theme.muted}>{queryRows > 0 ? `${shown}/${total}` : "[Esc]"}</text>
      </box>
      {queryRows > 0 ? (
        <text>
          <span fg={theme.accent}>{"/"}</span>
          <span fg={theme.text}>{fitText(filter, Math.max(1, textWidth - 8))}</span>
          <span fg={theme.muted}>{filterEditing ? "\u2588" : ""}</span>
        </text>
      ) : null}
      <scrollbox
        ref={scrollRef}
        width="100%"
        style={{ flexGrow: 1, flexBasis: 0 }}
        {...scrollboxChrome(theme, theme.surface)}
        // Unlike the panes (which hide it), the reference SHOWS its scrollbar:
        // it is the ambient signal that there is more below the fold.
        verticalScrollbarOptions={{ visible: clipped }}
      >
        <box style={{ width: "100%", flexDirection: "column" }}>
          {groups.map((group) => {
            const keyColumn = keyColumnOf(group.hints);
            return (
              <box key={group.title} style={{ width: "100%", flexDirection: "column" }}>
                <text> </text>
                <text fg={theme.accent}>{fitText(group.title, textWidth)}</text>
                {group.hints.map((hint) => (
                  <text key={hint.id}>
                    <span fg={theme.modified}>{`  ${padText(hint.keys, keyColumn)} `}</span>
                    <span fg={theme.text}>
                      {fitText(hint.label, Math.max(1, textWidth - keyColumn - 3))}
                    </span>
                  </text>
                ))}
              </box>
            );
          })}
        </box>
      </scrollbox>
      {clipped || queryRows > 0 ? (
        <>
          <text> </text>
          <text>
            {clipped ? (
              <>
                <span fg={theme.accent}>{scrollKeys}</span>
                <span fg={theme.muted}>{" scroll \u00b7 "}</span>
              </>
            ) : null}
            {/* `esc close` is gone: the frame already carries [Esc] top right.
                While a query is up that corner shows the COUNT instead, and esc
                means clear-then-close, so the hint earns its place only there. */}
            <span fg={theme.accent}>{queryRows > 0 ? "esc" : "/"}</span>
            <span fg={theme.muted}>{queryRows > 0 ? " clear" : " filter"}</span>
          </text>
        </>
      ) : null}
    </ModalFrame>
  );
}
