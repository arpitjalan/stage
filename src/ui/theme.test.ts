import { describe, expect, test } from "bun:test";
import { resolveChunkTheme, withTransparentSurfaces } from "./theme";

describe("withTransparentSurfaces", () => {
  test("clears neutral surfaces, keeps everything semantic", () => {
    const base = resolveChunkTheme("github-dark-default");
    const transparent = withTransparentSurfaces(base);

    expect(transparent.background).toBe("transparent");
    expect(transparent.panel).toBe("transparent");
    // Semantic surfaces survive: diff tints, selection highlight, and the
    // modal surface (an overlay must never be see-through).
    expect(transparent.surface).toBe(base.surface);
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
    const base = resolveChunkTheme("github-dark-default");
    withTransparentSurfaces(base);
    expect(base.background).not.toBe("transparent");
    expect(base.panel).not.toBe("transparent");
    // surface mirrors the opaque panel at build time.
    expect(base.surface).toBe(base.panel);
  });
});
