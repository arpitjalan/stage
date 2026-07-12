// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked CHUNK:.
import { BUNDLED_SHIKI_THEME_IDS } from "../ui/lib/shikiThemes";

export const HUNK_DIFF_THEME_NAMES = BUNDLED_SHIKI_THEME_IDS;

export type HunkDiffThemeName = (typeof HUNK_DIFF_THEME_NAMES)[number];
