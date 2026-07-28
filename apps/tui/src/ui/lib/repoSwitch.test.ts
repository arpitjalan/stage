/**
 * The shared re-root prelude, unit-tested. `makeRepoSwitch` is a plain function
 * (not a hook) precisely so the concurrency guard can be exercised HERE: the
 * TUI harness awaits settle on every press, so a second re-root that is truly
 * in flight cannot be simulated through keys.
 */

import { expect, test } from "bun:test";
import { makeRepoSwitch } from "./repoSwitch";

/** Let the prelude's drain + the run's awaits progress to completion. */
async function settle() {
  for (let turn = 0; turn < 20; turn += 1) {
    await Promise.resolve();
  }
  await Bun.sleep(1);
}

test("a second re-root while one is in flight never runs", async () => {
  const notices: string[] = [];
  let runs = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Two DIFFERENT switchers: the guard is module-scope because each caller
  // builds its own, and a submodule descent racing a <c-r> switch is the case
  // per-caller flags never covered.
  const first = makeRepoSwitch({ showNotice: (text) => notices.push(text) });
  const second = makeRepoSwitch({ showNotice: (text) => notices.push(text) });

  first(async () => {
    runs += 1;
    await held;
    return null;
  });
  second(async () => {
    runs += 1;
    return null;
  });
  await settle();

  // `switching` is module scope: a throw before release() parks `first` on
  // `held` forever and leaves the flag set for every later test in the shard.
  try {
    expect(runs).toBe(1);
  } finally {
    release();
  }
  await settle();
  expect(runs).toBe(1);
  expect(notices).toEqual([]);

  // The flag is released, so the session is switchable again.
  second(async () => {
    runs += 1;
    return null;
  });
  await settle();
  expect(runs).toBe(2);
});

test("a rejected run degrades to a notice and frees the guard", async () => {
  const notices: string[] = [];
  const begin = makeRepoSwitch({ showNotice: (text) => notices.push(text) });

  // Un-awaited by construction: without the catch this reaches main.tsx's
  // unhandledRejection handler, which exits the process.
  begin(async () => {
    throw new Error("worktree vanished mid-switch");
  });
  await settle();
  expect(notices).toEqual(["✗ worktree vanished mid-switch"]);

  let ran = false;
  begin(async () => {
    ran = true;
    return null;
  });
  await settle();
  expect(ran).toBe(true);
});

test("a live custom patch refuses before anything drains", async () => {
  const notices: string[] = [];
  let ran = false;
  const begin = makeRepoSwitch({
    showNotice: (text) => notices.push(text),
    patchActive: () => true,
  });

  begin(async () => {
    ran = true;
    return null;
  });
  await settle();
  expect(ran).toBe(false);
  expect(notices).toEqual(["custom patch active — apply or reset it first (ctrl+p)"]);

  // The refusal must return BEFORE the guard is taken: setting `switching`
  // first would wedge every later re-root in the process, silently.
  const after = makeRepoSwitch({ showNotice: (text) => notices.push(text) });
  let ranAfter = false;
  after(async () => {
    ranAfter = true;
    return null;
  });
  await settle();
  expect(ranAfter).toBe(true);
});
