import type { MouseEvent, ScrollBoxRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { HunkReviewStream, measureFocusLineTop, type AppTheme } from "../../hunkdiff/opentui";
import { memo, useEffect, useMemo, type RefObject } from "react";
import type { DiffViewTruncation } from "../../core/diffs";
import type { CommitDetails } from "../../core/types";
import { commitSignatureLine } from "../lib/commitSignature";
import { useScrollViewport } from "../lib/scrollViewport";
import { useScrollRowIntoView } from "../lib/scroll";
import {
  commitBodyLines,
  navTargetOf,
  sectionPlacements,
  selectGeometry,
  selectableRowForLine,
  showFileHeadersFor,
  streamFiles,
  type SelectSide,
} from "../lib/mainSelectView";
import { NOTE_CARD_DRAFT_CHROME, noteCardDraftRows } from "../../hunkdiff/ui/diff/noteCard";
import type { NoteDraftHandlers } from "../../hunkdiff/ui/diff/renderRows";
import { notesByFile, renderedReviewFiles, type ReviewComment } from "../lib/reviewText";
import { paneResizing, selectionDragged } from "../lib/mouseDrag";
import { codeNavClickTarget, renderedDiagnosticSpans, renderedIdentSpan } from "../lib/codeNavView";
import { matchScrollRow } from "../lib/mainSearch";
import { fitText, padText, wrapText } from "../../lib/text";
import type { MainContent } from "../controllers/mainContent";
import type { MainSearchView } from "../controllers/useMainSearch";
import { PaneShell } from "./PaneShell";
import type { StageTheme } from "../theme";

/** One warning row above a view whose patch was cut at the display budget. */
function TruncationBanner({
  truncation,
  theme,
  width,
  hintsView = false,
  fullDiffHint,
}: {
  truncation: DiffViewTruncation | undefined;
  theme: StageTheme;
  width: number;
  /** Hints hides deletion rows, so the budget's row counts would overstate
   *  what is on screen — say "truncated" without the numbers. */
  hintsView?: boolean;
  /** The full-diff hatch key's display (from the binding table), appended so
   *  the banner tells the reader how to expand this view — the notice-style
   *  precedent of naming a key in content ("m → continue"). Absent when the
   *  view is ALREADY at the full budget (pressing again would do nothing) or
   *  the binding is unbound by config. */
  fullDiffHint?: string;
}) {
  if (!truncation) {
    return null;
  }
  const hidden =
    truncation.hiddenFiles > 0
      ? `, ${truncation.hiddenFiles} file${truncation.hiddenFiles === 1 ? "" : "s"} hidden`
      : "";
  const hatch = fullDiffHint ? ` — ${fullDiffHint} for the full diff` : "";
  return (
    <box style={{ width: "100%", height: 1, paddingLeft: 1 }}>
      <text fg={theme.modified}>
        {fitText(
          (hintsView
            ? `⚠ file truncated — trailing content hidden${hidden}`
            : `⚠ diff truncated — showing ~${truncation.shown} of ~${truncation.total} rows${hidden}`) +
            hatch,
          Math.max(1, width - 2),
        )}
      </text>
    </box>
  );
}

/**
 * The content variants MainPane itself renders. The log and references
 * variants are excluded at the type level: each carries an interactive cursor
 * and renders in its own pane (LogPane / ReferencesPane). The review list is
 * a MODAL, so it never reaches the pane at all.
 */
type BrowseContent = Exclude<MainContent, { kind: "log" } | { kind: "references" }>;

function contentStats(content: BrowseContent) {
  const files =
    content.kind === "diff"
      ? content.sections.flatMap((section) => section.files)
      : content.kind === "commit"
        ? content.files
        : [];
  return files.reduce(
    (totals, file) => ({
      additions: totals.additions + file.stats.additions,
      deletions: totals.deletions + file.stats.deletions,
    }),
    { additions: 0, deletions: 0 },
  );
}

/** First-paint viewport guess before the scrollbox reports real geometry. */
const ASSUMED_FIRST_VIEWPORT_ROWS = 200;

// commitBodyLines moved to lib/mainSelectView: the JSX here, the windowing
// offsets, AND the mouse-copy content map must all count the SAME lines.

/**
 * The commit header's `Signed: …` row, absent for an unsigned commit — the
 * conditional row commitHeaderRowCount reports to the geometry walk.
 */
function SignatureRow({
  details,
  theme,
  width,
}: {
  details: CommitDetails;
  theme: StageTheme;
  width: number;
}) {
  const line = commitSignatureLine(details.signature, details.signer, theme);
  if (!line) {
    return null;
  }
  return <text fg={line.fg}>{fitText(line.text, width)}</text>;
}

/**
 * Section label row rendered above each diff group, hunk-file-header adjacent.
 * `stats` is present only where the in-stream file headers are suppressed
 * (pathTitled views): the per-side numbers they carried have to land
 * somewhere, and the pane header shows the two sides' SUM. Same one-row
 * height either way — the geometry walk counts this row, not its contents.
 */
function SectionLabel({
  label,
  stats,
  theme,
  width,
}: {
  label: string;
  stats?: { additions: number; deletions: number; bound: string };
  theme: StageTheme;
  width: number;
}) {
  // A section with no line changes (a staged mode-only change beside an
  // unstaged edit) prints nothing, like the pane header's own +0 -0 rule.
  const shown = stats && (stats.additions > 0 || stats.deletions > 0) ? stats : undefined;
  const statsText = shown
    ? `+${shown.bound}${shown.additions}  -${shown.bound}${shown.deletions}`
    : "";
  const labelWidth = Math.max(1, width - 2 - (statsText ? statsText.length + 2 : 0));
  // The status panel's own vocabulary, reused rather than reinvented: staged is
  // added, changed is modified, new is muted (SidePanels' count line) and a
  // paused/conflicted operation is removed (its activityTone). Both views
  // describe the same working tree, and this one used to say it all in grey.
  const accent = label.startsWith("Staged")
    ? theme.added
    : label.startsWith("Untracked")
      ? theme.muted
      : label.startsWith("Conflicts")
        ? theme.removed
        : theme.modified;
  return (
    <box
      style={{
        width: "100%",
        height: 1,
        paddingLeft: 1,
        flexDirection: "row",
        backgroundColor: theme.panelAlt,
      }}
    >
      <text fg={accent}>{padText(label.toUpperCase(), labelWidth)}</text>
      {shown ? (
        <text>
          <span fg={theme.added}>{` +${shown.bound}${shown.additions}`}</span>
          <span fg={theme.removed}>{`  -${shown.bound}${shown.deletions}`}</span>
        </text>
      ) : null}
    </box>
  );
}

/**
 * The bottom search strip: the focused input while editing, else the committed
 * position ("3/17 · n/N · esc"). The n/N/esc names are strip content, not footer
 * hints (the main.nextMatch/prevMatch rows carry footer:false — the strip is
 * their discoverability, the main.fullDiff precedent).
 */
function SearchStrip({
  strip,
  theme,
  width,
}: {
  strip: MainSearchView["strip"];
  theme: StageTheme;
  width: number;
}) {
  if (strip.editing) {
    const count =
      strip.query.trim() === ""
        ? ""
        : strip.matchCount === 0
          ? " no matches"
          : ` ${strip.matchCount} match${strip.matchCount === 1 ? "" : "es"}`;
    return (
      <box style={{ width: "100%", height: 1, paddingLeft: 1, flexDirection: "row" }}>
        <text fg={theme.accent}>/</text>
        <input
          width={Math.max(1, width - 4 - count.length)}
          value={strip.query}
          focused={true}
          backgroundColor={theme.panelAlt}
          textColor={theme.text}
          onInput={strip.onInput}
        />
        <text fg={theme.muted}>{count}</text>
      </box>
    );
  }
  const text =
    strip.matchCount === 0
      ? "no matches · esc"
      : `${strip.index + 1}/${strip.matchCount} · n/N · esc`;
  return (
    <box style={{ width: "100%", height: 1, paddingLeft: 1 }}>
      <text fg={theme.muted}>
        <span fg={theme.accent}>/</span>
        {`${strip.query}  `}
        {fitText(text, Math.max(1, width - 4 - strip.query.length))}
      </text>
    </box>
  );
}

/** What the info strip renders: hover output, or a diagnostic message. */
export interface MainInfo {
  lines: string[];
  tone: "hover" | "error" | "warning";
}

/** Rows the info strip may take. Six is the ceiling by design (the strip must
 *  never dominate the pane); the pane-height clamp below can only lower it. */
const MAX_INFO_STRIP_ROWS = 6;

/**
 * Lay out the info strip's text: the FIRST line is the type signature, so it
 * hard-wraps by character (word wrapping would break a declaration at its
 * spaces); the prose lines after it word-wrap. The result is clamped to
 * `maxRows`, with the last visible row marked "…".
 */
function infoStripLines(lines: string[], width: number, maxRows: number): string[] {
  const wrapped: string[] = [];
  lines.forEach((line, index) => {
    wrapped.push(...wrapText(line, width, index === 0 ? {} : { words: true }));
  });
  if (wrapped.length <= maxRows) {
    return wrapped;
  }
  const clamped = wrapped.slice(0, maxRows);
  clamped[maxRows - 1] = fitText(`${clamped[maxRows - 1] ?? ""} …`, width);
  return clamped;
}

/**
 * The bottom info strip: an LSP hover result, or the diagnostic under the
 * code-nav cursor. Variable height — PaneShell's scrollbox is flexGrow/flexBasis
 * 0, so it absorbs whatever this takes with no geometry math on our side.
 */
function InfoStrip({ info, theme, width }: { info: MainInfo; theme: StageTheme; width: number }) {
  const contentWidth = Math.max(1, width - 2);
  const color =
    info.tone === "error" ? theme.removed : info.tone === "warning" ? theme.modified : theme.text;
  return (
    <box style={{ width: "100%", flexDirection: "column", paddingLeft: 1 }}>
      {info.lines.map((line, index) => (
        // Hover's first line is the signature: accent it so the eye lands
        // there before the prose.
        <text key={index} fg={info.tone === "hover" && index === 0 ? theme.accent : color}>
          {fitText(line, contentWidth)}
        </text>
      ))}
    </box>
  );
}

/**
 * The right-hand review pane: a hunk-style header line plus a scrollbox that hosts
 * hunkdiff's review stream (or commit text views). Scrolling is imperative via
 * scrollRef so the App's keymap can drive it, exactly like hunk's DiffPane.
 */
function MainPaneComponent({
  content,
  diffLayout,
  diffTheme,
  focused,
  scrollRef,
  select,
  reviewComments,
  reviewDraft,
  noteDraft,
  codeNav,
  onPlaceCursorFromClick,
  codeNavDiagnostics,
  info,
  theme,
  width,
  paneHeight,
  wrap = false,
  onFocus,
  fullDiffHint,
  mainSearch,
}: {
  content: BrowseContent;
  diffLayout: "split" | "stack";
  /** Resolved hunkdiff theme object (transparency already applied). */
  diffTheme: AppTheme;
  focused: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  /** Select mode's cursor/anchor and its ACTIVE FILE (useMainSelect); null =
   *  mode off. Rows are file-local, so the file must come with them. */
  select?: {
    cursor: number;
    anchor: number | null;
    file: number;
    fileId: string;
    path: string;
    /** Scopes the path fallback below (see useMainSelect's activeFile). */
    sectionIndex: number;
    /** Which column the cursor addresses. Always "new" under stack. */
    side: SelectSide;
  } | null;
  /** Every review comment in the session; the per-file line sets are derived
   *  here (a fresh prop object per App render would defeat this pane's memo,
   *  and this is the most expensive subtree in the app). */
  reviewComments?: readonly ReviewComment[];
  /** The comment being composed inline; rendered as a focused textarea card. */
  reviewDraft?: {
    fileId: string;
    path: string;
    start: number;
    end: number;
    body: string;
    editingId?: number;
  } | null;
  /** Identity-stable handlers for that composer. */
  noteDraft?: NoteDraftHandlers;
  /** Code-nav cursor (useCodeNav): a new-side file line + RAW identifier
   *  offsets. MainPane maps those to rendered offsets and follows the cursor;
   *  null = inactive. Only meaningful for file-view content. */
  codeNav?: { line: number; start: number; end: number } | null;
  /** Place the code-nav cursor from a diff-body click: MainPane resolves the
   *  click to a new-side line + RENDERED column and hands them off (useCodeNav
   *  maps the column back to a raw identifier). */
  onPlaceCursorFromClick?: (line: number, renderedColumn: number) => void;
  /** The viewed file's paintable LSP diagnostics (RAW UTF-16 characters, like
   *  the cursor) — mapped to rendered offsets here and painted as underlines. */
  codeNavDiagnostics?: readonly {
    line: number;
    startChar: number;
    endChar: number;
    severity: number;
  }[];
  /** The bottom info strip's content (hover result / diagnostic message). */
  info?: MainInfo | null;
  theme: StageTheme;
  width: number;
  /** Rows the whole pane occupies — the info strip is clamped against it so a
   *  short terminal can never starve the scrollbox to zero height (at which
   *  point the viewport mirror reports 0 and windowing mounts everything). */
  paneHeight: number;
  /** Wrap long lines (diff rows via the renderer, commit bodies here). */
  wrap?: boolean;
  onFocus: () => void;
  /** The full-diff hatch key's display for the truncation banner; undefined
   *  when the current view is already at the full budget (no further expand). */
  fullDiffHint?: string;
  /** In-view search (useMainSearch): the highlight query, current match, and
   *  the bottom strip; null = no search. */
  mainSearch?: MainSearchView | null;
}) {
  const contentWidth = Math.max(20, width - 2);
  const stats = useMemo(() => contentStats(content), [content]);
  // Truncated views sum stats over the TRUNCATED file model — mark them as
  // lower bounds so the header can't silently disagree with the sidebar's
  // full numstat counts.
  const partial =
    (content.kind === "diff" || content.kind === "commit") && content.truncation !== undefined;
  const bound = partial ? "≥" : "";
  const statsText =
    stats.additions > 0 || stats.deletions > 0
      ? `+${bound}${stats.additions}  -${bound}${stats.deletions}`
      : "";
  const titleWidth = Math.max(1, width - 2 - (statsText ? statsText.length + 2 : 0));

  // A file view: stack layout always (split would render every context line
  // twice), diff chrome (hunk/file headers) hidden, single gutter; "hints"
  // additionally renders gutter decorations instead of diff rows.
  const fileViewStyle = content.kind === "diff" ? content.fileView : undefined;
  const fileView = fileViewStyle !== undefined;
  const effectiveLayout = fileView ? "stack" : diffLayout;
  const note = content.kind === "diff" ? content.note : undefined;

  // ONE value, because it is a GEOMETRY input: the measure below and the
  // streamRenderOptions the stream actually mounts with must agree, or the
  // windowing arithmetic drifts a row per file from the paint.
  const showFileHeaders = showFileHeadersFor(!fileView, content);
  // Where those suppressed headers' per-side stats go instead. Only when the
  // sections can actually disagree with the pane header's sum: a lone section
  // would just print the same two numbers one row lower.
  const sectionStats = useMemo(
    () =>
      content.kind === "diff" && content.pathTitled === true && content.sections.length > 1
        ? content.sections.map((section) => ({
            ...section.files.reduce(
              (totals, file) => ({
                additions: totals.additions + file.stats.additions,
                deletions: totals.deletions + file.stats.deletions,
              }),
              { additions: 0, deletions: 0 },
            ),
            bound,
          }))
        : null,
    [content, bound],
  );

  // Inline review cards: one note list per RENDERED file id (NOT per path —
  // the working-tree overview renders the same path in both the unstaged and
  // staged sections, and the staged copy's new-side numbers are index-side).
  // notesByFile owns the whole routing rule (including the path fallback for a
  // renumbered id) and is unit-tested; this only supplies the rendered files.
  // Memoized because the arrays are handed to the renderer BY REFERENCE: a
  // fresh array per render would re-render every mounted diff row on every
  // coalesced scroll frame. Declared before every geometry site below — cards
  // are ROWS, so each of them must measure with the same notes the body renders.
  const renderedFiles = useMemo(() => renderedReviewFiles(content), [content]);
  const notes = useMemo(() => {
    if ((!reviewComments || reviewComments.length === 0) && !reviewDraft) {
      return undefined;
    }
    const byFileId = notesByFile(reviewComments ?? [], renderedFiles, reviewDraft);
    return byFileId.size === 0 ? undefined : byFileId;
  }, [reviewComments, renderedFiles, reviewDraft]);

  // Every context switch starts reading from the top, like opening a fresh
  // review — unless the content carries a FOCUS LINE (the search panel's
  // preview-at-line): center that instead. File views render one row per
  // line (stack layout, headers hidden), shifted by the banner/note rows;
  // centering forgives the wrap-mode approximation (wrapped lines above the
  // target push it, but it stays comfortably on screen).
  const focusTarget = useMemo(() => {
    if (content.kind !== "diff" || content.focusLine === undefined) {
      return null;
    }
    let offset = content.truncation !== undefined ? 1 : 0;
    if (content.note !== undefined) {
      offset += 1;
    }
    // Wrap-aware: the measured geometry's stable line anchors give the
    // row's REAL top (user-caught — row≈line drifted ~40 rows on a heavily
    // wrapped file). Same options as streamOffsets, same measure cache.
    const files = content.sections[0]?.files ?? [];
    const measured = measureFocusLineTop(
      files,
      {
        layout: effectiveLayout,
        width: contentWidth,
        theme: diffTheme,
        wrapLines: wrap,
        showFileHeaders,
        showHunkHeaders: !fileView,
        fileViewStyle,
        notes,
      },
      content.focusLine,
    );
    if (measured !== null) {
      return offset + (content.sections[0]?.label ? 1 : 0) + measured;
    }
    return offset + content.focusLine - 1; // fallback: the row≈line guess
  }, [
    content,
    effectiveLayout,
    contentWidth,
    diffTheme,
    wrap,
    fileView,
    showFileHeaders,
    fileViewStyle,
    notes,
  ]);
  useEffect(() => {
    const scrollBox = scrollRef.current;
    if (!scrollBox) {
      return;
    }
    if (focusTarget === null) {
      scrollBox.scrollTo(0);
      return;
    }
    const scrollToTarget = () => {
      const box = scrollRef.current;
      if (!box) {
        return;
      }
      const viewportHeight = Math.max(1, box.viewport.height || 20);
      box.scrollTo(Math.max(0, focusTarget - Math.floor(viewportHeight / 2)));
    };
    // scrollTo clamps against the CURRENT scroll range, and at effect time
    // the freshly-mounted content may not be laid out yet (yoga runs on the
    // next frame) — a deep target would clamp to 0 and stay there. Retry
    // after layout settles (the scrollViewport timer-deferral idiom).
    scrollToTarget();
    const retries = [setTimeout(scrollToTarget, 0), setTimeout(scrollToTarget, 60)];
    return () => {
      for (const timer of retries) {
        clearTimeout(timer);
      }
    };
  }, [content.title, focusTarget, scrollRef]);

  // Row windowing: mirror the scrollbox viewport into state, and compute
  // each stream's starting row within the scroll content so file bodies can
  // slice to visible rows. Before the first real viewport read (height 0),
  // assume a generous viewport instead of mounting EVERYTHING — the whole
  // point is that a giant first paint is fatal.
  // The info strip's own rows, computed before the viewport hook: its height
  // changes the scrollbox's, and the hook must re-read when it does.
  const infoRows = useMemo(() => {
    if (!info || info.lines.length === 0) {
      return [] as string[];
    }
    return infoStripLines(
      info.lines,
      Math.max(1, width - 2),
      Math.min(MAX_INFO_STRIP_ROWS, Math.max(1, Math.floor(paneHeight / 3))),
    );
  }, [info, width, paneHeight]);
  const scrollViewport = useScrollViewport(
    scrollRef,
    content.title,
    // The strip's row count is a SIZE key, not a content key: it must re-read
    // the viewport without zeroing the mirrored scroll top (the reader has not
    // moved, and a reset would window one blank frame).
    `${infoRows.length}:${mainSearch ? 1 : 0}`,
  );
  const viewport =
    scrollViewport.height > 0 ? scrollViewport : { top: 0, height: ASSUMED_FIRST_VIEWPORT_ROWS };
  // ONE object for the measurement AND the mount below: streamOffsets windows
  // exactly what HunkReviewStream renders, so a field that describes one and
  // not the other is a desync waiting to happen. Spread into both — dropping
  // `notes` here takes the cards off the SCREEN too, instead of quietly
  // leaving the arithmetic a card-height short of the paint.
  const streamRenderOptions = useMemo(
    () => ({
      layout: effectiveLayout,
      width: contentWidth,
      theme: diffTheme,
      wrapLines: wrap,
      showFileHeaders,
      showFileSeparators: true,
      showLineNumbers: true,
      showHunkHeaders: !fileView,
      fileViewStyle,
      notes,
    }),
    [effectiveLayout, contentWidth, diffTheme, wrap, showFileHeaders, fileViewStyle, notes],
  );
  // Placed by the SHARED section walk (mainSelectView.sectionPlacements) — the
  // same one select mode, the mouse-copy map and mainSearch measure against,
  // so windowing and the cursor cannot disagree about where a section starts.
  const streamOffsets = useMemo(
    () =>
      content.kind === "diff" || content.kind === "commit"
        ? sectionPlacements(content, streamRenderOptions).map((placement) => placement.top)
        : [],
    [content, streamRenderOptions],
  );

  // Select mode: the cursor addresses ONE file's planned rows — the same
  // measured geometry HunkDiffBody windows against (one cache entry:
  // toInternalDiffFile caches per normalized file). streamFiles is the SAME
  // walk the controller measured against, so the mapping's two ends cannot
  // drift, and it is measured with THIS content's fileViewStyle so file views
  // and compact diffs each get the geometry they actually render.
  const selectActive = select != null;
  const selectStream = useMemo(
    () =>
      selectActive && (content.kind === "diff" || content.kind === "commit")
        ? streamFiles(
            content,
            contentWidth,
            wrap === true,
            diffTheme,
            fileViewStyle,
            notes,
            effectiveLayout,
          )
        : null,
    [selectActive, content, contentWidth, diffTheme, wrap, fileViewStyle, notes, effectiveLayout],
  );
  // By id, never by index: a refresh that stages a file moves it between
  // sections and shifts every index. Path then index are the fallbacks for
  // the single frame between a rebuild and the controller's re-anchor — the
  // path one scoped to the SAME section, exactly as the controller's
  // activeFile: the working-tree overview renders a partially-staged path
  // twice, and the two copies address different line spaces.
  const selectFile =
    select && selectStream
      ? (selectStream.find((entry) => entry.fileId === select.fileId) ??
        selectStream.find(
          (entry) => entry.path === select.path && entry.sectionIndex === select.sectionIndex,
        ) ??
        selectStream[select.file])
      : undefined;
  const selectGeo = selectFile?.geometry;
  const selectCursor =
    select && selectGeo ? Math.min(select.cursor, selectGeo.rowBounds.length - 1) : -1;
  const selectBounds = selectGeo?.rowBounds[selectCursor];
  // ONLY in split, and only for a file that RENDERS split: a one-sided file
  // stacks inside a split pane, and a side would point the cursor at a column
  // its rows do not have. A defined side also tells the renderer the caller has
  // a column model, which suppresses the range band on review cards
  // (decision 2) — under stack that band is correct and must stay.
  const selectCursorSide: "left" | "right" | undefined =
    selectFile?.layout === "split" ? (select?.side === "old" ? "left" : "right") : undefined;
  const lineCursor =
    select && selectFile && selectBounds
      ? {
          index: selectCursor,
          rangeStart: select.anchor === null ? selectCursor : Math.min(select.anchor, selectCursor),
          rangeEnd: select.anchor === null ? selectCursor : Math.max(select.anchor, selectCursor),
          cursorColor: theme.accent,
          rangeBg: theme.cursorBg,
          fileId: selectFile.fileId,
          side: selectCursorSide,
        }
      : undefined;
  // Follow the cursor with minimal scroll (the staging/sidebar behavior).
  // bodyTop is ABSOLUTE — banner, note, section label and the commit meta box
  // are already counted, so nothing else may be added here.
  // A composer opens directly BELOW the cursor row and grows the body, so the
  // followed span has to cover it — otherwise a comment on the last line of the
  // last file opens the textarea just past the fold, focused but invisible.
  // The card is a row IN the cursor's file, so it docks (or does not) with THAT
  // file's layout — a card on a one-sided file renders full width like the
  // stacked rows around it.
  const composerRows = reviewDraft
    ? noteCardDraftRows(reviewDraft.body, contentWidth, selectFile?.layout ?? effectiveLayout) +
      NOTE_CARD_DRAFT_CHROME
    : 0;
  useScrollRowIntoView(scrollRef, (selectFile?.bodyTop ?? 0) + (selectBounds?.top ?? 0), {
    enabled: lineCursor !== undefined || composerRows > 0,
    height: (selectBounds?.height ?? 1) + composerRows,
  });

  // Code-nav cursor: map the RAW identifier offsets to the rendered-text span
  // the row paints (through the same tab/control transform), and follow the
  // cursor's line into view. Geometry reuses selectGeometry (same measure
  // cache as select mode) so a file view measured once serves both. All three
  // steps are MEMOIZED on (file, cursor): MainPane re-renders every coalesced
  // scroll frame (~16ms, useScrollViewport), and renderedIdentSpan rebuilds the
  // whole file's new-side line array while selectableRowForLine linearly scans
  // every row — uncached, that reintroduces per-frame full-file work on the
  // scroll hot path (the select-mode counterpart is O(1) via rowBounds[cursor]).
  // navTargetOf (NOT selectTargetOf): the code-nav cursor + diagnostics also
  // paint on a single-section, single-file COMPACT diff. selectGeometry keys its
  // showHunkHeaders off navTarget.fileViewStyle (undefined → true for compact),
  // so the geometry matches the header-bearing render below.
  // Not cursor-gated: click-to-place needs the target BEFORE any cursor exists
  // (the click is what creates the cursor). navTargetOf is a cheap shape check.
  const navTarget = useMemo(() => navTargetOf(content), [content]);
  // The RENDER geometry stays cursor-gated (identCursor paint + scroll-follow
  // only run when a cursor is active) so idle file views pay no measurement; the
  // click handler measures on-demand when this is null.
  const navGeo = useMemo(
    () =>
      codeNav && navTarget
        ? selectGeometry(
            navTarget.file,
            diffTheme,
            contentWidth,
            wrap === true,
            navTarget.fileViewStyle,
            notes,
            effectiveLayout,
          )
        : null,
    [codeNav, navTarget, diffTheme, contentWidth, wrap, notes, effectiveLayout],
  );
  const identSpan = useMemo(
    () => (codeNav && navTarget ? renderedIdentSpan(navTarget.file, codeNav) : null),
    [codeNav, navTarget],
  );
  // cursorBg is the theme's selection/emphasis tint — distinct from the
  // search-match backgrounds, and code-nav never coexists with select mode.
  const identCursorProp = identSpan ? { ...identSpan, bg: theme.cursorBg } : undefined;
  const navRow = useMemo(
    () => (navGeo && codeNav ? selectableRowForLine(navGeo, codeNav.line) : -1),
    [navGeo, codeNav],
  );
  const navBounds = navRow >= 0 ? navGeo?.rowBounds[navRow] : undefined;
  // Click-to-place: resolve a diff-body click (global cell x/y) to a new-side
  // file line + RENDERED column via the mouse-copy geometry chain, then hand it
  // to useCodeNav (which maps the column back to a raw identifier). The drag
  // guard runs FIRST — a drag-select-copy that ends on a row is not a click.
  const renderer = useRenderer();
  const handleCodeClick = (event: MouseEvent) => {
    if (!onPlaceCursorFromClick || !navTarget) {
      return;
    }
    if (paneResizing() || (event.isDragging && selectionDragged(renderer))) {
      return; // a drag that ended on a row — selection-copy or a sidebar resize
    }
    const box = scrollRef.current;
    if (!box) {
      return;
    }
    // Reuse the cursor-active render geometry when present; else measure on the
    // rare click (idle views pay nothing).
    const geo =
      navGeo ??
      selectGeometry(
        navTarget.file,
        diffTheme,
        contentWidth,
        wrap === true,
        navTarget.fileViewStyle,
        notes,
        effectiveLayout,
      );
    // The whole mapping (row → new-side line → rendered column, and the
    // old-side pane's refusal in split) lives in codeNavView beside the
    // geometry it measures against.
    const placed = codeNavClickTarget(geo, {
      bodyRow: event.y - box.y + box.scrollTop - navTarget.offsetRows,
      column: event.x - box.x,
      contentWidth,
      wrapLines: wrap === true,
      showHunkHeaders: navTarget.fileViewStyle === undefined,
      theme: diffTheme,
    });
    if (!placed) {
      return;
    }
    onPlaceCursorFromClick(placed.line, placed.column);
  };
  // Diagnostic underlines: RAW LSP characters mapped through the SAME
  // tab/control transform the cursor uses (raw offsets must never reach the
  // renderer). Memoized like navGeo — MainPane re-renders every coalesced
  // scroll frame and this walks the file's new-side lines.
  const diagnosticTarget = useMemo(
    () => (codeNavDiagnostics && codeNavDiagnostics.length > 0 ? navTargetOf(content) : null),
    [codeNavDiagnostics, content],
  );
  const diagnosticSpans = useMemo(
    () =>
      diagnosticTarget && codeNavDiagnostics
        ? renderedDiagnosticSpans(diagnosticTarget.file, codeNavDiagnostics, (severity) =>
            severity === 1 ? theme.removed : theme.modified,
          )
        : undefined,
    [diagnosticTarget, codeNavDiagnostics, theme.removed, theme.modified],
  );
  useScrollRowIntoView(scrollRef, (navTarget?.offsetRows ?? 0) + (navBounds?.top ?? 0), {
    enabled: identCursorProp !== undefined && navRow >= 0,
    height: navBounds?.height ?? 1,
  });

  // In-view search: the current match's absolute scroll row, resolved through
  // the SAME geometry the controller measured (ui/lib/mainSearch), so the jump
  // and the match list cannot disagree. Keyed on the match identity so unrelated
  // re-renders (a query keystroke, a data refresh) don't re-center.
  const searchQuery = mainSearch?.query ?? "";
  const searchTarget = useMemo(() => {
    const current = mainSearch?.current;
    if (!current) {
      return null;
    }
    const row = matchScrollRow(content, current, {
      contentWidth,
      theme: diffTheme,
      wrap: wrap === true,
      diffLayout,
      notes,
    });
    return row === null
      ? null
      : {
          row,
          key: `${current.sectionIndex}:${current.fileIndex}:${current.side}:${current.line}`,
        };
  }, [mainSearch?.current, content, contentWidth, diffTheme, wrap, diffLayout, notes]);
  useEffect(() => {
    if (!searchTarget) {
      return;
    }
    const scrollToTarget = () => {
      const box = scrollRef.current;
      if (!box) {
        return;
      }
      const viewportHeight = Math.max(1, box.viewport.height || 20);
      box.scrollTo(Math.max(0, searchTarget.row - Math.floor(viewportHeight / 2)));
    };
    // scrollTo clamps against the pre-layout range: retry after layout settles
    // (the focusTarget effect's idiom).
    scrollToTarget();
    const retries = [setTimeout(scrollToTarget, 0), setTimeout(scrollToTarget, 60)];
    return () => {
      for (const timer of retries) {
        clearTimeout(timer);
      }
    };
  }, [content.title, searchTarget?.row, searchTarget?.key, scrollRef]);

  return (
    <PaneShell
      borderColor={focused ? theme.accent : theme.border}
      theme={theme}
      scrollRef={scrollRef}
      onMouseDown={onFocus}
      footer={
        // Both strips stack when both are live; PaneShell's scrollbox absorbs
        // whatever height they take.
        infoRows.length > 0 || mainSearch ? (
          <>
            {infoRows.length > 0 && info ? (
              <InfoStrip info={{ ...info, lines: infoRows }} theme={theme} width={width} />
            ) : null}
            {mainSearch ? (
              <SearchStrip strip={mainSearch.strip} theme={theme} width={width} />
            ) : null}
          </>
        ) : null
      }
      header={
        <>
          <text fg={focused ? theme.text : theme.muted}>{padText(content.title, titleWidth)}</text>
          {statsText ? (
            <text>
              <span fg={theme.added}>{` +${bound}${stats.additions}`}</span>
              <span fg={theme.removed}>{`  -${bound}${stats.deletions}`}</span>
            </text>
          ) : null}
        </>
      }
    >
      <box style={{ width: "100%", flexDirection: "column" }}>
        {content.kind === "empty" ? (
          <box style={{ width: "100%", paddingLeft: 1, paddingTop: 1 }}>
            <text fg={theme.muted}>{fitText(content.message, contentWidth)}</text>
          </box>
        ) : null}

        {content.kind === "diff" || content.kind === "commit" ? (
          <TruncationBanner
            truncation={content.truncation}
            theme={theme}
            width={width}
            hintsView={fileViewStyle === "hints"}
            fullDiffHint={fullDiffHint}
          />
        ) : null}

        {note !== undefined ? (
          <box style={{ width: "100%", height: 1, paddingLeft: 1 }}>
            <text fg={theme.modified}>{fitText(note, Math.max(1, width - 2))}</text>
          </box>
        ) : null}

        {content.kind === "diff"
          ? content.sections.map((section, index) => (
              <box key={section.label ?? index} style={{ width: "100%", flexDirection: "column" }}>
                {section.label ? (
                  <SectionLabel
                    label={section.label}
                    stats={sectionStats?.[index]}
                    theme={theme}
                    width={width}
                  />
                ) : null}
                <HunkReviewStream
                  files={section.files}
                  // The search preview's match line: painted like a staging
                  // range so the eye lands on it after the centered scroll.
                  focusLine={
                    content.focusLine !== undefined
                      ? {
                          line: content.focusLine,
                          query: content.focusQuery ?? "",
                          bg: theme.cursorBg,
                        }
                      : undefined
                  }
                  {...streamRenderOptions}
                  noteDraft={noteDraft}
                  viewport={viewport}
                  contentOffset={streamOffsets[index] ?? 0}
                  // The cursor lives in ONE file; the stream routes it to that
                  // body by id, so only its own section may receive it.
                  lineCursor={index === selectFile?.sectionIndex ? lineCursor : undefined}
                  identCursor={index === 0 ? identCursorProp : undefined}
                  diagnostics={index === 0 ? diagnosticSpans : undefined}
                  onCodeClick={index === 0 ? handleCodeClick : undefined}
                  searchOverlay={
                    searchQuery !== ""
                      ? {
                          query: searchQuery,
                          matchBg: theme.searchMatchBg,
                          current:
                            mainSearch?.current && mainSearch.current.sectionIndex === index
                              ? {
                                  fileIndex: mainSearch.current.fileIndex,
                                  line: mainSearch.current.line,
                                  side: mainSearch.current.side,
                                  bg: theme.searchCurrentBg,
                                }
                              : undefined,
                        }
                      : undefined
                  }
                />
              </box>
            ))
          : null}

        {content.kind === "commit" ? (
          <>
            <box
              style={{ width: "100%", flexDirection: "column", paddingLeft: 1, paddingBottom: 1 }}
            >
              <text fg={theme.modified}>
                {fitText(`commit ${content.details.hash}`, contentWidth)}
              </text>
              <text fg={theme.text}>
                {fitText(
                  `Author: ${content.details.author} <${content.details.email}>`,
                  contentWidth,
                )}
              </text>
              <text fg={theme.text}>
                {fitText(`Date:   ${content.details.date}`, contentWidth)}
              </text>
              <SignatureRow details={content.details} theme={theme} width={contentWidth} />
              <text> </text>
              {commitBodyLines(content.details.body, wrap === true, contentWidth).map(
                (line, index) => (
                  <text key={index} fg={theme.text}>
                    {`  ${fitText(line, Math.max(1, contentWidth - 2))}`}
                  </text>
                ),
              )}
            </box>
            <HunkReviewStream
              files={content.files}
              // Commit content has no fileView, so these resolve to the
              // commit branch's own former literals (layout=diffLayout,
              // headers on) — the same measured render, one object.
              {...streamRenderOptions}
              noteDraft={noteDraft}
              viewport={viewport}
              contentOffset={streamOffsets[0] ?? 0}
              lineCursor={lineCursor}
              searchOverlay={
                searchQuery !== ""
                  ? {
                      query: searchQuery,
                      matchBg: theme.searchMatchBg,
                      current: mainSearch?.current
                        ? {
                            fileIndex: mainSearch.current.fileIndex,
                            line: mainSearch.current.line,
                            side: mainSearch.current.side,
                            bg: theme.searchCurrentBg,
                          }
                        : undefined,
                    }
                  : undefined
              }
            />
          </>
        ) : null}
      </box>
    </PaneShell>
  );
}

/** Memoized: the review stream is the most expensive subtree in the app. */
export const MainPane = memo(MainPaneComponent);
