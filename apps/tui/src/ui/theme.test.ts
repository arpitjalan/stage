import { describe, expect, test } from "bun:test";
import { contrastRatio } from "../lib/color";
import {
  DEFAULT_LIGHT_THEME_ID,
  DEFAULT_THEME_ID,
  resolveStageTheme,
  resolveThemeSelection,
  withTransparentSurfaces,
} from "./theme";
import { BUNDLED_SHIKI_THEME_IDS } from "./themeData";

describe("resolveThemeSelection", () => {
  test("a concrete id resolves as itself; auto follows the terminal mode", () => {
    expect(resolveThemeSelection("catppuccin-latte", "dark").id).toBe("catppuccin-latte");
    expect(resolveThemeSelection("auto", "light").id).toBe(DEFAULT_LIGHT_THEME_ID);
    expect(resolveThemeSelection("auto", "dark").id).toBe(DEFAULT_THEME_ID);
  });

  test("an unanswered OSC 11 query (mode null) quietly falls back to dark", () => {
    expect(resolveThemeSelection("auto", null).id).toBe(DEFAULT_THEME_ID);
  });

  test("themeLight/themeDark redirect auto; invalid ids fall back per MODE", () => {
    const auto = { light: "catppuccin-latte", dark: "catppuccin-mocha" };
    expect(resolveThemeSelection("auto", "light", auto).id).toBe("catppuccin-latte");
    expect(resolveThemeSelection("auto", "dark", auto).id).toBe("catppuccin-mocha");
    // A typo'd themeLight must land on the LIGHT default — resolveStageTheme
    // alone would send it to the dark one.
    expect(resolveThemeSelection("auto", "light", { light: "no-such-theme" }).id).toBe(
      DEFAULT_LIGHT_THEME_ID,
    );
    expect(resolveThemeSelection("auto", "dark", { dark: "no-such-theme" }).id).toBe(
      DEFAULT_THEME_ID,
    );
  });
});

describe("onAccent", () => {
  test("clears the chrome contrast floor on EVERY bundled theme", () => {
    // The window strip's active chip is the only text stage paints on the
    // accent, and nothing else in the palette would catch a theme where that
    // pairing goes muddy. Reaching for `panel` alone put 13 of these below the
    // floor; the naive black/white fallback still left 7 (material-theme at
    // 2.46), because it splits the two poles at luminance .45 while their
    // contrast curves cross at ~.18.
    const failures = BUNDLED_SHIKI_THEME_IDS.filter((id) => {
      const theme = resolveStageTheme(id);
      return contrastRatio(theme.onAccent, theme.accent) < 4.5;
    });
    expect(failures).toEqual([]);
  });

  test("survives transparency — a blanked surface must never become a foreground", () => {
    // `panel` is what a knockout WANTS to look like, but transparentBackground
    // blanks it, and "transparent" as a FOREGROUND paints alpha-zero glyphs:
    // a filled chip with its name invisible, on the window you are in.
    const transparent = withTransparentSurfaces(resolveStageTheme("github-dark-default"));
    expect(transparent.onAccent).not.toBe("transparent");
    expect(contrastRatio(transparent.onAccent, transparent.accent)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("withTransparentSurfaces", () => {
  test("clears neutral surfaces, keeps everything semantic", () => {
    const base = resolveStageTheme("github-dark-default");
    const transparent = withTransparentSurfaces(base);

    expect(transparent.background).toBe("transparent");
    expect(transparent.panel).toBe("transparent");
    // Semantic surfaces survive: diff tints, selection highlight, and the
    // modal surface (an overlay must never be see-through).
    expect(transparent.surface).toBe(base.surface);
    expect(transparent.surfaceAlt).toBe(base.surfaceAlt);
    expect(transparent.panelAlt).toBe(base.panelAlt);
    expect(transparent.addedBg).toBe(base.addedBg);
    expect(transparent.removedBg).toBe(base.removedBg);
    expect(transparent.cursorBg).toBe(base.cursorBg);
    // Foregrounds untouched — the user picks a base theme for their terminal.
    expect(transparent.text).toBe(base.text);
    expect(transparent.muted).toBe(base.muted);
    expect(transparent.accent).toBe(base.accent);
  });

  test("the base theme stays pristine (cached objects are shared)", () => {
    const base = resolveStageTheme("github-dark-default");
    withTransparentSurfaces(base);
    expect(base.background).not.toBe("transparent");
    expect(base.panel).not.toBe("transparent");
    // Modals carry no border, so `surface` is the only thing separating an
    // overlay from the panes behind it — it must never collapse onto `panel`,
    // and `surfaceAlt` must clear `surface` or a selected modal row reads as a
    // hole rather than a highlight.
    expect(base.surface).not.toBe(base.panel);
    expect(base.surfaceAlt).not.toBe(base.surface);
  });
});
