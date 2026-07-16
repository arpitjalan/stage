import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, type RefObject } from "react";
import type { PickerRow } from "../controllers/usePatchBuilder";
import { fitText, padText } from "../../lib/text";
import { useScrollRowIntoView } from "../lib/scroll";
import { PaneShell } from "./PaneShell";
import type { StageTheme } from "../theme";

/** Inclusion glyphs: nothing / some lines / the whole file is in the patch. */
const INCLUSION_GLYPHS = { none: "○", partial: "◐", whole: "●" } as const;

/**
 * The patch builder's file picker (lazygit's commit-files view while building
 * a custom patch): one row per file the commit touched, with an inclusion
 * glyph. Presentation-only; the cursor and toggles live in usePatchBuilder.
 */
function PatchBuildPaneComponent({
  rows,
  cursor,
  title,
  scrollRef,
  theme,
  width,
}: {
  rows: PickerRow[];
  cursor: number;
  title: string;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: StageTheme;
  width: number;
}) {
  const contentWidth = Math.max(20, width - 2);
  useScrollRowIntoView(scrollRef, cursor, { contentVersion: rows.length });

  return (
    <PaneShell
      borderColor={theme.accent}
      theme={theme}
      scrollRef={scrollRef}
      header={<text fg={theme.text}>{padText(title, Math.max(1, width - 2))}</text>}
    >
      <box style={{ width: "100%", flexDirection: "column" }}>
        {rows.map((row, index) => {
          const selected = index === cursor;
          const glyph = INCLUSION_GLYPHS[row.inclusion];
          const glyphColor =
            row.inclusion === "whole"
              ? theme.added
              : row.inclusion === "partial"
                ? theme.modified
                : theme.muted;
          const label = row.entry.origPath
            ? `${row.entry.origPath} → ${row.entry.path}`
            : row.entry.path;
          const nameWidth = Math.max(1, contentWidth - 7);
          return (
            <box
              key={row.entry.path}
              style={{
                width: "100%",
                height: 1,
                flexDirection: "row",
                backgroundColor: selected ? theme.panelAlt : theme.panel,
              }}
            >
              <box
                style={{
                  width: 1,
                  height: 1,
                  backgroundColor: selected ? theme.accent : theme.panel,
                }}
              />
              <text>
                <span fg={glyphColor}>{` ${glyph} `}</span>
                <span fg={theme.muted}>{row.entry.status}</span>
                <span fg={theme.text}>{` ${padText(fitText(label, nameWidth), nameWidth)}`}</span>
              </text>
            </box>
          );
        })}
      </box>
    </PaneShell>
  );
}

export const PatchBuildPane = memo(PatchBuildPaneComponent);
