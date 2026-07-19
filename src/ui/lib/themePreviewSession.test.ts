// The >2-distinct-themes reclaim trigger, tested through its seam. The shell
// (App.tsx) drives one of these per settings-modal session and reclaims
// highlighter memory on close iff shouldReclaim() is true — see the TUI test in
// test/settings.test.tsx for the end-to-end crawl.
import { describe, expect, test } from "bun:test";
import { createThemePreviewSession } from "./themePreviewSession";

describe("createThemePreviewSession", () => {
  test("previewing one theme (open → pick → close) does not reclaim", () => {
    const session = createThemePreviewSession();
    session.note("github-dark-default");
    expect(session.previewedCount()).toBe(1);
    expect(session.shouldReclaim()).toBe(false);
  });

  test("a light/dark toggle (2 distinct) still skips the reclaim", () => {
    const session = createThemePreviewSession();
    session.note("github-light-default");
    session.note("github-dark-default");
    expect(session.previewedCount()).toBe(2);
    expect(session.shouldReclaim()).toBe(false);
  });

  test("a crawl of 3+ distinct themes reclaims", () => {
    const session = createThemePreviewSession();
    session.note("a");
    session.note("b");
    session.note("c");
    expect(session.previewedCount()).toBe(3);
    expect(session.shouldReclaim()).toBe(true);
  });

  test("re-noting the same theme id is not double-counted", () => {
    const session = createThemePreviewSession();
    session.note("a");
    session.note("a");
    session.note("a");
    session.note("b");
    expect(session.previewedCount()).toBe(2);
    expect(session.shouldReclaim()).toBe(false);
  });
});
