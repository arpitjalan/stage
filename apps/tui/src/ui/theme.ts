// Chrome palette derivation ported from hunk (https://github.com/modem-dev/hunk, MIT
// license), src/ui/themes.ts. stage keeps the same theme ids as hunkdiff/opentui so the
// app chrome and the embedded diff renderer always agree on colors.

import type { ThemeMode } from "@opentui/core";
import {
  resolveTheme as resolveHunkTheme,
  withTransparentSurfaces as hunkTransparentSurfaces,
  type AppTheme,
} from "../hunkdiff/opentui";
import { blendHex, contrastRatio, relativeLuminance } from "../lib/color";
import {
  BUNDLED_SHIKI_THEME_BACKGROUNDS,
  BUNDLED_SHIKI_THEME_DIFF_COLORS,
  BUNDLED_SHIKI_THEME_FOREGROUNDS,
  BUNDLED_SHIKI_THEME_IDS,
  type BundledShikiThemeId,
} from "./themeData";

export const DEFAULT_THEME_ID: BundledShikiThemeId = "github-dark-default";
export const DEFAULT_LIGHT_THEME_ID: BundledShikiThemeId = "github-light-default";

/** The theme-selection value that follows the terminal's light/dark mode. */
export const AUTO_THEME_ID = "auto";

/** Config-defined targets for the auto selection (themeLight/themeDark). */
export interface AutoThemePair {
  light?: string;
  dark?: string;
}

/** Whether a string is a committable selection: "auto" or a bundled theme id.
 *  A typo'd id must NORMALIZE to its resolution before becoming the selection,
 *  or the settings modal's checkmark/cursor (which track the raw selection)
 *  point at nothing while the app silently paints the fallback. */
export function isThemeSelection(value: string): boolean {
  return value === AUTO_THEME_ID || BUNDLED_SHIKI_THEME_IDS.includes(value as BundledShikiThemeId);
}

const MIN_CHROME_CONTRAST = 4.5;
const MIN_SIGN_CONTRAST = 3;

const FALLBACK_DIFF_COLORS = {
  dark: { added: "#5ecc71", removed: "#ff6762", modified: "#69b1ff" },
  light: { added: "#0dbe4e", removed: "#ff2e3f", modified: "#009fff" },
} as const;

/** Everything stage's own chrome (panels, lists, footer, modals) needs from a theme. */
export interface StageTheme {
  id: BundledShikiThemeId;
  /** Which way this theme's surfaces run. Consumers that have to pick a
   *  treatment rather than a color need it — ModalFrame's backdrop scrim is
   *  half as strong on a light theme, where a heavy black veil reads as a
   *  crash rather than a dimmed background. */
  isLight: boolean;
  background: string;
  panel: string;
  /** Always-opaque MODAL body, one elevation step above panelAlt. Modals carry
   *  no border, so this step is the only thing separating an overlay from the
   *  panes behind it — it must never collapse back onto `panel`, and it stays
   *  painted even when transparentBackground clears `panel` itself. */
  surface: string;
  panelAlt: string;
  /** Selection highlight INSIDE a modal. panelAlt sits below `surface` now, so
   *  a modal row that reused it would read as a hole rather than a highlight. */
  surfaceAlt: string;
  border: string;
  accent: string;
  /** Foreground for text sitting ON `accent` — the window strip's active chip.
   *  A surface token cannot serve: `panel` is contrast-checked against nothing
   *  here, and `withTransparentSurfaces` blanks it to "transparent", which as a
   *  FOREGROUND paints alpha-zero glyphs and hides the very name it fills. */
  onAccent: string;
  text: string;
  muted: string;
  added: string;
  removed: string;
  modified: string;
  /** The GitHub-PR "merged" marker color (open/closed/draft reuse
   *  added/removed/muted). GitHub's own purple, kept readable on both panels. */
  prMerged: string;
  /** Row tints for stage's own patch editor (hunk derives these the same way). */
  addedBg: string;
  removedBg: string;
  /** Cursor / range-selection row tint in the patch editor. */
  cursorBg: string;
  /** The in-view search highlight pair: every match's occurrence bg (dim) and
   *  the current match's (strong). The two must differ visibly even on tinted
   *  diff rows (addedBg/removedBg compress the delta), hence the wide spread. */
  searchMatchBg: string;
  searchCurrentBg: string;
}

/** Return a high-contrast foreground layered over an arbitrary surface. */
function readableForeground(preferred: string | undefined, background: string) {
  if (preferred && contrastRatio(preferred, background) >= MIN_CHROME_CONTRAST) {
    return preferred;
  }
  return relativeLuminance(background) > 0.45 ? "#000000" : "#ffffff";
}

/** Return a readable dim foreground layered over an arbitrary surface. */
function readableDimForeground(preferred: string, background: string) {
  if (contrastRatio(preferred, background) >= MIN_CHROME_CONTRAST) {
    return preferred;
  }
  return relativeLuminance(background) > 0.45
    ? blendHex("#000000", background, 0.62)
    : blendHex("#ffffff", background, 0.62);
}

/** Return the strongest tinted background that keeps foreground text readable. */
function readableTintedBackground(
  tintColor: string,
  background: string,
  foreground: string,
  preferredAmount: number,
) {
  for (let amount = preferredAmount; amount >= 0.02; amount -= 0.02) {
    const candidate = blendHex(tintColor, background, amount);
    if (contrastRatio(foreground, candidate) >= MIN_CHROME_CONTRAST) {
      return candidate;
    }
  }
  return background;
}

/** Keep semantic status colors readable on every chrome surface they can land on. */
function readableChromeColor(preferred: string, surfaces: readonly string[]) {
  const readable = (color: string) =>
    surfaces.every((surface) => contrastRatio(color, surface) >= MIN_SIGN_CONTRAST);
  if (readable(preferred)) {
    return preferred;
  }

  // The LAST rung is the lightest one passed in, so it decides which direction
  // to push — anchoring on a mid rung can walk a color toward the very surface
  // it is least readable on.
  const lightPanel = relativeLuminance(surfaces.at(-1) ?? surfaces[0]!) > 0.45;
  const anchor = lightPanel ? "#000000" : "#ffffff";
  for (const amount of [0.35, 0.5, 0.65, 0.8, 1]) {
    const candidate = blendHex(anchor, preferred, amount);
    if (readable(candidate)) {
      return candidate;
    }
  }
  return anchor;
}

/** Derive one stage chrome theme from one bundled Shiki editor theme. */
function buildTheme(themeId: BundledShikiThemeId): StageTheme {
  // BACKGROUNDS is a complete Record (unlike the Partial FOREGROUNDS), and
  // resolveStageTheme validates the id first — no fallback can ever fire here.
  const background = BUNDLED_SHIKI_THEME_BACKGROUNDS[themeId];
  const editorForeground = BUNDLED_SHIKI_THEME_FOREGROUNDS[themeId];
  const diffColors = BUNDLED_SHIKI_THEME_DIFF_COLORS[themeId];
  const isLight = relativeLuminance(background) > 0.45;
  const fallback = FALLBACK_DIFF_COLORS[isLight ? "light" : "dark"];

  const codeForeground = readableForeground(editorForeground, background);
  // One ladder, four rungs: panes, pane selection, modal body, modal selection.
  // Each step must clear the one below it or the layer it defines disappears —
  // see `surface`/`surfaceAlt` on StageTheme for what each rung is load-bearing
  // for.
  const panel = blendHex(codeForeground, background, isLight ? 0.04 : 0.08);
  const panelAlt = blendHex(codeForeground, background, isLight ? 0.08 : 0.12);
  const surface = blendHex(codeForeground, background, isLight ? 0.1 : 0.16);
  const surfaceAlt = blendHex(codeForeground, background, isLight ? 0.16 : 0.24);
  const border = blendHex(codeForeground, background, isLight ? 0.15 : 0.18);
  const text = readableForeground(editorForeground ?? codeForeground, panelAlt);
  const muted = readableDimForeground(blendHex(text, background, 0.56), panelAlt);

  // Checked against the rungs these colors sit on AT REST — panes, pane
  // selection, and the modal body. NOT surfaceAlt: a modal's selected row is
  // the lightest rung, and demanding contrast against it dragged every status
  // color lighter for the sake of one row that already carries an accent
  // marker and a highlight band. It cost the diff its green (vitesse-dark's
  // #4d9375 clears panel at 4.36, panelAlt at 3.93 and surface at 3.52, and
  // fails surfaceAlt alone at 2.79) — the app's most-read surface paying for
  // its least.
  const surfaces = [panel, panelAlt, surface];
  const added = readableChromeColor(diffColors?.added ?? fallback.added, surfaces);
  const removed = readableChromeColor(diffColors?.removed ?? fallback.removed, surfaces);
  const modified = readableChromeColor(diffColors?.modified ?? fallback.modified, surfaces);
  // GitHub's merged-PR purple, contrast-adjusted for the panel like the rest.
  const prMerged = readableChromeColor(isLight ? "#8250df" : "#a371f7", surfaces);

  // Prefers the panel surface, so a knockout keeps looking like a hole punched
  // in the chrome — but only where that clears MIN_CHROME_CONTRAST against the
  // accent, which 13 of the bundled themes do not.
  //
  // NOT readableForeground: its fallback splits black from white at luminance
  // 0.45, while the contrast crossover between them is ~0.18 — so an accent
  // between the two gets the WORSE pole, and 7 bundled themes land there
  // (material-theme bottoms out at 2.46). Picking the better pole outright is
  // always >= 4.58, since that is where the two curves meet.
  const onAccent =
    contrastRatio(panel, modified) >= MIN_CHROME_CONTRAST
      ? panel
      : contrastRatio("#000000", modified) >= contrastRatio("#ffffff", modified)
        ? "#000000"
        : "#ffffff";

  const rowTint = isLight ? 0.12 : 0.2;
  const addedBg = readableTintedBackground(
    diffColors?.added ?? fallback.added,
    background,
    text,
    rowTint,
  );
  const removedBg = readableTintedBackground(
    diffColors?.removed ?? fallback.removed,
    background,
    text,
    rowTint,
  );
  const cursorBg = readableTintedBackground(
    diffColors?.modified ?? fallback.modified,
    background,
    text,
    isLight ? 0.18 : 0.28,
  );
  const searchMatchBg = readableTintedBackground(
    diffColors?.modified ?? fallback.modified,
    background,
    text,
    isLight ? 0.08 : 0.13,
  );
  const searchCurrentBg = readableTintedBackground(
    diffColors?.modified ?? fallback.modified,
    background,
    text,
    isLight ? 0.28 : 0.42,
  );

  return {
    id: themeId,
    isLight,
    background,
    panel,
    surface,
    panelAlt,
    surfaceAlt,
    border,
    accent: modified,
    onAccent,
    text,
    muted,
    added,
    removed,
    modified,
    prMerged,
    addedBg,
    removedBg,
    cursorBg,
    searchMatchBg,
    searchCurrentBg,
  };
}

const THEME_CACHE = new Map<BundledShikiThemeId, StageTheme>();

/** Resolve a theme id (from --theme or config), falling back to the default. */
export function resolveStageTheme(requested?: string): StageTheme {
  const themeId = BUNDLED_SHIKI_THEME_IDS.includes(requested as BundledShikiThemeId)
    ? (requested as BundledShikiThemeId)
    : DEFAULT_THEME_ID;

  let theme = THEME_CACHE.get(themeId);
  if (!theme) {
    theme = buildTheme(themeId);
    THEME_CACHE.set(themeId, theme);
  }
  return theme;
}

/**
 * Resolve a theme SELECTION — a concrete id or "auto" — to a theme. Auto
 * follows the terminal's background mode (OSC 11); an unanswered query
 * (mode null) quietly falls back to dark, and an invalid themeLight/themeDark
 * id falls back to the default for ITS mode (resolveStageTheme alone would
 * send a bad themeLight to the dark default).
 */
/**
 * The pair `auto` will ACTUALLY render, resolved with the same validation and
 * fallbacks as resolveThemeSelection below — so a caller can show the effective
 * targets rather than the configured ones. Unset is the common case (a user who
 * never pressed L/D still HAS a pair), and an invalid id silently becomes the
 * default for its mode, so "what is configured" and "what renders" differ often.
 */
export function effectiveAutoThemes(auto?: AutoThemePair): { light: string; dark: string } {
  const resolve = (preferred: string | undefined, fallback: BundledShikiThemeId) =>
    BUNDLED_SHIKI_THEME_IDS.includes(preferred as BundledShikiThemeId)
      ? (preferred as string)
      : fallback;
  return {
    light: resolve(auto?.light, DEFAULT_LIGHT_THEME_ID),
    dark: resolve(auto?.dark, DEFAULT_THEME_ID),
  };
}

export function resolveThemeSelection(
  selection: string | undefined,
  mode: ThemeMode | null,
  auto?: AutoThemePair,
): StageTheme {
  if (selection !== AUTO_THEME_ID) {
    return resolveStageTheme(selection);
  }
  const preferred = mode === "light" ? auto?.light : auto?.dark;
  const fallback = mode === "light" ? DEFAULT_LIGHT_THEME_ID : DEFAULT_THEME_ID;
  return resolveStageTheme(
    BUNDLED_SHIKI_THEME_IDS.includes(preferred as BundledShikiThemeId) ? preferred : fallback,
  );
}

/**
 * The hunk treatment for translucent terminals: neutral surfaces stop being
 * painted so the terminal background (and its opacity) shows through, while
 * everything SEMANTIC stays: diff row tints (addedBg/removedBg/cursorBg),
 * selection highlight (panelAlt), and the opaque modal surfaces
 * (surface/surfaceAlt). Foregrounds are untouched — the user picks a base
 * theme that suits their terminal.
 *
 * `background: "transparent"` is also the SIGNAL that transparency is on:
 * ModalFrame reads it to suppress its backdrop scrim, which would otherwise
 * fill the screen with opaque black behind every modal.
 */
export function withTransparentSurfaces(theme: StageTheme): StageTheme {
  return { ...theme, background: "transparent", panel: "transparent" };
}

/**
 * The theme object handed to the vendored diff renderer. Resolved from the
 * same id as the chrome theme so they can never disagree; `transparent`
 * applies hunk's own surface swap so the main-pane diffs match the chrome's
 * transparency.
 */
export function resolveDiffTheme(themeId: BundledShikiThemeId, transparent: boolean): AppTheme {
  const resolved = resolveHunkTheme(themeId, null);
  return transparent ? hunkTransparentSurfaces(resolved) : resolved;
}

export function availableThemeIds(): readonly string[] {
  return BUNDLED_SHIKI_THEME_IDS;
}

/**
 * Commit-graph lane color for one author, ported from lazygit's author styles
 * (pkg/gui/presentation/authors/authors.go @080da5c, MIT): md5(name) → HSL
 * with hue anywhere, saturation 0.6–1.0, lightness 0.4–0.6 → RGB. Deliberate
 * improvement over lazygit: the result runs through readableChromeColor, so a
 * mid-lightness hue can't vanish on a light theme (their colors assume dark
 * terminals). "" (the graph's seed pipe, lazygit's FgDefault) maps to muted.
 */
export function graphLaneColor(author: string, theme: StageTheme): string {
  if (author === "") {
    return theme.muted;
  }
  const cacheKey = `${theme.id}:${author}`;
  let color = LANE_COLOR_CACHE.get(cacheKey);
  if (!color) {
    // Pane surfaces only — the graph never renders inside a modal.
    color = readableChromeColor(authorHueHex(author), [theme.panel, theme.panelAlt]);
    LANE_COLOR_CACHE.set(cacheKey, color);
  }
  return color;
}

const LANE_COLOR_CACHE = new Map<string, string>();

function authorHueHex(author: string): string {
  const hash = new Bun.CryptoHasher("md5").update(author).digest();
  // lazygit's randFloat: sum a 4-byte slice mod 100, over 100.
  const randFloat = (offset: number) => {
    let sum = 0;
    for (let i = offset; i < offset + 4; i++) {
      sum = (sum + hash[i]!) % 100;
    }
    return sum / 100;
  };
  return hslToHex(randFloat(0) * 360, 0.6 + 0.4 * randFloat(4), 0.4 + randFloat(8) * 0.2);
}

/** HSL → hex matching go-colorful's Hsl() (the standard CSS conversion). */
function hslToHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) {
    [r, g, b] = [c, x, 0];
  } else if (hp < 2) {
    [r, g, b] = [x, c, 0];
  } else if (hp < 3) {
    [r, g, b] = [0, c, x];
  } else if (hp < 4) {
    [r, g, b] = [0, x, c];
  } else if (hp < 5) {
    [r, g, b] = [x, 0, c];
  } else {
    [r, g, b] = [c, 0, x];
  }
  const m = l - c / 2;
  const channel = (v: number) =>
    Math.floor((v + m) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}
