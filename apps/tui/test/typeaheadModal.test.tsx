/**
 * TypeaheadModal through the real opentui renderer, rendered on its own rather
 * than through <App>. Two things live only here:
 *
 *  - the HIGHLIGHT. The full-app harness delivers an arrow's "\x1B[B" in a way
 *    a modal reads as a bare ESC (see the note in codeNav.test.tsx), so no flow
 *    test can move the selection off row 0 — and "ctrl+d forgets the
 *    highlighted row" / "↑↓ then enter takes it" are exactly the claims that
 *    need it. Kitty encoding (`kittyKeyboard`) makes the arrows unambiguous.
 *  - the whitespace policy of the OTHER callers: `preserveWhitespace` is opt-in,
 *    and the `:` prompt is the only shipped caller that sets it, so nothing
 *    else pins that a checkout prompt still submits trimmed text.
 */

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { TypeaheadModal } from "../src/ui/components/Modals";
import { resolveStageTheme } from "../src/ui/theme";

const theme = resolveStageTheme("github-dark-default");

// The input renderable legitimately updates state between act() windows (the
// same reason harness.tsx filters this): noise, not a defect signal.
const originalConsoleError = console.error.bind(console);
beforeAll(() => {
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("not wrapped in act")) {
      return;
    }
    originalConsoleError(...args);
  };
});
afterAll(() => {
  console.error = originalConsoleError;
});

let setup: Awaited<ReturnType<typeof testRender>> | null = null;

afterEach(() => {
  setup?.renderer.destroy();
  setup = null;
});

type Props = Partial<Parameters<typeof TypeaheadModal>[0]>;

async function render(props: Props) {
  const submitted: string[] = [];
  const deleted: string[] = [];
  await act(async () => {
    setup = await testRender(
      <TypeaheadModal
        title="Shell command"
        placeholder="command"
        suggestions={["one", "two", "three"]}
        terminalHeight={20}
        terminalWidth={80}
        theme={theme}
        onCancel={() => {}}
        onSubmit={(value) => submitted.push(value)}
        {...props}
      />,
      { width: 80, height: 20, kittyKeyboard: true },
    );
  });
  return { submitted, deleted };
}

/** One act + settle, matching the app harness's rhythm after a keypress. */
async function settle() {
  await act(async () => {
    await Bun.sleep(20);
  });
}

async function press(key: string, modifiers?: { ctrl?: boolean }) {
  await act(async () => {
    setup!.mockInput.pressKey(key, modifiers);
  });
  await settle();
}

test("↓ moves the highlight, and ctrl+d forgets the row it landed on", async () => {
  const deleted: string[] = [];
  await render({ onDelete: (value) => deleted.push(value) });
  await press("ARROW_DOWN");
  await press("d", { ctrl: true });

  expect(deleted).toEqual(["two"]); // NOT the top of the corpus
  const frame = setup!.captureCharFrame();
  expect(frame).toContain("one");
  expect(frame).toContain("three");
  expect(frame).not.toContain("two");
});

test("two ctrl+d in one input chunk forget two different rows", async () => {
  const deleted: string[] = [];
  await render({ onDelete: (value) => deleted.push(value) });
  // One chunk, no re-render between them: key repeat delivers exactly this.
  await act(async () => {
    setup!.mockInput.pressKey("d", { ctrl: true });
    setup!.mockInput.pressKey("d", { ctrl: true });
  });
  await settle();

  expect(deleted).toEqual(["one", "two"]);
  expect(setup!.captureCharFrame()).toContain("three");
});

test("under literalSubmit, enter runs the typed text — ↑↓ is what takes a row", async () => {
  const { submitted } = await render({
    literalSubmit: true,
    preserveWhitespace: true,
    suggestions: ["git push --force origin main", "git status --short"],
  });
  await act(async () => {
    await setup!.mockInput.typeText("git push");
  });
  await settle();
  await press("RETURN");
  expect(submitted).toEqual(["git push"]); // the stored --force entry did not run

  // The same query, once ↑↓ has explicitly picked the row.
  await press("ARROW_UP");
  await press("RETURN");
  expect(submitted).toEqual(["git push", "git push --force origin main"]);
});

test("without literalSubmit a matching row still wins (checkout-by-name's DWIM)", async () => {
  const { submitted } = await render({ suggestions: ["feature/login"] });
  await act(async () => {
    await setup!.mockInput.typeText("login");
  });
  await settle();
  await press("RETURN");
  expect(submitted).toEqual(["feature/login"]);
});

test("a literal submit trims unless preserveWhitespace is set", async () => {
  const trimming = await render({ suggestions: [] });
  await act(async () => {
    await setup!.mockInput.typeText(" abc123f ");
  });
  await settle();
  await press("RETURN");
  expect(trimming.submitted).toEqual(["abc123f"]);

  setup!.renderer.destroy();
  setup = null;

  const raw = await render({ suggestions: [], preserveWhitespace: true });
  await act(async () => {
    await setup!.mockInput.typeText(" abc123f ");
  });
  await settle();
  await press("RETURN");
  expect(raw.submitted).toEqual([" abc123f "]);
});
