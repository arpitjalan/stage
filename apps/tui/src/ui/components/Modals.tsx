import { RGBA, type KeyEvent, type TextareaRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { fitText, fitTextEnd, measureTextWidth, padText } from "../../lib/text";
import { isEscapeKey } from "../keys";
import { selectionDragged } from "../lib/mouseDrag";
import { rankTypeahead } from "../lib/typeaheadFilter";
import type { StageTheme } from "../theme";

function modalGeometry(
  terminalWidth: number,
  terminalHeight: number,
  width: number,
  height: number,
) {
  const clampedWidth = Math.min(width, Math.max(24, terminalWidth - 2));
  const clampedHeight = Math.min(height, Math.max(5, terminalHeight - 2));
  return {
    width: clampedWidth,
    height: clampedHeight,
    left: Math.max(1, Math.floor((terminalWidth - clampedWidth) / 2)),
    top: Math.max(1, Math.floor((terminalHeight - clampedHeight) / 2)),
  };
}

/**
 * Inner text width for a modal of the given design width: ModalFrame spends 2
 * cells on the left (rule gutter + pad) and 2 on the right pad, and clamps to
 * terminalWidth - 2 on narrow terminals (mirroring modalGeometry).
 */
export function modalTextWidth(designWidth: number, terminalWidth: number) {
  return Math.max(1, Math.min(designWidth, terminalWidth - 2) - 4);
}

/** Padding rows ModalFrame adds around `contentHeight` (one top, one bottom). */
const FRAME_PADDING_ROWS = 2;

/** Backdrop scrim strength (0-255 alpha over black). Light themes take half:
 *  the same veil that reads as "dimmed" over a dark UI reads as "the app
 *  died" over a light one, and the modal is already the lightest thing on
 *  screen there once the backdrop drops at all. */
const SCRIM_ALPHA = { dark: 128, light: 64 };

/**
 * Shared modal chrome: the full-screen click-to-dismiss backdrop plus the
 * centered frame. Every modal renders inside this — the chrome (z-order,
 * dismissal, clamping, elevation) lives in exactly one place.
 *
 * Borderless by design. Three things replace the box that used to be drawn:
 * `theme.surface` sits an elevation step above `theme.panel` so the frame
 * reads as a layer, the backdrop dims everything behind it, and a row of
 * padding top and bottom keeps content off the edge. All three matter — drop
 * the padding and the result is a smear against the panes, not a panel.
 */
export function ModalFrame({
  children,
  contentHeight,
  rule,
  terminalHeight,
  terminalWidth,
  theme,
  width,
  onDismiss,
}: {
  children: ReactNode;
  /** Rows of CONTENT; the frame adds its own padding rows on top. */
  contentHeight: number;
  /** Accent color for the left rule. Set only by the modals that carry a
   *  signal the border used to carry — danger (confirm) and warning (stalled).
   *  Everything else leaves the gutter blank, which is the quiet default. */
  rule?: string;
  terminalHeight: number;
  terminalWidth: number;
  theme: StageTheme;
  width: number;
  onDismiss: () => void;
}) {
  const renderer = useRenderer();
  const geometry = modalGeometry(
    terminalWidth,
    terminalHeight,
    width,
    contentHeight + FRAME_PADDING_ROWS,
  );
  // Under transparentBackground the scrim would paint the whole screen opaque
  // black — the exact see-through the setting exists to keep. There the
  // elevation step carries the separation alone.
  const transparent = theme.background === "transparent";

  return (
    <>
      <box
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: terminalWidth,
          height: terminalHeight,
          zIndex: 55,
          // Alpha composites in the native renderer: this dims the panes AND
          // their text, which is what separates a borderless modal from them.
          ...(transparent
            ? {}
            : {
                backgroundColor: RGBA.fromInts(
                  0,
                  0,
                  0,
                  theme.isLight ? SCRIM_ALPHA.light : SCRIM_ALPHA.dark,
                ),
              }),
        }}
        // Click-to-dismiss only: releasing a text-selection drag over the
        // backdrop must not close the modal (isDragging alone is true for
        // plain clicks on selectable text — see mouseDrag.ts).
        onMouseUp={(event) => {
          if (event.isDragging && selectionDragged(renderer)) {
            return;
          }
          onDismiss();
        }}
      />
      <box
        style={{
          position: "absolute",
          ...geometry,
          zIndex: 60,
          backgroundColor: theme.surface,
          flexDirection: "row",
        }}
        onMouseUp={(event) => event.stopPropagation()}
      >
        {/* Always present, colored only when `rule` is: reserving the column
            unconditionally keeps the text column identical across every modal,
            so modalTextWidth stays one number. */}
        <box style={{ width: 1, height: "100%", backgroundColor: rule ?? theme.surface }} />
        <box
          style={{
            flexGrow: 1,
            height: "100%",
            flexDirection: "column",
            paddingLeft: 1,
            paddingRight: 2,
            paddingTop: 1,
            paddingBottom: 1,
          }}
        >
          {children}
        </box>
      </box>
    </>
  );
}

interface ModalProps {
  terminalHeight: number;
  terminalWidth: number;
  theme: StageTheme;
  onCancel: () => void;
}

/** Up to this many detail lines render; the rest fold into "… and N more". */
const CONFIRM_DETAIL_MAX = 8;

/** Destructive-action confirmation, answered with y / n / esc (App owns the keys). */
export function ConfirmModal({
  message,
  detail,
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
}: ModalProps & { message: string; detail?: string[]; title: string }) {
  const textWidth = modalTextWidth(56, terminalWidth);
  const shown = detail?.slice(0, CONFIRM_DETAIL_MAX) ?? [];
  const more = (detail?.length ?? 0) - shown.length;
  // The detail block adds its own leading blank, one line per shown path, and
  // the overflow line — the height grows so the list always fits (modalGeometry
  // still clamps it to the terminal).
  const detailLines = shown.length > 0 ? 1 + shown.length + (more > 0 ? 1 : 0) : 0;

  return (
    <ModalFrame
      // The red frame was this modal's "you are about to lose work" signal;
      // borderless, the rule carries it.
      rule={theme.removed}
      width={56}
      contentHeight={5 + detailLines}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.removed}>{padText(title, textWidth)}</text>
      <text> </text>
      <text fg={theme.text}>{fitText(message, textWidth)}</text>
      {shown.length > 0 ? (
        <>
          <text> </text>
          {shown.map((line, index) => (
            <text key={index} fg={theme.muted}>
              {fitText(line, textWidth)}
            </text>
          ))}
          {more > 0 ? <text fg={theme.muted}>{`… and ${more} more`}</text> : null}
        </>
      ) : null}
      <text> </text>
      <text>
        <span fg={theme.accent}>y</span>
        <span fg={theme.muted}> confirm </span>
        <span fg={theme.accent}>n/esc</span>
        <span fg={theme.muted}> cancel</span>
      </text>
    </ModalFrame>
  );
}

/**
 * A write the mutation queue is stuck on (App owns the keys). Dismissal is
 * "keep waiting" — the write is untouched — and the backdrop routes to the
 * SAME answer as esc rather than a bare close, because the shell has to record
 * it: the stall outlives this modal, and the next action offers the abort
 * again. Only the explicit abort key kills anything.
 */
export function StalledModal({
  label,
  terminalHeight,
  terminalWidth,
  theme,
  onCancel,
}: ModalProps & { label: string }) {
  const textWidth = modalTextWidth(60, terminalWidth);

  return (
    <ModalFrame
      // Warning tone, same reason as the confirm modal's red rule.
      rule={theme.modified}
      width={60}
      contentHeight={8}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      {/* NOT "is stuck": a slow push over a bad link reaches this modal too, and
          nothing here can tell a wedged write from a working one. Say only what
          is true either way — the wait and the queue behind it. */}
      <text fg={theme.modified}>{padText(`${label} is taking a while`, textWidth)}</text>
      <text> </text>
      <text fg={theme.text}>
        {fitText("every other git action is queued behind it.", textWidth)}
      </text>
      <text fg={theme.muted}>
        {fitText("a signing agent waiting for a passphrase does this —", textWidth)}
      </text>
      <text fg={theme.muted}>{fitText("unlock it and this finishes by itself.", textWidth)}</text>
      <text> </text>
      {/* The unlock ENDS this write — it hands the terminal to the signer's own
          passphrase prompt, and a second gpg cannot ask an agent that is still
          holding this one's pinentry. Say so: a stuck write is replaced, never
          resumed, and the user re-issues it afterwards. */}
      <text>
        <span fg={theme.accent}>u</span>
        <span fg={theme.muted}> unlock the signer (ends this write)</span>
      </text>
      <text>
        <span fg={theme.removed}>x</span>
        <span fg={theme.muted}> abort it (loses the work) </span>
        <span fg={theme.accent}>esc</span>
        <span fg={theme.muted}> keep waiting</span>
      </text>
    </ModalFrame>
  );
}

export interface MenuItem {
  label: string;
  description?: string;
  /** Single-char shortcut that picks this row without moving the cursor
   *  (lazygit's menu items carry one — its rebase menu is m then c/a/s).
   *  Rendered left of the label. Nav bindings are matched FIRST, so a shortcut
   *  can never steal j/k. */
  key?: string;
  /** Rendered in the removed color (destructive choices like hard reset). */
  danger?: boolean;
  /** When set, the row is inert: rendered muted, and picking it (enter OR
   *  mouse) surfaces this string as a notice instead of firing — the gate lives
   *  in the menu's own onPick so both input paths behave identically. j/k still
   *  land on it (lazygit lets you focus a disabled row to read why). */
  disabled?: string;
}

/** Small option picker (reset modes, future action menus): j/k + enter, esc cancels. */
export function MenuModal({
  items,
  selectedIndex,
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
  onPick,
}: ModalProps & {
  items: MenuItem[];
  selectedIndex: number;
  title: string;
  onPick: (index: number) => void;
}) {
  const renderer = useRenderer();
  const textWidth = modalTextWidth(56, terminalWidth);

  return (
    <ModalFrame
      width={56}
      contentHeight={items.length + 2}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>{padText(title, textWidth)}</text>
      <text> </text>
      {items.map((item, index) => {
        const selected = index === selectedIndex;
        const labelColor = item.disabled ? theme.muted : item.danger ? theme.removed : theme.text;
        const shortcut = item.key ? `${item.key}  ` : "";
        const descriptionWidth = Math.max(1, textWidth - item.label.length - shortcut.length - 3);
        return (
          <box
            // Index, not label: a custom menu may have two options that share
            // a label (only their values differ), which would collide as keys.
            key={index}
            style={{
              width: "100%",
              height: 1,
              flexDirection: "row",
              // surface, NOT panel: transparentBackground clears `panel`, so
              // these rows used to punch see-through holes in an opaque modal.
              backgroundColor: selected ? theme.surfaceAlt : theme.surface,
            }}
            onMouseUp={(event) => {
              event.stopPropagation();
              if (event.isDragging && selectionDragged(renderer)) {
                return;
              }
              onPick(index);
            }}
          >
            <text>
              <span fg={selected ? theme.accent : theme.muted}>{selected ? "▌ " : "  "}</span>
              {shortcut ? <span fg={theme.muted}>{shortcut}</span> : null}
              <span fg={labelColor}>{item.label}</span>
              {item.description ? (
                <span fg={theme.muted}>{`  ${fitText(item.description, descriptionWidth)}`}</span>
              ) : null}
            </text>
          </box>
        );
      })}
    </ModalFrame>
  );
}

/**
 * First-run orientation. Read-only: no cursor, no rows to pick, any key
 * dismisses (App owns the keys), so nothing here can be got wrong by pressing
 * the wrong thing.
 *
 * The rows come from onboarding.ts rather than living here, so the modal and
 * the test that asserts its content cannot drift apart.
 */
export function WelcomeModal({
  rows,
  terminalHeight,
  terminalWidth,
  theme,
  onCancel,
}: ModalProps & { rows: ReadonlyArray<{ keys: string; text: string }> }) {
  const textWidth = modalTextWidth(60, terminalWidth);
  // The widest key column, so the descriptions line up in one gutter.
  const keyWidth = rows.reduce((widest, row) => Math.max(widest, row.keys.length), 0);

  return (
    <ModalFrame
      width={60}
      contentHeight={rows.length + 4}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>{padText("welcome to stage", textWidth)}</text>
      <text> </text>
      {rows.map((row) => (
        <text key={row.keys}>
          <span fg={theme.muted}>{"  "}</span>
          <span fg={theme.text}>{row.keys.padEnd(keyWidth)}</span>
          <span
            fg={theme.muted}
          >{`   ${fitText(row.text, Math.max(1, textWidth - keyWidth - 5))}`}</span>
        </text>
      ))}
      <text> </text>
      <text fg={theme.muted}>{padText("  any key to start", textWidth)}</text>
    </ModalFrame>
  );
}

/** One-line text prompt (branch names, stash messages): enter submits, esc cancels. */
export function InputModal({
  allowEmpty = false,
  initialValue,
  placeholder,
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
  onSubmit,
}: ModalProps & {
  allowEmpty?: boolean;
  initialValue: string;
  placeholder: string;
  title: string;
  onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState(initialValue);
  const textWidth = modalTextWidth(60, terminalWidth);

  return (
    <ModalFrame
      width={60}
      contentHeight={4}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>{padText(title, textWidth)}</text>
      <box style={{ width: "100%", height: 1, marginTop: 1 }}>
        <input
          width={textWidth}
          value={value}
          placeholder={placeholder}
          focused={true}
          backgroundColor={theme.panelAlt}
          textColor={theme.text}
          onInput={setValue}
          onSubmit={() => {
            const trimmed = value.trim();
            if (trimmed.length > 0 || allowEmpty) {
              onSubmit(trimmed);
            }
          }}
          onKeyDown={(key) => {
            if (isEscapeKey(key)) {
              key.preventDefault();
              key.stopPropagation();
              onCancel();
            }
          }}
        />
      </box>
      <text>
        <span fg={theme.accent}>enter</span>
        <span fg={theme.muted}> confirm </span>
        <span fg={theme.accent}>esc</span>
        <span fg={theme.muted}> cancel</span>
      </text>
    </ModalFrame>
  );
}

/** Up to this many suggestion rows render; the window slides to keep the
 *  highlight visible when the hit list is longer. */
const TYPEAHEAD_VISIBLE_MAX = 8;

/**
 * A suggestion whose display, filter text and submitted value differ — the
 * recent-repos picker shows `basename · branch · path` but hands back the
 * absolute root. A plain string suggestion stays a plain string: one cell,
 * filtering on itself, which is what the ref prompts want.
 */
export interface TypeaheadRow {
  /** Handed to onSubmit. */
  value: string;
  /** Cells left-to-right. The LAST cell is truncated from the LEFT. */
  columns: string[];
  /** What the filter matches. */
  filterText: string;
}

function toTypeaheadRow(suggestion: string | TypeaheadRow): TypeaheadRow {
  return typeof suggestion === "string"
    ? { value: suggestion, columns: [suggestion], filterText: suggestion }
    : suggestion;
}

/** Cell width caps for the LEADING columns, in order; the last column takes
 *  whatever remains, since it is the one that disambiguates. */
const TYPEAHEAD_CELL_CAPS = [18, 14];
/** Cells between columns. */
const TYPEAHEAD_CELL_GAP = 2;

/**
 * Size the columns to their content, capped, with the last taking the
 * remainder. Sized from the WHOLE corpus rather than the visible hits so the
 * columns don't shift under the eye as the query narrows the list. A column
 * that is empty in every row gets width 0 and renders as nothing at all (a
 * corpus of repos none of whose branches are readable keeps its gap-free look).
 */
function typeaheadColumnWidths(rows: TypeaheadRow[], available: number): number[] {
  const count = rows.reduce((max, row) => Math.max(max, row.columns.length), 1);
  if (count <= 1) {
    return [available];
  }
  const widths: number[] = [];
  let used = 0;
  for (let index = 0; index < count - 1; index += 1) {
    const cap = TYPEAHEAD_CELL_CAPS[index] ?? TYPEAHEAD_CELL_CAPS.at(-1) ?? available;
    const content = rows.reduce(
      (max, row) => Math.max(max, measureTextWidth(row.columns[index] ?? "")),
      0,
    );
    const width = Math.min(content, cap);
    widths.push(width);
    used += width === 0 ? 0 : width + TYPEAHEAD_CELL_GAP;
  }
  widths.push(Math.max(1, available - used));
  return widths;
}

/**
 * One-line prompt with a live-filtered suggestion list (checkout-by-name and,
 * later, worktree/ref prompts). Generic: the corpus is passed in and ranked by
 * `rankTypeahead` as the user types; the top hit is auto-selected fzf-style.
 * Enter submits the highlighted hit, or — with no hits — the typed literal
 * (git's own DWIM resolves a ref/sha the corpus didn't list). `literalSubmit`
 * flips that default for corpora that are HISTORY rather than valid answers.
 */
export function TypeaheadModal({
  literalSubmit = false,
  picker = false,
  placeholder,
  preserveWhitespace = false,
  suggestions,
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
  onDelete,
  onSubmit,
}: ModalProps & {
  /** Enter submits what was TYPED even when the corpus matched it; a stored
   *  row runs only once ↑↓ has explicitly picked one (tab completes it into
   *  the input first, so the typed text IS the row). For the `:` prompt, where
   *  the corpus is history rather than a set of valid answers: `git status`
   *  must stay runnable once `git status --short` is in it. */
  literalSubmit?: boolean;
  /** Picker semantics: a bare Enter takes the highlighted row (see the
   *  ActiveModal.typeahead doc). Prompts leave this false. */
  picker?: boolean;
  placeholder: string;
  /** Submit the RAW typed text rather than a trimmed copy (the `:` prompt's
   *  leading-space rule). Applies to every literal submit; a picked row
   *  submits the corpus row's own value either way. */
  preserveWhitespace?: boolean;
  suggestions: Array<string | TypeaheadRow>;
  title: string;
  /** Present = the corpus is editable: ctrl+d forgets the highlighted row. */
  onDelete?: (value: string) => void;
  onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState("");
  const [highlight, setHighlight] = useState(0);
  // ↑↓ has moved onto a row: under literalSubmit that is the ONLY thing that
  // lets a stored suggestion run in place of the typed text.
  const [picked, setPicked] = useState(false);
  // Deletions apply LOCALLY as well as through onDelete: re-opening the modal
  // with a fresh corpus would remount it (see ModalHost's modalSeq) and throw
  // away the query the user is mid-way through typing.
  const [forgotten, setForgotten] = useState<string[]>([]);
  // The same list as `forgotten`, readable BETWEEN renders: two ctrl+d presses
  // can arrive in one input chunk (key repeat), and the second must not
  // resolve to the row the first already removed.
  const forgottenRef = useRef<string[]>([]);
  const textWidth = modalTextWidth(60, terminalWidth);
  const rows = useMemo(
    () => suggestions.map(toTypeaheadRow).filter((row) => !forgotten.includes(row.value)),
    [suggestions, forgotten],
  );
  // Ranking scans the whole corpus (O(N) per candidate); memoize so an
  // arrow-key re-render — which changes `highlight` but not `value` — reuses
  // the last result instead of re-scanning a large path corpus every frame.
  const hits = useMemo(() => rankTypeahead(rows, value, (row) => row.filterText), [rows, value]);
  const rowWidth = Math.max(1, textWidth - 2); // the cursor gutter
  const cellWidths = useMemo(() => typeaheadColumnWidths(rows, rowWidth), [rows, rowWidth]);

  // Every value edit resets the auto-selection to the top hit (fzf-style) —
  // and un-picks it: the text is the user's again.
  const changeValue = (next: string) => {
    setValue(next);
    setHighlight(0);
    setPicked(false);
  };

  const noHits = value.trim() !== "" && hits.length === 0;
  const visibleCount = Math.min(TYPEAHEAD_VISIBLE_MAX, hits.length);
  // Slide the window so the highlighted row stays on screen once hits overflow.
  const start = Math.max(0, Math.min(highlight - visibleCount + 1, hits.length - visibleCount));
  const shown = hits.slice(start, start + visibleCount);
  const bodyLines = noHits ? 1 : Math.max(1, visibleCount);
  // The hint is advertised only where the key would do something: an empty (or
  // fully narrowed-away) corpus has no highlighted row to forget.
  const canForget = onDelete !== undefined && hits.length > 0;

  // A hit replaces the typed text on Enter unless literalSubmit says the text
  // wins — there, only an explicit ↑↓ pick does.
  const takesHit = hits.length > 0 && (!literalSubmit || picked);

  const submit = () => {
    const trimmed = value.trim();
    if (trimmed === "") {
      // PICKER: the corpus IS the choice, so a bare Enter takes the highlighted
      // row (arrow down, Enter — no typing required). Under literalSubmit a
      // pick is the same gesture, so recall needs no typing either.
      if ((picker || picked) && hits.length > 0) {
        onSubmit((hits[highlight] ?? hits[0]!).value);
      }
      // PROMPT: empty input does nothing (allowEmpty=false idiom).
      // rankTypeahead returns the WHOLE corpus for an empty/whitespace query,
      // so without this guard a bare Enter would check out the top corpus row —
      // the most-recently-committed branch, not necessarily the current one.
      return;
    }
    if (takesHit) {
      onSubmit((hits[highlight] ?? hits[0]!).value);
      return;
    }
    // The typed literal: with no hits git DWIMs a ref/sha the corpus lacked,
    // and under literalSubmit it is simply what the user asked to run. A
    // PICKER has no such fallback — its consumers map the value back through
    // their own corpus and can only reject a stranger — so Enter stays inert
    // and the modal stays open, which is what its hint promises.
    if (!picker) {
      onSubmit(preserveWhitespace ? value : trimmed);
    }
  };

  const forgetHighlighted = () => {
    // `hits` is the last render's, so subtract what a press in this same input
    // chunk already forgot; the cursor then names the row that moved up into
    // its place.
    const live = hits.filter((row) => !forgottenRef.current.includes(row.value));
    const hit = live[Math.min(highlight, live.length - 1)];
    if (hit === undefined) {
      return;
    }
    forgottenRef.current = [...forgottenRef.current, hit.value];
    onDelete?.(hit.value);
    setForgotten(forgottenRef.current);
    // The list re-filters against the CURRENT query; only the cursor needs
    // catching, since the row it sat on is gone.
    setHighlight(Math.max(0, Math.min(highlight, live.length - 2)));
  };

  return (
    <ModalFrame
      // title + input(marginTop 1 + 1) + blank + body rows + footer — and the
      // delete hint's own line when there is one.
      width={60}
      contentHeight={5 + bodyLines + (canForget ? 1 : 0)}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>{padText(title, textWidth)}</text>
      <box style={{ width: "100%", height: 1, marginTop: 1 }}>
        <input
          width={textWidth}
          value={value}
          placeholder={placeholder}
          focused={true}
          backgroundColor={theme.panelAlt}
          textColor={theme.text}
          onInput={changeValue}
          onSubmit={submit}
          // All keys are component-local here (the blessed modal-local-keys
          // pattern): esc cancels, arrows move the highlight, tab completes.
          onKeyDown={(key) => {
            if (isEscapeKey(key)) {
              key.preventDefault();
              key.stopPropagation();
              onCancel();
              return;
            }
            if (key.name === "up" || key.name === "down") {
              // preventDefault/stopPropagation: the input must not treat these
              // as caret moves, and the app's dispatch stays gated out.
              key.preventDefault();
              key.stopPropagation();
              if (hits.length === 0) {
                return;
              }
              // Even a press that can't move (row 0, ↑) is a pick: it is how
              // you take the top suggestion under literalSubmit.
              setPicked(true);
              setHighlight((current) =>
                Math.max(0, Math.min(current + (key.name === "down" ? 1 : -1), hits.length - 1)),
              );
              return;
            }
            // lazygit deletes a suggestion with plain `d` (universal.remove),
            // but only once focus has SWITCHED into its suggestions list. This
            // modal never moves focus off the input — every printable key
            // belongs to the text — so `d` is not available: a forced
            // divergence, and ctrl+d is readline's own delete-char.
            if (onDelete && key.ctrl && (key.name === "d" || key.sequence === "\u0004")) {
              key.preventDefault();
              key.stopPropagation();
              forgetHighlighted();
              return;
            }
            if (key.name === "tab") {
              key.preventDefault();
              key.stopPropagation();
              const hit = hits[highlight];
              if (hit !== undefined) {
                // The LAST cell: for a string row that is the row itself, and
                // for a columnar one it is the disambiguating cell (the path),
                // which the row's filterText contains — so the completion still
                // matches the row it came from.
                changeValue(hit.columns.at(-1) ?? hit.value); // no submit
              }
            }
          }}
        />
      </box>
      <text> </text>
      {noHits ? (
        <text fg={theme.muted}>
          {fitText(picker ? "no matches" : "no matches — enter uses the typed text", textWidth)}
        </text>
      ) : (
        shown.map((hit, index) => {
          const absolute = start + index;
          const selected = absolute === highlight;
          return (
            <box
              key={absolute}
              style={{
                width: "100%",
                height: 1,
                flexDirection: "row",
                backgroundColor: selected ? theme.surfaceAlt : theme.surface,
              }}
            >
              <text>
                <span fg={selected ? theme.accent : theme.muted}>{selected ? "▌ " : "  "}</span>
                {cellWidths.length === 1 ? (
                  <span fg={selected ? theme.text : theme.muted}>
                    {fitText(hit.columns[0] ?? hit.value, rowWidth)}
                  </span>
                ) : (
                  cellWidths.map((width, cell) => {
                    if (width === 0) {
                      return null;
                    }
                    const last = cell === cellWidths.length - 1;
                    const text = hit.columns[cell] ?? "";
                    return (
                      <span
                        key={cell}
                        fg={
                          last
                            ? theme.muted
                            : cell === 0
                              ? selected
                                ? theme.text
                                : theme.muted
                              : theme.accent
                        }
                      >
                        {last
                          ? fitTextEnd(text, width)
                          : `${padText(text, width)}${" ".repeat(TYPEAHEAD_CELL_GAP)}`}
                      </span>
                    );
                  })
                )}
              </text>
            </box>
          );
        })
      )}
      <text>
        <span fg={theme.accent}>enter</span>
        <span fg={theme.muted}> confirm </span>
        <span fg={theme.accent}>↑↓</span>
        <span fg={theme.muted}> move </span>
        <span fg={theme.accent}>tab</span>
        <span fg={theme.muted}> complete </span>
        <span fg={theme.accent}>esc</span>
        <span fg={theme.muted}> cancel</span>
      </text>
      {/* Advertised only where it does something — lazygit shows its own remove
          key only when HandleDeleteSuggestion is set. Its OWN line because the
          four hints above already fill the frame's 56 cells: appended, it wraps
          and eats a suggestion row. */}
      {canForget ? (
        <text>
          <span fg={theme.accent}>ctrl+d</span>
          <span fg={theme.muted}> forget this suggestion</span>
        </text>
      ) : null}
    </ModalFrame>
  );
}

/** Commit-message editor (commit, amend, reword): multi-line textarea, Ctrl+S submits. */
/**
 * Tag name + optional message. Two fields rather than one free-text box because
 * a tag name is a ref, not a subject line: git takes it as an argument and the
 * message separately, so "first line is the name" would be a convention git does
 * not have. Enter on the name is the whole flow for a lightweight tag; the
 * message field is what makes it annotated.
 */
export function TagModal({
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
  onSubmit,
}: ModalProps & {
  title: string;
  onSubmit: (name: string, message: string) => void;
}) {
  const [name, setName] = useState("");
  const [field, setField] = useState<"name" | "message">("name");
  const messageRef = useRef<TextareaRenderable | null>(null);
  const textWidth = modalTextWidth(72, terminalWidth);

  const submit = () => {
    const trimmed = name.trim();
    if (trimmed.length > 0) {
      onSubmit(trimmed, (messageRef.current?.plainText ?? "").trim());
    }
  };

  // Tab moves between fields; ctrl+s submits from either. Shared by both fields
  // so they cannot disagree about which keys are structural — and both must
  // swallow tab, or the textarea would insert one instead of moving focus.
  const fieldKeys = (key: KeyEvent) => {
    if (isEscapeKey(key)) {
      key.preventDefault();
      key.stopPropagation();
      onCancel();
      return;
    }
    if (key.name === "tab") {
      key.preventDefault();
      key.stopPropagation();
      setField((current) => (current === "name" ? "message" : "name"));
      return;
    }
    if (key.ctrl && (key.name === "s" || key.sequence === "\u0013")) {
      key.preventDefault();
      key.stopPropagation();
      submit();
    }
  };

  return (
    <ModalFrame
      width={72}
      contentHeight={12}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>{padText(title, textWidth)}</text>
      <box style={{ width: "100%", height: 1, marginTop: 1 }}>
        <input
          width={textWidth}
          value={name}
          placeholder="tag name"
          focused={field === "name"}
          backgroundColor={theme.panelAlt}
          textColor={theme.text}
          onInput={setName}
          // Enter here is the whole flow for a lightweight tag.
          onSubmit={submit}
          onKeyDown={fieldKeys}
        />
      </box>
      <box style={{ width: "100%", flexGrow: 1, flexBasis: 0, marginTop: 1, marginBottom: 1 }}>
        <textarea
          ref={messageRef}
          style={{ width: "100%", height: "100%" }}
          initialValue=""
          placeholder="Message (empty = lightweight tag)"
          focused={field === "message"}
          backgroundColor={theme.panelAlt}
          textColor={theme.text}
          focusedBackgroundColor={theme.panelAlt}
          focusedTextColor={theme.text}
          onKeyDown={fieldKeys}
        />
      </box>
      <text>
        <span fg={theme.accent}>tab</span>
        <span fg={theme.muted}> field </span>
        <span fg={theme.accent}>ctrl+s</span>
        <span fg={theme.muted}> create </span>
        <span fg={theme.accent}>esc</span>
        <span fg={theme.muted}> cancel</span>
      </text>
    </ModalFrame>
  );
}

/**
 * Git identity editor (name + email) for one config scope. Two `<input>`s —
 * both fields are single-line refs, unlike TagModal's message textarea. Tab
 * moves between them, enter or ctrl+s submits from either, esc cancels. Both
 * submit AND cancel RETURN to the settings about tab (the caller reopens),
 * so esc goes through onCancel, never a bare close.
 *
 * A field left empty leaves that key untouched — its placeholder shows the
 * effective (inherited) value so an unset scope reads "inheriting X" rather
 * than looking broken or minting a redundant override.
 */
export function IdentityModal({
  terminalHeight,
  terminalWidth,
  theme,
  title,
  scope,
  initialName,
  initialEmail,
  placeholderName,
  placeholderEmail,
  onCancel,
  onSubmit,
}: ModalProps & {
  title: string;
  scope: "repo" | "global";
  initialName: string;
  initialEmail: string;
  placeholderName: string;
  placeholderEmail: string;
  onSubmit: (name: string, email: string) => void;
}) {
  const [name, setName] = useState(initialName);
  const [email, setEmail] = useState(initialEmail);
  const [field, setField] = useState<"name" | "email">("name");
  const textWidth = modalTextWidth(72, terminalWidth);
  // Marker (2) + label column (7): the input must fit beside them exactly.
  const inputWidth = textWidth - 9;

  const submit = () => onSubmit(name, email);

  // Shared by both inputs so they cannot disagree about which keys are
  // structural. Tab must be swallowed here or the input would try to consume it.
  const fieldKeys = (key: KeyEvent) => {
    if (isEscapeKey(key)) {
      key.preventDefault();
      key.stopPropagation();
      onCancel();
      return;
    }
    if (key.name === "tab") {
      key.preventDefault();
      key.stopPropagation();
      setField((current) => (current === "name" ? "email" : "name"));
      return;
    }
    if (key.ctrl && (key.name === "s" || key.sequence === "\u0013")) {
      key.preventDefault();
      key.stopPropagation();
      submit();
    }
  };

  return (
    <ModalFrame
      width={72}
      contentHeight={8}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>{padText(title, textWidth)}</text>
      <box style={{ width: "100%", height: 1, marginTop: 1, flexDirection: "row" }}>
        <text fg={field === "name" ? theme.accent : theme.muted}>
          {field === "name" ? "▌ " : "  "}
          {padText("name", 7)}
        </text>
        <input
          width={inputWidth}
          value={name}
          placeholder={placeholderName}
          focused={field === "name"}
          backgroundColor={field === "name" ? theme.cursorBg : theme.panelAlt}
          textColor={theme.text}
          onInput={setName}
          onSubmit={submit}
          onKeyDown={fieldKeys}
        />
      </box>
      <box
        style={{ width: "100%", height: 1, marginTop: 1, marginBottom: 1, flexDirection: "row" }}
      >
        <text fg={field === "email" ? theme.accent : theme.muted}>
          {field === "email" ? "▌ " : "  "}
          {padText("email", 7)}
        </text>
        <input
          width={inputWidth}
          value={email}
          placeholder={placeholderEmail}
          focused={field === "email"}
          backgroundColor={field === "email" ? theme.cursorBg : theme.panelAlt}
          textColor={theme.text}
          onInput={setEmail}
          onSubmit={submit}
          onKeyDown={fieldKeys}
        />
      </box>
      <text fg={theme.muted}>
        {padText(
          `writes ${scope === "repo" ? ".git/config" : "~/.gitconfig"} · empty field = keep current`,
          textWidth,
        )}
      </text>
      <text>
        <span fg={theme.accent}>tab</span>
        <span fg={theme.muted}> field </span>
        <span fg={theme.accent}>enter</span>
        <span fg={theme.muted}> save </span>
        <span fg={theme.accent}>esc</span>
        <span fg={theme.muted}> cancel</span>
      </text>
    </ModalFrame>
  );
}

/**
 * The shared ctrl+s textarea modal (commit messages, review comments): title,
 * focused multi-line body, ctrl+s to submit, esc to cancel. `onEmpty` is the
 * one place the two callers disagree — a commit REFUSES an empty message with
 * the modal still open (there is nothing to write), while a comment reads it
 * as "never mind" and cancels.
 */
function TextareaModal({
  caret = "start",
  contentHeight,
  ctaLabel,
  extraHint,
  initialValue,
  onEmpty,
  placeholder,
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
  onSubmit,
}: ModalProps & {
  /** Where the caret opens in a PREFILLED textarea. "start" (the default) suits
   *  a commit message being prefixed; "end" suits prose being continued. */
  caret?: "start" | "end";
  contentHeight: number;
  ctaLabel: string;
  /** One more key on the hint row. The KEY itself is the shell's (modal-local
   *  fixed matchers live in App's gate); this is only its advertisement. */
  extraHint?: { keys: string; label: string };
  initialValue: string;
  onEmpty: "cancel" | "ignore";
  placeholder: string;
  title: string;
  onSubmit: (text: string) => void;
}) {
  const textareaRef = useRef<TextareaRenderable | null>(null);
  const textWidth = modalTextWidth(72, terminalWidth);

  // A prefilled textarea opens with the caret at offset 0, so typing lands
  // BEFORE the existing text. That is RIGHT for commit messages — amend and
  // reword prefill the HEAD subject and prefixing it ("v2: …") is the common
  // edit, matching git's own editor opening at the top of COMMIT_EDITMSG — and
  // WRONG for a review comment, where the body is prose you are continuing.
  // Hence a per-caller choice rather than one blanket rule. The modal remounts
  // per open (ModalHost keys on modalSeq), so placing it once is enough.
  useEffect(() => {
    const textarea = textareaRef.current;
    if (caret === "end" && textarea && initialValue.length > 0) {
      textarea.cursorOffset = textarea.plainText.length;
    }
  }, [caret, initialValue]);

  const submit = () => {
    const text = (textareaRef.current?.plainText ?? "").trim();
    if (text.length > 0) {
      onSubmit(text);
      return;
    }
    if (onEmpty === "cancel") {
      onCancel();
    }
  };

  return (
    <ModalFrame
      width={72}
      contentHeight={contentHeight}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>{padText(title, textWidth)}</text>
      <box
        style={{
          width: "100%",
          flexGrow: 1,
          flexBasis: 0,
          marginTop: 1,
          marginBottom: 1,
        }}
      >
        <textarea
          ref={textareaRef}
          style={{ width: "100%", height: "100%" }}
          initialValue={initialValue}
          placeholder={placeholder}
          focused={true}
          backgroundColor={theme.panelAlt}
          textColor={theme.text}
          focusedBackgroundColor={theme.panelAlt}
          focusedTextColor={theme.text}
          onKeyDown={(key) => {
            if (isEscapeKey(key)) {
              key.preventDefault();
              key.stopPropagation();
              onCancel();
              return;
            }
            if (key.ctrl && (key.name === "s" || key.sequence === "\u0013")) {
              key.preventDefault();
              key.stopPropagation();
              submit();
            }
          }}
        />
      </box>
      <text>
        <span fg={theme.accent}>ctrl+s</span>
        <span fg={theme.muted}>{` ${ctaLabel}   `}</span>
        <span fg={theme.accent}>esc</span>
        <span fg={theme.muted}> cancel</span>
        {extraHint ? <span fg={theme.accent}>{`   ${extraHint.keys}`}</span> : null}
        {extraHint ? <span fg={theme.muted}>{` ${extraHint.label}`}</span> : null}
      </text>
    </ModalFrame>
  );
}

export function CommitModal({
  ctaLabel,
  initialMessage,
  signingConfigured,
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
  onSubmit,
}: ModalProps & {
  ctaLabel: string;
  initialMessage: string;
  /** Advertise the signer unlock (ctrl+g, App's gate). Only where git is set up
   *  to sign — everywhere else the key is live but meaningless, and a hint for
   *  it would be noise on every commit. */
  signingConfigured: boolean;
  title: string;
  onSubmit: (message: string) => void;
}) {
  return (
    <TextareaModal
      ctaLabel={ctaLabel}
      extraHint={signingConfigured ? { keys: "ctrl+g", label: "unlock signer" } : undefined}
      contentHeight={12}
      initialValue={initialMessage}
      onEmpty="ignore"
      placeholder="Commit message (first line becomes the subject)"
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      title={title}
      onCancel={onCancel}
      onSubmit={onSubmit}
    />
  );
}

/** The review-comment editor: shorter than the commit modal (a comment is a
 *  remark, not a message body), and an empty body means "never mind". */
export function CommentModal({
  initialBody,
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
  onSubmit,
}: ModalProps & {
  initialBody: string;
  title: string;
  onSubmit: (body: string) => void;
}) {
  return (
    <TextareaModal
      // Editing a comment continues prose, so the caret opens after it — unlike
      // a commit message, which is normally prefixed.
      caret="end"
      ctaLabel="save comment"
      contentHeight={7}
      initialValue={initialBody}
      onEmpty="cancel"
      placeholder="what should the agent change here?"
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      title={title}
      onCancel={onCancel}
      onSubmit={onSubmit}
    />
  );
}
