// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import {
  cleanLastNewline,
  getHighlighterOptions,
  getSharedHighlighter,
  renderDiffWithHighlighter,
  renderFileWithHighlighter,
  type ChangeContent,
  type FileContents,
  type FileDiffMetadata,
  type Hunk,
} from "@pierre/diffs";
import { formatHunkHeader } from "../../core/hunkHeader";
import type { DiffFile, DiffLineMoveKind } from "../../core/types";
import { blendHex, hexColorDistance } from "../lib/color";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import { TRANSPARENT_BACKGROUND, type AppTheme } from "../themes";
import { expandDiffTabs } from "./codeColumns";
// STAGE: a one-sided file's gutter side (see the singleGutter cell field).
import { oneSidedFileSide, type OneSidedFileSide } from "./fileLayout";

const PIERRE_THEME = {
  light: "pierre-light",
  dark: "pierre-dark",
} as const;

type HighlightThemeInput = AppTheme | AppTheme["appearance"];

/** Resolve the default Pierre theme name needed for one light/dark appearance. */
function pierreThemeName(appearance: AppTheme["appearance"]) {
  return PIERRE_THEME[appearance];
}

/** Return the light/dark mode for a theme object or legacy appearance argument. */
function highlightThemeAppearance(theme: HighlightThemeInput) {
  return typeof theme === "string" ? theme : theme.appearance;
}

/** Resolve the Shiki/Pierre syntax theme that should color highlighted code. */
function highlighterThemeName(theme: HighlightThemeInput) {
  return typeof theme === "string"
    ? pierreThemeName(theme)
    : (theme.syntaxTheme ?? pierreThemeName(theme.appearance));
}

/** Build render options for the active syntax theme. */
function pierreRenderOptions(theme: HighlightThemeInput) {
  return {
    theme: highlighterThemeName(theme),
    useTokenTransformer: false,
    tokenizeMaxLineLength: 1_000,
    lineDiffType: "word-alt" as const,
    // STAGE: diffWordsWithSpace is ~O(n²) and synchronous — 88ms for one
    // 6k-char pair. Past the cap a line keeps highlighting, loses word emphasis.
    maxLineDiffLength: 5_000,
  };
}

type HighlightOptions = ReturnType<typeof getHighlighterOptions>;

const highlighterOptionsByKey = new Map<string, HighlightOptions>();
let queuedHighlightWork = Promise.resolve();

// STAGE: memoized per theme OBJECT — normalizeHighlightedColor calls this once
// per styled HAST element (293k on an 18.6k-line diff), so rebuilding the key
// cost more than the lookup it feeds. Relies on AppTheme being immutable after
// construction: withTransparentSurfaces returns a NEW object, App memoizes it,
// built-ins are module consts. Mutating a theme in place would serve a stale key.
const themeRenderCacheKeys = new WeakMap<AppTheme, string>();

/** Build a cache key for theme-dependent terminal colors, not just the stable UI theme id. */
function themeRenderCacheKey(theme: AppTheme) {
  const memoized = themeRenderCacheKeys.get(theme);
  if (memoized !== undefined) {
    return memoized;
  }

  const key = [
    theme.id,
    theme.syntaxTheme ?? "",
    theme.appearance,
    theme.background,
    theme.panelAlt,
    theme.contextBg,
    theme.addedBg,
    theme.removedBg,
    theme.addedContentBg,
    theme.removedContentBg,
    theme.addedSignColor,
    theme.removedSignColor,
    theme.syntaxColors.default,
    theme.syntaxColors.keyword,
    theme.syntaxColors.string,
    theme.syntaxColors.comment,
    theme.syntaxColors.number,
    theme.syntaxColors.function,
    theme.syntaxColors.property,
    theme.syntaxColors.type,
    theme.syntaxColors.variable ?? "",
    theme.syntaxColors.operator ?? "",
    theme.syntaxColors.punctuation,
  ].join(":");

  themeRenderCacheKeys.set(theme, key);
  return key;
}

type HastNode = HastTextNode | HastElementNode;

interface HastTextNode {
  type: "text";
  value: string;
}

interface HastElementNode {
  type: "element";
  tagName: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

export interface HighlightedDiffCode {
  deletionLines: Array<HastNode | undefined>;
  additionLines: Array<HastNode | undefined>;
}

export interface HighlightedSourceCode {
  lines: Array<HastNode | undefined>;
}

export interface RenderSpan {
  text: string;
  fg?: string;
  bg?: string;
  // STAGE: opentui TextAttributes bitmask (UNDERLINE for LSP diagnostics).
  // Carried through every span pipeline and forwarded by renderInlineSpans;
  // undefined means "no attributes", which is what every non-stage path emits.
  attributes?: number;
}

export interface SplitLineCell {
  kind: "context" | "addition" | "deletion" | "empty";
  sign: string;
  lineNumber?: number;
  moveKind?: DiffLineMoveKind;
  spans: RenderSpan[];
}

export interface StackLineCell {
  kind: "context" | "addition" | "deletion";
  sign: string;
  oldLineNumber?: number;
  newLineNumber?: number;
  moveKind?: DiffLineMoveKind;
  spans: RenderSpan[];
  // STAGE: file-view presentation, stamped by buildStackRows so every
  // render/measure site derives the mode from the CELL instead of threading
  // a prop through each layer.
  /** Single editor-style gutter, and WHICH side's numbers it carries: file
   *  views show the file's own (new) side; a one-sided file shows the side it
   *  has, so a deleted file's gutter is not a column of blanks. */
  singleGutter?: OneSidedFileSide;
  /** VS Code-style gutter decoration; hint cells render PLAIN backgrounds. */
  hint?: "added" | "modified" | "deleted-above";
}

export type CollapsedGapPosition = "before" | "trailing";

// STAGE: one review comment as the diff stream sees it. The stage layer owns
// the comment model (ui/lib/reviewText); this is the flattened, renderer-facing
// projection of it — a new-side anchor line and the text of the card.
export interface InlineNote {
  /** ReviewComment.id — two comments may share one anchor row. */
  id: number;
  /** The NEW-side line the card is placed under. */
  line: number;
  /** STAGE: the new-side lines the comment is ABOUT, so the rows in that span
   *  can carry a marker. Without it a saved card names a range no row shows,
   *  and the reader has to count. Optional: a note that omits them marks only
   *  the row it is anchored to. */
  start?: number;
  end?: number;
  /** Card header, e.g. "42-45". */
  label: string;
  /** Raw body; wrapped at measure/render time. */
  body: string;
  /**
   * A note being COMPOSED: the card renders a focused textarea instead of text
   * and sizes itself with noteCardDraftRows. Only the body lives here — the
   * save/cancel/input callbacks are threaded as props, because a closure on the
   * row would change its identity every render and rebuild the whole file's
   * rows (the body changing per keystroke is the part that MUST invalidate).
   */
  draft?: true;
}

/** STAGE: one file's notes, and a whole stream's, keyed by HunkDiffFile.id. */
export type InlineNotesByFile = ReadonlyMap<string, readonly InlineNote[]>;

export type DiffRow =
  | {
      type: "collapsed";
      key: string;
      fileId: string;
      hunkIndex: number;
      text: string;
      // Where this gap sits relative to the surrounding hunks; "before" attaches to
      // the gap leading into hunkIndex, "trailing" sits after the final hunk.
      position: CollapsedGapPosition;
      // 1-based inclusive file-line ranges this gap covers on each side. Expansion
      // uses these to slice the file contents that fill the gap.
      oldRange: [number, number];
      newRange: [number, number];
    }
  | {
      type: "hunk-header";
      key: string;
      fileId: string;
      hunkIndex: number;
      text: string;
    }
  | {
      type: "split-line";
      key: string;
      fileId: string;
      hunkIndex: number;
      left: SplitLineCell;
      right: SplitLineCell;
      /** STAGE: inside some comment's line span — the rail marks it. */
      commented?: true;
      // True when this row was synthesized to fill an expanded collapsed gap.
      // Expanded rows carry the neighbor hunk's index for ordering but must not
      // count toward that hunk's bounds or anchor position.
      isExpansionRow?: true;
    }
  | {
      type: "stack-line";
      key: string;
      fileId: string;
      hunkIndex: number;
      cell: StackLineCell;
      isExpansionRow?: true;
      /** STAGE: inside some comment's line span — the rail marks it. */
      commented?: true;
    }
  // STAGE: an inline review note. Emitted by BOTH row builders, only when
  // notes are supplied, and only as their final step — in the stack builder
  // that means after applyHintTransform, which deletes the deletion rows a
  // card must never be orphaned from (split has no such transform). Variable
  // height: see noteCardLines, which BOTH the measurer and the renderer call.
  | {
      type: "note";
      /** Includes noteId — two comments may share an anchor row. */
      key: string;
      fileId: string;
      hunkIndex: number;
      noteId: number;
      /** Card header, e.g. "42-45". */
      label: string;
      /** Raw body; wrapped at measure/render time (the builders have no width). */
      body: string;
      /** Composing: render a textarea, size with noteCardDraftRows. */
      draft?: true;
      /**
       * Which builder emitted this card. Carried on the ROW because neither
       * measureRenderedRowHeight nor renderRow receives `layout`, and a SPLIT
       * card docks under the new-side pane while a stack card spans the width
       * (noteCardLayout). Build-time fact, combined with the render-time width.
       */
      layout: "split" | "stack";
    };

/** Replace tabs with fixed spaces so terminal cell widths stay predictable. */
function tabify(text: string) {
  return expandDiffTabs(sanitizeTerminalLine(text));
}

const EMPTY_STYLE_VALUES = new Map<string, string>();
// Pierre reuses the same tiny set of inline style strings across many token spans.
// Caching the parsed key/value pairs avoids reparsing identical `color:#...` snippets
// every time split/stack row builders revisit the same highlighted lines.
const parsedStyleValueCache = new Map<string, Map<string, string>>();

/** Parse an inline CSS style string from Pierre's highlighted HAST output. */
function parseStyleValue(styleValue: unknown) {
  if (typeof styleValue !== "string") {
    return EMPTY_STYLE_VALUES;
  }

  const cached = parsedStyleValueCache.get(styleValue);
  if (cached) {
    return cached;
  }

  const styles = new Map<string, string>();
  for (const segment of styleValue.split(";")) {
    const separator = segment.indexOf(":");
    if (separator <= 0) {
      continue;
    }

    const key = segment.slice(0, separator).trim();
    const value = segment.slice(separator + 1).trim();
    if (key && value) {
      styles.set(key, value);
    }
  }

  parsedStyleValueCache.set(styleValue, styles);
  return styles;
}

const RESERVED_PIERRE_TOKEN_COLORS = {
  dark: {
    "#ff6762": "keyword",
    "#ff855e": "keyword",
    "#ff678d": "keyword",
    "#d568ea": "keyword",
    "#9d6afb": "function",
    "#ffab16": "default",
    "#ffca00": "default",
    "#68cdf2": "number",
    "#5ecc71": "string",
    "#ffa359": "property",
    "#a3a3a3": "variable",
    "#08c0ef": "operator",
    "#636363": "punctuation",
  },
  light: {
    "#d52c36": "keyword",
    "#d5512f": "keyword",
    "#d32a61": "keyword",
    "#fc2b73": "keyword",
    "#a631be": "keyword",
    "#c635e4": "keyword",
    "#693acf": "function",
    "#7b43f8": "function",
    "#d5901c": "default",
    "#d5a910": "default",
    "#1ca1c7": "number",
    "#199f43": "string",
    "#d47628": "property",
    "#a3a3a3": "variable",
    "#08c0ef": "operator",
    "#636363": "punctuation",
  },
} as const;
// After style parsing, token colors still need one normalization step so syntax hues never
// collide with diff-semantic add/remove colors. Cache that remap per theme because themes that
// share an appearance can still use different syntax palettes.
const normalizedColorCache = new Map<string, Map<string, string>>();
// The expensive part after highlighting is walking Pierre's HAST line tree and flattening it
// into terminal spans. The same highlighted line objects are reused when files remount or when
// we build both split and stack rows, so memoize flattened spans by line node + theme/background.
const flattenedHighlightedLineCache = new WeakMap<HastNode, Map<string, RenderSpan[]>>();
const MIN_WORD_DIFF_BG_DISTANCE = 28;
const WORD_DIFF_BLEND_STEP = 0.005;
const WORD_DIFF_MAX_BLEND = 0.2;
const wordDiffBackgroundCache = new Map<string, Record<SplitLineCell["kind"], string>>();

/** Blend toward the semantic sign color just enough to hit the minimum visible contrast. */
function strengthenWordDiffBg(lineBg: string, signColor: string) {
  let strongestCandidate = lineBg;
  const maxSteps = Math.floor(WORD_DIFF_MAX_BLEND / WORD_DIFF_BLEND_STEP);

  for (let step = 1; step <= maxSteps; step += 1) {
    const blendRatio = step * WORD_DIFF_BLEND_STEP;
    const candidate = blendHex(signColor, lineBg, blendRatio);
    strongestCandidate = candidate;

    if (hexColorDistance(candidate, lineBg) >= MIN_WORD_DIFF_BG_DISTANCE) {
      return candidate;
    }
  }

  return strongestCandidate;
}

/** Return whether a theme color can safely participate in RGB distance and blend math. */
function isHexThemeColor(color: string) {
  return /^#[0-9a-f]{6}$/i.test(color);
}

/** Resolve one word-diff background without turning transparent surfaces into black blends. */
function resolveWordDiffHighlightBg(contentBg: string, lineBg: string, signColor: string) {
  if (contentBg === TRANSPARENT_BACKGROUND || lineBg === TRANSPARENT_BACKGROUND) {
    return contentBg;
  }

  if (!isHexThemeColor(contentBg) || !isHexThemeColor(lineBg)) {
    return contentBg;
  }

  return hexColorDistance(contentBg, lineBg) >= MIN_WORD_DIFF_BG_DISTANCE
    ? contentBg
    : strengthenWordDiffBg(lineBg, signColor);
}

/** Resolve the inline word-diff background, strengthening theme colors that are too subtle to see. */
function wordDiffHighlightBg(kind: SplitLineCell["kind"], theme: AppTheme) {
  const cacheKey = [themeRenderCacheKey(theme), theme.contextContentBg, theme.panelAlt].join(":");
  let cached = wordDiffBackgroundCache.get(cacheKey);
  if (!cached) {
    const addition = resolveWordDiffHighlightBg(
      theme.addedContentBg,
      theme.addedBg,
      theme.addedSignColor,
    );
    const deletion = resolveWordDiffHighlightBg(
      theme.removedContentBg,
      theme.removedBg,
      theme.removedSignColor,
    );

    cached = {
      addition,
      context: theme.contextContentBg,
      deletion,
      empty: theme.panelAlt,
    };
    wordDiffBackgroundCache.set(cacheKey, cached);
  }

  return cached[kind];
}

/** Remap Pierre token hues that collide with diff add/remove semantics into theme-safe syntax colors. */
function normalizeHighlightedColor(color: string | undefined, theme: AppTheme) {
  if (!color) {
    return color;
  }

  const themeKey = themeRenderCacheKey(theme);
  let cacheForTheme = normalizedColorCache.get(themeKey);
  if (!cacheForTheme) {
    cacheForTheme = new Map<string, string>();
    normalizedColorCache.set(themeKey, cacheForTheme);
  }

  const cached = cacheForTheme.get(color);
  if (cached) {
    return cached;
  }

  const normalized = color.trim().toLowerCase();
  const reserved =
    RESERVED_PIERRE_TOKEN_COLORS[theme.appearance][
      normalized as keyof (typeof RESERVED_PIERRE_TOKEN_COLORS)[typeof theme.appearance]
    ];
  const resolvedColor = reserved
    ? (theme.syntaxColors[reserved] ??
      (reserved === "operator" ? theme.syntaxColors.punctuation : theme.syntaxColors.default))
    : color;
  cacheForTheme.set(color, resolvedColor);
  return resolvedColor;
}

/** Append a span while coalescing adjacent runs with identical colors. */
function mergeSpan(target: RenderSpan[], next: RenderSpan) {
  if (next.text.length === 0) {
    return;
  }

  const previous = target[target.length - 1];
  // STAGE: attributes join the run identity — without it an underlined
  // diagnostic piece would merge into its plain neighbour (or erase it).
  if (
    previous &&
    previous.fg === next.fg &&
    previous.bg === next.bg &&
    previous.attributes === next.attributes
  ) {
    previous.text += next.text;
    return;
  }

  target.push(next);
}

/** Flatten one highlighted HAST line into terminal-friendly styled text spans. */
// STAGE: exported so the review list can paint its quoted anchor lines with
// the same spans the diff uses — highlighting there is what separates the
// code from the comment under it.
export function flattenHighlightedLine(
  node: HastNode | undefined,
  theme: AppTheme,
  emphasisBg: string,
) {
  if (!node) {
    return [];
  }

  const cacheKey = `${themeRenderCacheKey(theme)}:${emphasisBg}`;
  const cachedByTheme = flattenedHighlightedLineCache.get(node);
  const cached = cachedByTheme?.get(cacheKey);
  if (cached) {
    return cached;
  }

  // Cache hits here are what make revisiting/remounting already-highlighted files cheap:
  // we skip the full recursive walk and return the already-flattened terminal spans.

  const spans: RenderSpan[] = [];
  const colorVariable = theme.appearance === "light" ? "--diffs-token-light" : "--diffs-token-dark";

  const visit = (current: HastNode | undefined, inherited: Pick<RenderSpan, "fg" | "bg">) => {
    if (!current) {
      return;
    }

    if (current.type === "text") {
      // Pierre injects a "\n" placeholder into empty line nodes so they aren't childless.
      // Strip it the same way cleanDiffLine does for the unhighlighted path, or the literal
      // newline ends up in the span text and breaks terminal row rendering.
      mergeSpan(spans, {
        text: tabify(cleanLastNewline(current.value)),
        fg: inherited.fg,
        bg: inherited.bg,
      });
      return;
    }

    const properties = current.properties ?? {};
    const styles = parseStyleValue(properties.style);
    const nextStyle: Pick<RenderSpan, "fg" | "bg"> = {
      // Newer Pierre output can emit direct `color:#...` styles instead of theme CSS variables.
      fg: normalizeHighlightedColor(
        styles.get(colorVariable) ?? styles.get("color") ?? inherited.fg,
        theme,
      ),
      // Pierre marks inline word-diff emphasis spans with a data attribute rather than a separate row kind.
      bg: Object.hasOwn(properties, "data-diff-span") ? emphasisBg : inherited.bg,
    };

    for (const child of current.children ?? []) {
      visit(child, nextStyle);
    }
  };

  visit(node, {});

  const nextCachedByTheme = cachedByTheme ?? new Map<string, RenderSpan[]>();
  nextCachedByTheme.set(cacheKey, spans);
  if (!cachedByTheme) {
    flattenedHighlightedLineCache.set(node, nextCachedByTheme);
  }

  return spans;
}

/** Normalize one raw diff line before rendering. */
function cleanDiffLine(line: string | undefined) {
  return tabify(cleanLastNewline(line ?? ""));
}

/** Build the normalized render model for one split-view cell. */
function makeSplitCell(
  kind: SplitLineCell["kind"],
  lineNumber: number | undefined,
  rawLine: string | undefined,
  highlightedLine: HastNode | undefined,
  theme: AppTheme,
  moveKind?: DiffLineMoveKind,
) {
  if (kind === "empty") {
    return {
      kind,
      sign: " ",
      spans: [],
    } satisfies SplitLineCell;
  }

  // Startup renders often build rows before highlighted HAST exists, so keep that plain-text path cheap.
  // Once highlighted spans are available, avoid touching the raw source line unless flattening
  // produced nothing. That keeps newline stripping + tab expansion off the hot path.
  let spans: RenderSpan[];
  if (highlightedLine === undefined) {
    const fallbackText = cleanDiffLine(rawLine);
    spans = fallbackText.length > 0 ? [{ text: fallbackText }] : [];
  } else {
    spans = flattenHighlightedLine(highlightedLine, theme, wordDiffHighlightBg(kind, theme));

    if (spans.length === 0) {
      const fallbackText = cleanDiffLine(rawLine);
      spans = fallbackText.length > 0 ? [{ text: fallbackText }] : [];
    }
  }

  return {
    kind,
    sign: kind === "addition" ? "+" : kind === "deletion" ? "-" : " ",
    lineNumber,
    moveKind,
    spans,
  } satisfies SplitLineCell;
}

/** Build the normalized render model for one stack-view cell. */
function makeStackCell(
  kind: StackLineCell["kind"],
  oldLineNumber: number | undefined,
  newLineNumber: number | undefined,
  rawLine: string | undefined,
  highlightedLine: HastNode | undefined,
  theme: AppTheme,
  moveKind?: DiffLineMoveKind,
) {
  // Same lazy-fallback strategy as split cells: only normalize the raw source line when we really
  // need the plain-text fallback, not when highlighted spans are already ready to reuse.
  let spans: RenderSpan[];
  if (highlightedLine === undefined) {
    const fallbackText = cleanDiffLine(rawLine);
    spans = fallbackText.length > 0 ? [{ text: fallbackText }] : [];
  } else {
    spans = flattenHighlightedLine(highlightedLine, theme, wordDiffHighlightBg(kind, theme));

    if (spans.length === 0) {
      const fallbackText = cleanDiffLine(rawLine);
      spans = fallbackText.length > 0 ? [{ text: fallbackText }] : [];
    }
  }

  return {
    kind,
    sign: kind === "addition" ? "+" : kind === "deletion" ? "-" : " ",
    oldLineNumber,
    newLineNumber,
    moveKind,
    spans,
  } satisfies StackLineCell;
}

/** Describe one collapsed unchanged region in the diff stream. */
function collapsedRowText(lines: number) {
  return `${lines} unchanged ${lines === 1 ? "line" : "lines"}`;
}

/** Compute the file-line ranges covered by the gap leading into one hunk. */
function leadingCollapsedRanges(hunk: FileDiffMetadata["hunks"][number]) {
  return {
    oldRange: [hunk.deletionStart - hunk.collapsedBefore, hunk.deletionStart - 1] as [
      number,
      number,
    ],
    newRange: [hunk.additionStart - hunk.collapsedBefore, hunk.additionStart - 1] as [
      number,
      number,
    ],
  };
}

/** Compute the file-line ranges covered by the trailing gap after the final hunk. */
function trailingCollapsedRanges(
  lastHunk: FileDiffMetadata["hunks"][number],
  trailingLines: number,
) {
  const oldStart = lastHunk.deletionStart + lastHunk.deletionCount;
  const newStart = lastHunk.additionStart + lastHunk.additionCount;
  return {
    oldRange: [oldStart, oldStart + trailingLines - 1] as [number, number],
    newRange: [newStart, newStart + trailingLines - 1] as [number, number],
  };
}

/** Count hidden unchanged lines after the final visible hunk when Pierre omits them. */
export function trailingCollapsedLines(metadata: FileDiffMetadata) {
  const lastHunk = metadata.hunks.at(-1);
  if (!lastHunk || metadata.isPartial) {
    return 0;
  }

  const additionRemaining =
    metadata.additionLines.length - (lastHunk.additionLineIndex + lastHunk.additionCount);
  const deletionRemaining =
    metadata.deletionLines.length - (lastHunk.deletionLineIndex + lastHunk.deletionCount);

  if (additionRemaining !== deletionRemaining) {
    return 0;
  }

  return Math.max(additionRemaining, 0);
}

/** Prepare syntax highlighting for one language/theme pair using Pierre's shared highlighter. */
async function prepareHighlighter(language: string | undefined, theme: HighlightThemeInput) {
  const resolvedLanguage = language ?? "text";
  const syntaxTheme = highlighterThemeName(theme);
  const cacheKey = `${syntaxTheme}:${resolvedLanguage}`;
  const options =
    highlighterOptionsByKey.get(cacheKey) ??
    getHighlighterOptions(resolvedLanguage, {
      theme: syntaxTheme,
    });

  if (!highlighterOptionsByKey.has(cacheKey)) {
    highlighterOptionsByKey.set(cacheKey, options);
  }

  return getSharedHighlighter({
    ...options,
    preferredHighlighter: "shiki-wasm",
  });
}

/** Queue highlight rendering so startup work stays serialized without starving input/render timers. */
function queueHighlightedWork<T>(run: () => T) {
  const queued = queuedHighlightWork.then(
    () =>
      new Promise<T>((resolve, reject) => {
        // Highlighting is CPU-heavy background work. Scheduling each serialized job as a timer,
        // rather than a microtask, yields back to OpenTUI input and frame timers between files.
        setTimeout(() => {
          try {
            resolve(run());
          } catch (error) {
            reject(error);
          }
        }, 0);
      }),
  );

  queuedHighlightWork = queued.then(
    () => undefined,
    () => undefined,
  );

  return queued;
}

/** Normalize source text the same way expanded-row slicing does before highlighting. */
function normalizeSourceText(text: string) {
  return text.replaceAll("\r\n", "\n");
}

/** Build Pierre file contents for a full-source highlight request. */
function sourceFileContents(file: DiffFile, text: string, language: string | undefined) {
  const contents: FileContents = {
    name: file.path,
    contents: normalizeSourceText(text),
    cacheKey: `${file.id}:${file.path}:${language ?? ""}:${text.length}`,
  };

  if (language) {
    contents.lang = language as FileContents["lang"];
  }

  return contents;
}

/**
 * Pierre highlights unchanged context on both diff sides even though split/stack rendering later
 * cares only about the styled code spans. Reuse one side's line node for both arrays so identical
 * context flattens once and the existing WeakMap span cache can fan that result back out.
 */
function aliasHighlightedContextLines(file: DiffFile, highlighted: HighlightedDiffCode) {
  for (const hunk of file.metadata.hunks) {
    let deletionLineIndex = hunk.deletionLineIndex;
    let additionLineIndex = hunk.additionLineIndex;

    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        for (let offset = 0; offset < content.lines; offset += 1) {
          const sharedLine =
            highlighted.additionLines[additionLineIndex + offset] ??
            highlighted.deletionLines[deletionLineIndex + offset];

          if (!sharedLine) {
            continue;
          }

          highlighted.deletionLines[deletionLineIndex + offset] = sharedLine;
          highlighted.additionLines[additionLineIndex + offset] = sharedLine;
        }

        deletionLineIndex += content.lines;
        additionLineIndex += content.lines;
        continue;
      }

      deletionLineIndex += content.deletions;
      additionLineIndex += content.additions;
    }
  }

  return highlighted;
}

/** Highlight a diff file and return just the rendered line trees the UI needs. */
export async function loadHighlightedDiff(
  file: DiffFile,
  theme: HighlightThemeInput = "dark",
  // STAGE: "new" skips the OLD side's highlighting — for views that never
  // render deletion rows (hints; any-mode clean files) the old side is pure
  // waste, and the budget in useHighlightedDiff counts accordingly. HONEST
  // MECHANISM (review-probed): the renderer iterates from HUNK metadata, so
  // an empty deletionLines doesn't skip the walk — each old-side read is
  // undefined and the side collapses into one bounded garbage line whose
  // HAST nothing ever consumes (deletion rows don't render in this mode;
  // per-line consumers see undefined → the plain-text fallback). The real
  // saving is the per-line grammar work and HAST for a context-dominated
  // side; word-diff decorations are also skipped (deletion line == null),
  // which the hints philosophy accepts — the gutter carries the signal.
  sides: "both" | "new" = "both",
): Promise<HighlightedDiffCode> {
  const metadata = sides === "new" ? { ...file.metadata, deletionLines: [] } : file.metadata;
  try {
    const highlighter = await prepareHighlighter(file.language, theme);
    // STAGE: awaited, not returned bare — a returned promise's rejection skips
    // the local catch, so the plain-text retry below never ran.
    return await queueHighlightedWork(() => {
      const highlighted = renderDiffWithHighlighter(
        metadata,
        highlighter,
        pierreRenderOptions(theme),
      );
      return aliasHighlightedContextLines(file, {
        deletionLines: highlighted.code.deletionLines as Array<HastNode | undefined>,
        additionLines: highlighted.code.additionLines as Array<HastNode | undefined>,
      });
    });
  } catch {
    const fallbackTheme = highlightThemeAppearance(theme);
    const highlighter = await prepareHighlighter("text", fallbackTheme);
    return await queueHighlightedWork(() => {
      const highlighted = renderDiffWithHighlighter(
        { ...metadata, lang: "text" },
        highlighter,
        pierreRenderOptions(fallbackTheme),
      );
      return aliasHighlightedContextLines(file, {
        deletionLines: highlighted.code.deletionLines as Array<HastNode | undefined>,
        additionLines: highlighted.code.additionLines as Array<HastNode | undefined>,
      });
    });
  }
}

/** Highlight a full source file for unchanged lines synthesized during gap expansion. */
export async function loadHighlightedSourceLines({
  file,
  text,
  theme = "dark",
}: {
  file: DiffFile;
  text: string;
  theme?: HighlightThemeInput;
}): Promise<HighlightedSourceCode> {
  try {
    const highlighter = await prepareHighlighter(file.language, theme);
    // STAGE: awaited for the same reason as loadHighlightedDiff.
    return await queueHighlightedWork(() => {
      const highlighted = renderFileWithHighlighter(
        sourceFileContents(file, text, file.language),
        highlighter,
        pierreRenderOptions(theme),
      );
      return {
        lines: highlighted.code as Array<HastNode | undefined>,
      };
    });
  } catch {
    const fallbackTheme = highlightThemeAppearance(theme);
    const highlighter = await prepareHighlighter("text", fallbackTheme);
    return await queueHighlightedWork(() => {
      const highlighted = renderFileWithHighlighter(
        sourceFileContents(file, text, "text"),
        highlighter,
        pierreRenderOptions(fallbackTheme),
      );
      return {
        lines: highlighted.code as Array<HastNode | undefined>,
      };
    });
  }
}

/** Convert one highlighted full-source line into the spans used by expanded context rows. */
export function spansForHighlightedSourceLine(
  rawLine: string | undefined,
  highlightedLine: HastNode | undefined,
  theme: AppTheme,
): RenderSpan[] {
  if (highlightedLine === undefined) {
    const fallbackText = cleanDiffLine(rawLine);
    return fallbackText.length > 0 ? [{ text: fallbackText }] : [];
  }

  const spans = flattenHighlightedLine(highlightedLine, theme, theme.contextContentBg);
  if (spans.length > 0) {
    return spans;
  }

  const fallbackText = cleanDiffLine(rawLine);
  return fallbackText.length > 0 ? [{ text: fallbackText }] : [];
}

/** Expand Pierre metadata into the flat split-view row stream consumed by the renderer. */
export function buildSplitRows(
  file: DiffFile,
  highlighted: HighlightedDiffCode | null,
  theme: AppTheme,
  // STAGE: inline review cards, docked under the new-side pane. Omitted by
  // staging and conflict resolution, which never render split anyway.
  notes?: readonly InlineNote[],
): DiffRow[] {
  const rows: DiffRow[] = [];
  const deletionLines = highlighted?.deletionLines ?? [];
  const additionLines = highlighted?.additionLines ?? [];

  for (const [hunkIndex, hunk] of file.metadata.hunks.entries()) {
    if (hunk.collapsedBefore > 0) {
      rows.push({
        type: "collapsed",
        key: `${file.id}:collapsed:${hunkIndex}`,
        fileId: file.id,
        hunkIndex,
        text: collapsedRowText(hunk.collapsedBefore),
        position: "before",
        ...leadingCollapsedRanges(hunk),
      });
    }

    rows.push({
      type: "hunk-header",
      key: `${file.id}:header:${hunkIndex}`,
      fileId: file.id,
      hunkIndex,
      text: formatHunkHeader(hunk),
    });

    let deletionLineIndex = hunk.deletionLineIndex;
    let additionLineIndex = hunk.additionLineIndex;
    let deletionLineNumber = hunk.deletionStart;
    let additionLineNumber = hunk.additionStart;

    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        for (let offset = 0; offset < content.lines; offset += 1) {
          rows.push({
            type: "split-line",
            key: `${file.id}:split:${hunkIndex}:context:${deletionLineIndex + offset}:${additionLineIndex + offset}`,
            fileId: file.id,
            hunkIndex,
            left: makeSplitCell(
              "context",
              deletionLineNumber + offset,
              file.metadata.deletionLines[deletionLineIndex + offset],
              deletionLines[deletionLineIndex + offset],
              theme,
            ),
            right: makeSplitCell(
              "context",
              additionLineNumber + offset,
              file.metadata.additionLines[additionLineIndex + offset],
              additionLines[additionLineIndex + offset],
              theme,
            ),
          });
        }

        deletionLineIndex += content.lines;
        additionLineIndex += content.lines;
        deletionLineNumber += content.lines;
        additionLineNumber += content.lines;
        continue;
      }

      // Split mode keeps deletions and additions visually paired, padding the shorter side with empty cells.
      const pairedLines = Math.max(content.deletions, content.additions);
      for (let offset = 0; offset < pairedLines; offset += 1) {
        const hasDeletion = offset < content.deletions;
        const hasAddition = offset < content.additions;

        rows.push({
          type: "split-line",
          key: `${file.id}:split:${hunkIndex}:change:${deletionLineIndex + offset}:${additionLineIndex + offset}`,
          fileId: file.id,
          hunkIndex,
          left: hasDeletion
            ? makeSplitCell(
                "deletion",
                deletionLineNumber + offset,
                file.metadata.deletionLines[deletionLineIndex + offset],
                deletionLines[deletionLineIndex + offset],
                theme,
                file.lineMoveKinds?.deletionLines[deletionLineIndex + offset],
              )
            : makeSplitCell("empty", undefined, undefined, undefined, theme),
          right: hasAddition
            ? makeSplitCell(
                "addition",
                additionLineNumber + offset,
                file.metadata.additionLines[additionLineIndex + offset],
                additionLines[additionLineIndex + offset],
                theme,
                file.lineMoveKinds?.additionLines[additionLineIndex + offset],
              )
            : makeSplitCell("empty", undefined, undefined, undefined, theme),
        });
      }

      deletionLineIndex += content.deletions;
      additionLineIndex += content.additions;
      deletionLineNumber += content.deletions;
      additionLineNumber += content.additions;
    }
  }

  const trailingLines = trailingCollapsedLines(file.metadata);
  const lastHunk = file.metadata.hunks.at(-1);
  if (trailingLines > 0 && lastHunk) {
    rows.push({
      type: "collapsed",
      key: `${file.id}:collapsed:trailing`,
      fileId: file.id,
      hunkIndex: file.metadata.hunks.length - 1,
      text: collapsedRowText(trailingLines),
      position: "trailing",
      ...trailingCollapsedRanges(lastHunk, trailingLines),
    });
  }

  // STAGE: cards LAST, same as the stack builder — and split has no hints
  // transform to outlive, so this is purely for symmetry of placement.
  return notes && notes.length > 0 ? insertNoteRows(rows, notes, "split") : rows;
}

/** Expand Pierre metadata into the flat stack-view row stream consumed by the renderer. */
// STAGE: file-view presentation styles (stage's v-cycle). Both use the
// single editor-style gutter; "hints" additionally REWRITES the row stream:
// deletion rows disappear and gutter decorations mark the changes, VS Code
// editor style. Living inside the builder keeps render and geometry in
// agreement by construction — both consume the same rows.
export type FileViewStyle = "hints" | "inplace";

/**
 * STAGE: the hints transform. Deletion rows are dropped; within each change
 * segment additions PAIRED with dropped deletions mark "modified" (a change
 * in place), excess additions mark "added", and a deletion run with no
 * paired additions puts a "deleted-above" wedge on the next surviving line
 * (or the previous one at EOF). Hint cells render plain backgrounds — the
 * gutter carries the signal.
 */
function applyHintTransform(rows: DiffRow[]): DiffRow[] {
  const out: DiffRow[] = [];
  let pendingDeletions = 0;
  const lastStackLine = () => {
    for (let index = out.length - 1; index >= 0; index -= 1) {
      const candidate = out[index]!;
      if (candidate.type === "stack-line") {
        return candidate;
      }
    }
    return undefined;
  };
  for (const row of rows) {
    if (row.type !== "stack-line") {
      out.push(row);
      continue;
    }
    if (row.cell.kind === "deletion") {
      pendingDeletions += 1;
      continue;
    }
    if (row.cell.kind === "addition") {
      const hint = pendingDeletions > 0 ? "modified" : "added";
      if (pendingDeletions > 0) {
        pendingDeletions -= 1;
      }
      out.push({ ...row, cell: { ...row.cell, hint, sign: "▎" } });
      continue;
    }
    // Context: a surviving deletion run with no paired addition marks here.
    if (pendingDeletions > 0) {
      pendingDeletions = 0;
      out.push({ ...row, cell: { ...row.cell, hint: "deleted-above", sign: "◂" } });
      continue;
    }
    out.push(row);
  }
  if (pendingDeletions > 0) {
    // Deletions at EOF: attach the wedge below the last surviving line. An
    // already-hinted last line (a modified/added row that consumed part of
    // the run) deliberately keeps its own mark — the area is flagged as
    // changed either way, and one cell can carry one sign.
    const last = lastStackLine();
    if (last && !last.cell.hint) {
      last.cell = { ...last.cell, hint: "deleted-above", sign: "◂" };
    }
  }
  return out;
}

/**
 * STAGE: place a card under each note's anchor row. Runs LAST, after the hints
 * transform: a note inserted before it would survive while its anchor row was
 * deleted, leaving a card floating between unrelated lines.
 *
 * NEW-SIDE ONLY. A comment made on a pure-deletion selection addresses old-side
 * numbers and has no surviving row to attach to in the default file view, so it
 * renders no card and lives in the `#` list alone — the same rule as the tint
 * this replaced. A note whose anchor line is not rendered at all (inside a
 * collapsed gap) is skipped for the same reason: never guess a position.
 *
 * Two comments on one anchor row render two cards in append order.
 */
function insertNoteRows(
  rows: DiffRow[],
  notes: readonly InlineNote[],
  layout: "split" | "stack",
): DiffRow[] {
  const byLine = new Map<number, InlineNote[]>();
  for (const note of notes) {
    const anchored = byLine.get(note.line);
    if (anchored) {
      anchored.push(note);
    } else {
      byLine.set(note.line, [note]);
    }
  }

  // STAGE: every new-side line any comment covers, so the rows in between the
  // anchor and the card are marked too — a card claiming "4-6" with nothing on
  // 4 or 5 makes the reader count rows to find its subject.
  const commentedLines = new Set<number>();
  for (const note of notes) {
    const from = note.start ?? note.line;
    const to = note.end ?? note.line;
    for (let line = from; line <= to; line += 1) {
      commentedLines.add(line);
    }
  }

  const out: DiffRow[] = [];
  for (const row of rows) {
    const rowLine =
      row.type === "stack-line"
        ? row.cell.newLineNumber
        : row.type === "split-line"
          ? row.right.lineNumber
          : undefined;
    out.push(
      rowLine !== undefined && commentedLines.has(rowLine)
        ? ({ ...row, commented: true } as DiffRow)
        : row,
    );
    // The new side, whichever shape the row is: stack keeps both numbers on
    // one cell, split puts the new side in `right` — the same rule hunk uses
    // to match an anchor against a split row.
    const newLineNumber =
      row.type === "stack-line"
        ? row.cell.newLineNumber
        : row.type === "split-line"
          ? row.right.lineNumber
          : undefined;
    if (newLineNumber === undefined) {
      continue;
    }
    const anchored = byLine.get(newLineNumber);
    if (!anchored) {
      continue;
    }
    for (const note of anchored) {
      out.push({
        type: "note",
        key: `${row.fileId}:note:${note.id}`,
        fileId: row.fileId,
        hunkIndex: row.hunkIndex,
        noteId: note.id,
        label: note.label,
        body: note.body,
        ...(note.draft ? { draft: true as const } : {}),
        layout,
      });
    }
  }
  return out;
}

// STAGE: Pierre can split a change block into several groups to align similar
// lines side by side. Stack rows and search follow Git's deletion-then-addition
// order within the original block, which the staging cursor also uses.
export function* stackHunkContent(hunk: Hunk) {
  let change: ChangeContent | undefined;
  for (const content of hunk.hunkContent) {
    if (content.type === "context") {
      if (change) {
        yield change;
        change = undefined;
      }
      yield content;
      continue;
    }

    change = change
      ? {
          ...change,
          deletions: change.deletions + content.deletions,
          additions: change.additions + content.additions,
        }
      : content;
  }
  if (change) {
    yield change;
  }
}

export function buildStackRows(
  file: DiffFile,
  highlighted: HighlightedDiffCode | null,
  theme: AppTheme,
  // STAGE: see FileViewStyle above.
  fileViewStyle?: FileViewStyle,
  // STAGE: inline review cards for THIS file (see insertNoteRows). Omitted by
  // staging and conflict resolution, which is what makes them provably
  // unaffected by the feature.
  notes?: readonly InlineNote[],
): DiffRow[] {
  const rows: DiffRow[] = [];
  const deletionLines = highlighted?.deletionLines ?? [];
  const additionLines = highlighted?.additionLines ?? [];

  for (const [hunkIndex, hunk] of file.metadata.hunks.entries()) {
    if (hunk.collapsedBefore > 0) {
      rows.push({
        type: "collapsed",
        key: `${file.id}:stack:collapsed:${hunkIndex}`,
        fileId: file.id,
        hunkIndex,
        text: collapsedRowText(hunk.collapsedBefore),
        position: "before",
        ...leadingCollapsedRanges(hunk),
      });
    }

    rows.push({
      type: "hunk-header",
      key: `${file.id}:stack:header:${hunkIndex}`,
      fileId: file.id,
      hunkIndex,
      text: formatHunkHeader(hunk),
    });

    let deletionLineIndex = hunk.deletionLineIndex;
    let additionLineIndex = hunk.additionLineIndex;
    let deletionLineNumber = hunk.deletionStart;
    let additionLineNumber = hunk.additionStart;

    for (const content of stackHunkContent(hunk)) {
      if (content.type === "context") {
        for (let offset = 0; offset < content.lines; offset += 1) {
          rows.push({
            type: "stack-line",
            key: `${file.id}:stack:${hunkIndex}:context:${deletionLineIndex + offset}:${additionLineIndex + offset}`,
            fileId: file.id,
            hunkIndex,
            cell: makeStackCell(
              "context",
              deletionLineNumber + offset,
              additionLineNumber + offset,
              file.metadata.additionLines[additionLineIndex + offset],
              additionLines[additionLineIndex + offset],
              theme,
            ),
          });
        }

        deletionLineIndex += content.lines;
        additionLineIndex += content.lines;
        deletionLineNumber += content.lines;
        additionLineNumber += content.lines;
        continue;
      }

      for (let offset = 0; offset < content.deletions; offset += 1) {
        rows.push({
          type: "stack-line",
          key: `${file.id}:stack:${hunkIndex}:deletion:${deletionLineIndex + offset}`,
          fileId: file.id,
          hunkIndex,
          cell: makeStackCell(
            "deletion",
            deletionLineNumber + offset,
            undefined,
            file.metadata.deletionLines[deletionLineIndex + offset],
            deletionLines[deletionLineIndex + offset],
            theme,
            file.lineMoveKinds?.deletionLines[deletionLineIndex + offset],
          ),
        });
      }

      for (let offset = 0; offset < content.additions; offset += 1) {
        rows.push({
          type: "stack-line",
          key: `${file.id}:stack:${hunkIndex}:addition:${additionLineIndex + offset}`,
          fileId: file.id,
          hunkIndex,
          cell: makeStackCell(
            "addition",
            undefined,
            additionLineNumber + offset,
            file.metadata.additionLines[additionLineIndex + offset],
            additionLines[additionLineIndex + offset],
            theme,
            file.lineMoveKinds?.additionLines[additionLineIndex + offset],
          ),
        });
      }

      deletionLineIndex += content.deletions;
      additionLineIndex += content.additions;
      deletionLineNumber += content.deletions;
      additionLineNumber += content.additions;
    }
  }

  const trailingLines = trailingCollapsedLines(file.metadata);
  const lastHunk = file.metadata.hunks.at(-1);
  if (trailingLines > 0 && lastHunk) {
    rows.push({
      type: "collapsed",
      key: `${file.id}:stack:collapsed:trailing`,
      fileId: file.id,
      hunkIndex: file.metadata.hunks.length - 1,
      text: collapsedRowText(trailingLines),
      position: "trailing",
      ...trailingCollapsedRanges(lastHunk, trailingLines),
    });
  }

  // STAGE: single-gutter presentation — stamp it on every cell (render/measure
  // sites read the CELL), then apply the hints rewrite. Two sources: a file
  // view, whose gutter is the file's own new side; and a one-sided file, whose
  // other number column would be blank on every row (a property of the FILE, so
  // it holds in a narrow pane too, not only where split collapsed it).
  // The FILE's side wins where both apply: a deleted file is shown through the
  // in-place file view as well (mainContent forces it — the deletion IS the
  // content there), and the new side it does not have would print that column
  // of blanks the single gutter exists to avoid.
  const gutterSide = oneSidedFileSide(file) ?? (fileViewStyle ? ("new" as const) : undefined);
  let presented = rows;
  if (gutterSide) {
    const stamped = rows.map((row) =>
      row.type === "stack-line" ? { ...row, cell: { ...row.cell, singleGutter: gutterSide } } : row,
    );
    presented = fileViewStyle === "hints" ? applyHintTransform(stamped) : stamped;
  }

  // STAGE: cards LAST — after the hints transform has dropped its rows.
  return notes && notes.length > 0 ? insertNoteRows(presented, notes, "stack") : presented;
}
