import type { ScrollBoxRenderable } from "@opentui/core";
import type { RefObject } from "react";
import type { PlanRow, PlanRowAction } from "../controllers/useRebasePlanController";
import { fitText, padText } from "../../lib/text";
import { useScrollRowIntoView } from "../lib/scroll";
import { PaneShell } from "./PaneShell";
import type { StageTheme } from "../theme";

const ACTION_WIDTH = 8;
const SUBJECT_WIDTH = 40;

/** The per-action effect note (style A: spell the effect so squash direction
 *  and fixup's message-drop are unmissable). */
function actionNote(action: PlanRowAction): string {
  switch (action) {
    case "reword":
      return "✎ new message";
    case "edit":
      return "⏸ stops to amend its content";
    case "squash":
      return "⤵ melds into the commit below";
    case "fixup":
      return "⤵ melds below · message dropped";
    case "drop":
      return "✕ removed";
    default:
      return "";
  }
}

function actionColor(action: PlanRowAction, theme: StageTheme): string {
  switch (action) {
    case "drop":
      return theme.removed;
    case "reword":
    case "edit":
      return theme.modified;
    case "squash":
    case "fixup":
      return theme.accent;
    default:
      return theme.muted;
  }
}

/** Right-pane chrome for the rebase-plan editor. */
export function RebasePlanPane({
  entries,
  cursor,
  baseArgs,
  scrollRef,
  theme,
  width,
}: {
  entries: PlanRow[];
  cursor: number;
  baseArgs: string[];
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: StageTheme;
  width: number;
}) {
  // baseArgs comes in three shapes: ["<sha>"|"--root"] (commits-panel plans),
  // ["<branch>"] (the rebase menu's interactive item), and
  // ["--onto", <target>, <mark-sha>] (the marked form). Only full shas
  // abbreviate — a branch NAME must never be cut to 7 chars.
  const isOnto = baseArgs[0] === "--onto";
  const rawBase = isOnto ? baseArgs[1] : baseArgs[0];
  const shortRef = (ref: string | undefined) =>
    ref === undefined ? "" : /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 7) : ref;
  const base = rawBase === "--root" ? "the root" : shortRef(rawBase);
  const fromTail = isOnto && baseArgs[2] ? ` from ${shortRef(baseArgs[2])}` : "";
  const counts = entries.reduce<Record<string, number>>((acc, entry) => {
    acc[entry.action] = (acc[entry.action] ?? 0) + 1;
    return acc;
  }, {});
  const summary = (["reword", "edit", "squash", "fixup", "drop"] as const)
    .filter((action) => counts[action])
    .map((action) => `${counts[action]} ${action}`)
    .join(" · ");
  const title = `Rebase plan: ${entries.length} commit${entries.length === 1 ? "" : "s"} onto ${base}${fromTail}`;
  const titleWidth = Math.max(1, width - 2 - summary.length - 3);

  useScrollRowIntoView(scrollRef, cursor, { height: 1 });

  return (
    <PaneShell
      borderColor={theme.accent}
      theme={theme}
      scrollRef={scrollRef}
      header={
        <>
          <text fg={theme.text}>{padText(title, titleWidth)}</text>
          {summary ? <text fg={theme.muted}>{`  ${summary} `}</text> : null}
        </>
      }
    >
      <box style={{ width: "100%", flexDirection: "column" }}>
        {entries.map((entry, index) => {
          const selected = index === cursor;
          const rowBg = selected ? theme.cursorBg : undefined;
          return (
            <box key={entry.sha} style={{ width: "100%", height: 1, backgroundColor: rowBg }}>
              <text>
                <span fg={selected ? theme.accent : theme.panel} bg={rowBg}>
                  {"▌ "}
                </span>
                <span fg={actionColor(entry.action, theme)} bg={rowBg}>
                  {entry.action.padEnd(ACTION_WIDTH)}
                </span>
                <span fg={theme.muted} bg={rowBg}>
                  {`${entry.sha.slice(0, 7)} `}
                </span>
                <span fg={entry.action === "drop" ? theme.muted : theme.text} bg={rowBg}>
                  {padText(entry.subject, SUBJECT_WIDTH)}
                </span>
                <span fg={actionColor(entry.action, theme)} bg={rowBg}>
                  {`  ${fitText(actionNote(entry.action), Math.max(0, width - 12 - ACTION_WIDTH - SUBJECT_WIDTH))}`}
                </span>
              </text>
            </box>
          );
        })}
        <box style={{ height: 1 }} />
        <text fg={theme.muted}>{"  in memory — nothing touches the repo until enter"}</text>
      </box>
    </PaneShell>
  );
}
