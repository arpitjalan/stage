import { fitText } from "../../lib/text";
import { WINDOW_DEFS, type WindowId } from "../panels";
import type { StageTheme } from "../theme";

/**
 * The window switcher: the two sidebars named, the one you are in painted as a
 * chip — knocked out of the accent rather than merely tinted with it.
 *
 * It exists because the split is otherwise invisible from the git window — the
 * explorer window REPLACES it, so nothing on screen said it existed (the jump
 * badge only renders on a panel that is already showing, and the window keys
 * are footer:false). The explorer's own context has carried a "1-5 git panels"
 * row for exactly this reason; this is that signpost, pointing the other way.
 *
 * The chip is a SHAPE, not a colour: the row's two states used to differ by
 * tint alone, which in this palette is a shift between two quiet greys that the
 * eye has to be looking for. Every entry is padded alike so the fill lands on
 * the same geometry whichever one is active.
 *
 * NOT memo()ized — but no longer for the old reason (it read the mutable
 * binding table, so a memoized copy went stale on a config reload). It takes
 * `onSelect` straight from App's render, so a memo would never bail out.
 */
export function WindowStrip({
  active,
  theme,
  width,
  onSelect,
}: {
  active: WindowId;
  theme: StageTheme;
  width: number;
  onSelect: (id: WindowId) => void;
}) {
  // Per CHIP, not per row: each pays its own two pad cells, and the two of them
  // together must not overflow a sidebar at SIDEBAR_MIN_COLUMNS.
  const chipWidth = Math.max(1, Math.floor(width / WINDOW_DEFS.length) - 2);
  return (
    <box
      style={{
        width: "100%",
        height: 1,
        flexDirection: "row",
        backgroundColor: theme.panel,
      }}
    >
      {WINDOW_DEFS.map((entry) => {
        const selected = entry.id === active;
        return (
          <box
            key={entry.id}
            style={{ height: 1, flexDirection: "row" }}
            onMouseDown={() => onSelect(entry.id)}
          >
            <text
              fg={selected ? theme.onAccent : theme.muted}
              bg={selected ? theme.accent : undefined}
            >
              {` ${fitText(entry.title, chipWidth)} `}
            </text>
          </box>
        );
      })}
    </box>
  );
}
