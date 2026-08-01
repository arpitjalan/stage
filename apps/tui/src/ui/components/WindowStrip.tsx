import { fitText } from "../../lib/text";
import { bindingDisplayById } from "../keys";
import { WINDOW_DEFS, type WindowId } from "../panels";
import type { StageTheme } from "../theme";

const GAP = "  ";

/** The key each window advertises, "" when a config override disabled it. */
function keyOf(entry: (typeof WINDOW_DEFS)[number]): string {
  return entry.keyId ? bindingDisplayById(entry.keyId) : "";
}

/**
 * How many keys the row can afford. Git's hint goes first when it cannot: its
 * digits are already on every panel badge two rows below, so it is the one
 * hint that repeats itself — whereas the explorer's key appears nowhere else.
 */
function fitKeys(textWidth: number): "all" | "explorer-only" | "none" {
  const width = (ids: WindowId[]) =>
    WINDOW_DEFS.reduce((total, entry, index) => {
      const key = ids.includes(entry.id) ? keyOf(entry) : "";
      return (
        total + entry.title.length + (key ? key.length + 1 : 0) + (index === 0 ? 0 : GAP.length)
      );
    }, 0);
  if (width(["git", "explorer"]) <= textWidth) {
    return "all";
  }
  return width(["explorer"]) <= textWidth ? "explorer-only" : "none";
}

/**
 * The window switcher: one row above the sidebar naming the two sidebars and
 * the keys that reach them.
 *
 * It exists because the split is otherwise invisible from the git window — the
 * explorer window REPLACES it, so nothing on screen said it existed (the jump
 * badge only renders on a panel that is already showing, and the window keys
 * are footer:false). The explorer's own context has carried a "1-5 git panels"
 * row for exactly this reason; this is that signpost, pointing the other way.
 *
 * Deliberately NOT memo()ized, unlike every other sidebar child: it reads the
 * mutable binding table, so a memoized copy would freeze at the boot-time keys
 * and lie after a config reload rebinds one (see SidePanels for the same
 * hazard solved the other way).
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
  const textWidth = Math.max(1, width - 2);
  const keys = fitKeys(textWidth);
  return (
    <box
      style={{
        width: "100%",
        height: 1,
        paddingLeft: 1,
        flexDirection: "row",
        backgroundColor: theme.panel,
      }}
    >
      {WINDOW_DEFS.map((entry, index) => {
        const selected = entry.id === active;
        // A <disabled> override resolves to "", which must not render as a
        // stray space where a key would be.
        const display =
          keys === "all" || (keys === "explorer-only" && entry.id === "explorer")
            ? keyOf(entry)
            : "";
        return (
          <box
            key={entry.id}
            style={{ height: 1, flexDirection: "row" }}
            onMouseDown={() => onSelect(entry.id)}
          >
            <text fg={selected ? theme.accent : theme.muted}>
              {fitText(`${index === 0 ? "" : GAP}${entry.title}`, textWidth)}
            </text>
            {/* The footer's contract: the KEY is what the eye should find, so
                it takes the accent on the windows you are not in. On the
                active one the whole entry is already accented. */}
            {display ? (
              <text fg={selected ? theme.accent : theme.text}>{` ${display}`}</text>
            ) : null}
          </box>
        );
      })}
    </box>
  );
}
