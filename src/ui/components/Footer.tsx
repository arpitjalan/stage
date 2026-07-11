import { Fragment } from "react";
import { fitText } from "../../lib/text";
import type { KeyHint } from "../keys";
import type { StageTheme } from "../theme";

const SEPARATOR = "  ·  ";

/**
 * Hunk-style single status row: context key hints on panelAlt. Hints are
 * dropped from the tail when the terminal is too narrow — a clipped row would
 * otherwise cut mid-hint and hide the help/quit entries arbitrarily.
 */
export function Footer({
  hints,
  notice,
  theme,
  width,
}: {
  hints: KeyHint[];
  notice?: string;
  theme: StageTheme;
  width: number;
}) {
  const budget = Math.max(4, width - 2);

  let used = 0;
  const visible: KeyHint[] = [];
  for (const hint of hints) {
    const cost =
      hint.keys.length + 1 + hint.label.length + (visible.length > 0 ? SEPARATOR.length : 0);
    if (used + cost > budget) {
      break;
    }
    used += cost;
    visible.push(hint);
  }

  return (
    <box
      style={{
        width: "100%",
        height: 1,
        backgroundColor: theme.panelAlt,
        paddingLeft: 1,
        paddingRight: 1,
        flexDirection: "row",
      }}
    >
      {notice ? (
        <text fg={theme.muted}>{fitText(notice, budget)}</text>
      ) : (
        <text>
          {visible.map((hint, index) => (
            <Fragment key={hint.keys}>
              {index > 0 ? <span fg={theme.muted}>{SEPARATOR}</span> : null}
              <span fg={theme.accent}>{hint.keys}</span>
              <span fg={theme.muted}>{` ${hint.label}`}</span>
            </Fragment>
          ))}
        </text>
      )}
    </box>
  );
}
