import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, useMemo, type RefObject } from "react";
import type { RefHit } from "../controllers/mainContent";
import { fitText, measureTextWidth, padText } from "../../lib/text";
import { useScrollRowIntoView } from "../lib/scroll";
import { PaneShell } from "./PaneShell";
import type { StageTheme } from "../theme";

/** Selection marker + line-gutter gap + margin around a hit row's code. */
const REF_ROW_CHROME_W = 4;

/** One reference hit row, memoized like LogRow: a cursor move repaints only the
 *  two rows whose `selected` flag flipped. */
const HitRow = memo(function HitRow({
  hit,
  gutterWidth,
  contentWidth,
  selected,
  theme,
}: {
  hit: RefHit;
  gutterWidth: number;
  contentWidth: number;
  selected: boolean;
  theme: StageTheme;
}) {
  const codeWidth = Math.max(1, contentWidth - gutterWidth - REF_ROW_CHROME_W);
  const gutter = padText(String(hit.line), gutterWidth);
  return (
    <box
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
        <span fg={theme.muted}>{`  ${gutter}`}</span>
        <span fg={theme.text}>{`  ${fitText(hit.text.trim(), codeWidth)}`}</span>
      </text>
    </box>
  );
});

/** One file-group header row (the dim path above its hits). */
const HeaderRow = memo(function HeaderRow({
  path,
  count,
  contentWidth,
  theme,
}: {
  path: string;
  count: number;
  contentWidth: number;
  theme: StageTheme;
}) {
  return (
    <box style={{ width: "100%", height: 1, backgroundColor: theme.panel }}>
      <text fg={theme.muted}>{fitText(`${path}  (${count})`, Math.max(1, contentWidth))}</text>
    </box>
  );
});

/** A file-group header (dim path) or one navigable hit; the cursor lands on
 *  HIT rows only, addressed by hit index (headers are excluded from that space). */
type RefRow =
  | { kind: "header"; key: string; path: string; count: number }
  | { kind: "hit"; key: string; hit: RefHit; index: number };

/**
 * The references results view in the main-pane slot: a navigable list of hits
 * grouped by file, each row a jump target. Cloned from LogPane so the browse
 * pane stays a passive renderer — the cursor highlight and its scrolling live
 * here; the shell owns the RefCursor and the pick.
 */
function ReferencesPaneComponent({
  hits,
  cursor,
  focused,
  scrollRef,
  theme,
  title,
  width,
  onFocus,
}: {
  hits: RefHit[];
  /** The hit-index the cursor sits on; the shell resolves it against this list. */
  cursor: number;
  focused: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: StageTheme;
  title: string;
  width: number;
  onFocus: () => void;
}) {
  const contentWidth = Math.max(20, width - 2);
  // Group hits by file into display rows, and record each hit's DISPLAY row so
  // the cursor's hit-index maps to a row for scroll-into-view. Also the widest
  // line-number gutter, so every hit's code column aligns.
  const { rows, rowForHit, gutterWidth } = useMemo(() => {
    const built: RefRow[] = [];
    const rowForHit: number[] = [];
    let gutter = 1;
    // First pass: per-file counts (headers show them) + the gutter width.
    const counts = new Map<string, number>();
    for (const hit of hits) {
      counts.set(hit.path, (counts.get(hit.path) ?? 0) + 1);
      gutter = Math.max(gutter, measureTextWidth(String(hit.line)));
    }
    let lastPath: string | null = null;
    hits.forEach((hit, index) => {
      if (hit.path !== lastPath) {
        lastPath = hit.path;
        built.push({
          kind: "header",
          key: `h:${hit.path}:${index}`,
          path: hit.path,
          count: counts.get(hit.path) ?? 0,
        });
      }
      rowForHit[index] = built.length;
      built.push({ kind: "hit", key: `r:${index}`, hit, index });
    });
    return { rows: built, rowForHit, gutterWidth: gutter };
  }, [hits]);

  // `title` as contentVersion (the LogPane idiom): a NEW references result
  // re-asserts cursor visibility even when the hit index is unchanged.
  useScrollRowIntoView(scrollRef, rowForHit[cursor] ?? 0, { contentVersion: title });

  return (
    <PaneShell
      borderColor={focused ? theme.accent : theme.border}
      theme={theme}
      scrollRef={scrollRef}
      onMouseDown={onFocus}
      header={
        <text fg={focused ? theme.text : theme.muted}>
          {padText(title, Math.max(1, width - 2))}
        </text>
      }
    >
      <box style={{ width: "100%", flexDirection: "column" }}>
        {rows.map((row) =>
          row.kind === "header" ? (
            <HeaderRow
              key={row.key}
              path={row.path}
              count={row.count}
              contentWidth={contentWidth}
              theme={theme}
            />
          ) : (
            <HitRow
              key={row.key}
              hit={row.hit}
              gutterWidth={gutterWidth}
              contentWidth={contentWidth}
              selected={focused && row.index === cursor}
              theme={theme}
            />
          ),
        )}
      </box>
    </PaneShell>
  );
}

/** Memoized like LogPane: unrelated shell re-renders skip the subtree. */
export const ReferencesPane = memo(ReferencesPaneComponent);
