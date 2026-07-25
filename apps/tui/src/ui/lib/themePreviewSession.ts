// Tracks how many DISTINCT themes were previewed during one settings
// theme-picker session, so the shell can decide whether a crawl was large
// enough to warrant reclaiming @pierre's shared-highlighter memory on close.
//
// A plain open→pick→close previews one theme; a light/dark toggle previews two
// — both leave only hot, cheap grammars/themes resident, so the reclaim (a
// dispose + re-highlight round trip) is not worth it. A real crawl (3+ distinct
// themes) leaves dozens resident and IS worth disposing. The threshold lives
// here as the single source of truth for that decision.

const RECLAIM_DISTINCT_THEME_THRESHOLD = 2;

export function createThemePreviewSession() {
  const previewed = new Set<string>();
  return {
    /** Record the theme id currently shown by the picker cursor. Distinct ids
     *  accumulate; re-noting an already-seen id is a no-op. */
    note(themeId: string) {
      previewed.add(themeId);
    },
    previewedCount() {
      return previewed.size;
    },
    /** True once MORE THAN two distinct themes have been previewed. */
    shouldReclaim() {
      return previewed.size > RECLAIM_DISTINCT_THEME_THRESHOLD;
    },
  };
}

export type ThemePreviewSession = ReturnType<typeof createThemePreviewSession>;
