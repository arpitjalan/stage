/**
 * PaneErrorBoundary through the real opentui renderer: render AND effect
 * throws degrade to the inline fallback (proving the reconciler honors
 * boundaries in both phases), and a resetKey change retries the children.
 * Tested directly rather than through <App> — forcing a pane to crash in the
 * full app would need a test-only injection hook in app code, which this
 * project avoids; the full TUI suite covers the healthy pass-through path.
 */

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act, useEffect, useState } from "react";
import { PaneErrorBoundary } from "../src/ui/components/ErrorBoundary";
import { resolveChunkTheme } from "../src/ui/theme";

const theme = resolveChunkTheme("github-dark-default");

// React reports boundary-caught errors via console.error; that log is the
// expected outcome here, not a defect signal.
const originalConsoleError = console.error.bind(console);
beforeAll(() => {
  console.error = () => {};
});
afterAll(() => {
  console.error = originalConsoleError;
});

function Bomb(): never {
  throw new Error("boom: synthetic render failure\nsecond line never shown");
}

type Scenario = "throwing" | "healthy";
let setScenario: (next: Scenario) => void;

function Host({ initial }: { initial: Scenario }) {
  const [scenario, set] = useState<Scenario>(initial);
  setScenario = set;
  return (
    <PaneErrorBoundary label="Test pane" theme={theme} width={60} resetKey={scenario}>
      {scenario === "throwing" ? <Bomb /> : <text>recovered content</text>}
    </PaneErrorBoundary>
  );
}

let setup: Awaited<ReturnType<typeof testRender>> | null = null;

afterEach(() => {
  setup?.renderer.destroy();
  setup = null;
});

test("a healthy child renders through the boundary untouched", async () => {
  await act(async () => {
    setup = await testRender(<Host initial="healthy" />, { width: 60, height: 12 });
  });
  const frame = setup!.captureCharFrame();
  expect(frame).toContain("recovered content");
  expect(frame).not.toContain("crashed");
});

test("a throwing child becomes the inline fallback, not a process crash", async () => {
  await act(async () => {
    setup = await testRender(<Host initial="throwing" />, { width: 60, height: 12 });
  });
  const frame = setup!.captureCharFrame();
  expect(frame).toContain("Test pane crashed");
  expect(frame).toContain("boom: synthetic render failure"); // first line only
  expect(frame).not.toContain("second line");
  expect(frame).toContain("R retries"); // live global.refresh display
});

test("extraHint leads the fallback hints (a mode's chain makes R inert)", async () => {
  function Bomb(): never {
    throw new Error("boom");
  }
  await act(async () => {
    setup = await testRender(
      <PaneErrorBoundary
        label="Mode pane"
        theme={theme}
        width={60}
        resetKey="stable"
        extraHint={["esc", "closes the editor"]}
      >
        <Bomb />
      </PaneErrorBoundary>,
      { width: 60, height: 12 },
    );
  });
  const frame = setup!.captureCharFrame();
  expect(frame).toContain("esc closes the editor · R retries");
});

test("an EFFECT throw reaches the boundary too (commit-phase routing)", async () => {
  function EffectBomb() {
    useEffect(() => {
      throw new Error("effect boom");
    }, []);
    return <text>pre-effect content</text>;
  }
  await act(async () => {
    setup = await testRender(
      <PaneErrorBoundary label="Effect pane" theme={theme} width={60} resetKey="stable">
        <EffectBomb />
      </PaneErrorBoundary>,
      { width: 60, height: 12 },
    );
  });
  const frame = setup!.captureCharFrame();
  expect(frame).toContain("Effect pane crashed");
  expect(frame).toContain("effect boom");
});

test("a resetKey change retries the children and recovers", async () => {
  await act(async () => {
    setup = await testRender(<Host initial="throwing" />, { width: 60, height: 12 });
  });
  expect(setup!.captureCharFrame()).toContain("Test pane crashed");

  await act(async () => {
    setScenario("healthy");
  });
  // Settle like the app harness does after keypresses: the recovery commits
  // in the first act, and the renderer paints the re-created children on its
  // next frame tick — captureCharFrame before that reads the old cells.
  await act(async () => {
    await Bun.sleep(30);
  });
  const frame = setup!.captureCharFrame();
  expect(frame).toContain("recovered content");
  expect(frame).not.toContain("crashed");
});
