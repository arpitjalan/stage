/**
 * End-to-end code navigation (LSP go-to-definition) through the real <App> and
 * a real fake server (test/lspTestServer.ts) wired via the `lsp` config
 * section. The identifier cursor is verified by its painted background
 * (captureSpans — a char frame can't see color), movement hops tokens, g jumps
 * to the target file, ctrl+o walks back, esc dismisses, and a missing binary
 * degrades to a notice.
 */
import { TextAttributes } from "@opentui/core";
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { configPath, flushConfigWrites } from "../src/core/config";
import { fileContentToDiffFiles, newDiffViewBudget, patchToDiffFiles } from "../src/core/diffs";
import { renderCodeOnlyPlannedRowText, resolveTheme } from "../src/hunkdiff/opentui";
import {
  resolveSplitCellGeometry,
  resolveSplitPaneWidths,
  resolveStackCellGeometry,
} from "../src/hunkdiff/ui/diff/codeColumns";
import { destroyLspClients } from "../src/lsp/lspClient";
import { codeNavClickTarget, topVisibleNewLine } from "../src/ui/lib/codeNavView";
import { navTargetOf, selectGeometry, sideCell } from "../src/ui/lib/mainSelectView";
import { resolveStageTheme } from "../src/ui/theme";
import {
  claimTempCacheHome,
  claimTempConfigHome,
  createFixtureRepo,
  launchApp,
  type AppHarness,
} from "./harness";

const SERVER = path.join(import.meta.dir, "lspTestServer.ts");
const THEME = resolveStageTheme("github-dark-default");
const CURSOR_BG = THEME.cursorBg;

let harness: AppHarness | null = null;
let restoreConfigHome: () => void;
let restoreCacheHome: () => void;

beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-codenav-");
  // The trust-confirm flow now persists a grant via grantTrust — sandbox the
  // cache home so it never writes the real ~/.cache (A12).
  restoreCacheHome = claimTempCacheHome("stage-codenav-cache-");
});

afterEach(async () => {
  await flushConfigWrites();
  await harness?.dispose();
  harness = null;
  await destroyLspClients();
  restoreCacheHome();
  restoreConfigHome();
  // The fake server reads its canned target + modes from the (inherited) env —
  // clear them so one test's override can't leak into the next.
  delete process.env["STAGE_TEST_DEF_FILE"];
  delete process.env["STAGE_TEST_DEF_LINE"];
  delete process.env["STAGE_TEST_DEF_CHAR"];
  delete process.env["STAGE_TEST_DEF_MODE"];
  delete process.env["STAGE_TEST_SYMBOLS_MODE"];
  delete process.env["STAGE_TEST_HOVER_MODE"];
  delete process.env["STAGE_TEST_DIAGNOSTICS"];
  delete process.env["STAGE_TEST_REFS"];
});

/** Write the lsp config section pointing `typescript` at a chosen command. */
/**
 * Point the `typescript` server at a command, and turn tsgo OFF by default.
 * tsgo outranks typescript, so on a machine that has the real binary these
 * cases would silently drive tsgo instead of the fake server and assert against
 * whatever it happens to answer. `extra` merges into the same lsp map and can
 * put tsgo back for the cases that are about the handoff itself.
 */
function writeLspConfig(command: string[], extra: Record<string, unknown> = {}) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ lsp: { tsgo: false, typescript: { command }, ...extra } }, null, 2),
  );
}

/** Point the fake server's canned definition at a file + 0-based position (the
 *  server inherits this env). Cleared in afterEach. */
function setDefTarget(file: string, line: number, char: number) {
  process.env["STAGE_TEST_DEF_FILE"] = file;
  process.env["STAGE_TEST_DEF_LINE"] = String(line);
  process.env["STAGE_TEST_DEF_CHAR"] = String(char);
}

/** A repo with main.ts + util.ts committed, main.ts then modified so it shows
 *  in the files panel. tsconfig.json is the workspace root marker. */
function seedCodeRepo() {
  const repo = createFixtureRepo();
  repo.write("tsconfig.json", "{}\n");
  repo.write(
    "main.ts",
    'import { greet } from "./util";\nconst name = "stage";\nconsole.log(greet(name));\n',
  );
  repo.write(
    "util.ts",
    'export function greet(who) {\n  const prefix = "hi ";\n  return prefix + who;\n}\n',
  );
  repo.git("add -A");
  repo.git('commit -qm "seed"');
  // Modify main.ts so it lands in the files panel (a clean file wouldn't).
  repo.write(
    "main.ts",
    'import { greet } from "./util";\nconst name = "stage";\nconsole.log(greet(name));\nconst extra = 1;\n',
  );
  return repo;
}

function sameColor(bg: { toInts(): number[] }, hex: string): boolean {
  const [r = 0, g = 0, b = 0] = bg.toInts();
  const parsed = hex.replace("#", "");
  const er = parseInt(parsed.slice(0, 2), 16);
  const eg = parseInt(parsed.slice(2, 4), 16);
  const eb = parseInt(parsed.slice(4, 6), 16);
  return Math.abs(r - er) <= 2 && Math.abs(g - eg) <= 2 && Math.abs(b - eb) <= 2;
}

/** The identifier the code-nav cursor is painting (its cursorBg run), or "". */
function cursorToken(app: AppHarness): string {
  const frame = app.setup.captureSpans();
  for (const line of frame.lines) {
    const parts = line.spans
      .filter((span) => sameColor(span.bg, CURSOR_BG))
      .map((span) => span.text);
    const joined = parts.join("").trim();
    if (joined !== "") {
      return joined;
    }
  }
  return "";
}

/** Every span the frame paints with a real UNDERLINE attribute — what an LSP
 *  diagnostic squiggle is (CapturedSpan exposes `attributes`, so this is the
 *  actual painted bit, not a proxy for it). */
function underlinedSpans(app: AppHarness) {
  const frame = app.setup.captureSpans();
  const marks: Array<{ text: string; fg: { toInts(): number[] } }> = [];
  for (const line of frame.lines) {
    for (const span of line.spans) {
      if ((span.attributes & TextAttributes.UNDERLINE) !== 0 && span.text.trim() !== "") {
        marks.push({ text: span.text, fg: span.fg });
      }
    }
  }
  return marks;
}

/** Open main.ts as a focused file view via the explorer (RETURN focuses the
 *  main pane — the `main` context is where the code-nav keys live; from the
 *  files panel `w` would hit files.commitNoHooks instead). main.ts sorts first
 *  among the root files, so it is the explorer's default selection. */
async function openMainFileView(app: AppHarness) {
  await app.waitForText("[2] Files");
  await app.press("E"); // explorer
  await app.waitForText("main.ts (file)"); // preview of the selected file
  await app.waitForText("const extra = 1;");
  await app.press("RETURN"); // focus the main pane
}

test("clicking an identifier places the cursor on it", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  expect(cursorToken(harness)).toBe(""); // no cursor yet

  // Click `extra` (unique, on the added last line) — the cursor lands on it
  // with no w-hopping. Exercises the full click → (line, rendered column) →
  // raw-identifier resolution + the drag guard (a mock click is zero-width).
  await harness.clickText("extra");
  expect(cursorToken(harness)).toBe("extra");

  // Clicking a different identifier moves the cursor there.
  await harness.clickText("name");
  expect(cursorToken(harness)).toBe("name");
});

test("clicking an identifier lands on it with the sidebar on the RIGHT", async () => {
  writeLspConfig(["bun", SERVER]);
  // gui.sidebarSide moves the main pane's origin from column 52 to column 0.
  // Click-to-place resolves the rendered COLUMN off the laid-out box, so a
  // later origin derived from the sidebar width instead would paint the cursor
  // ~51 cells away from the identifier the reader clicked — in this mode only.
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170, sidebarSide: "right" });
  await openMainFileView(harness);

  // Both clicks land on the SAME line, so only the column tells them apart —
  // a shifted origin resolves the wrong token (or none) instead.
  await harness.clickText("greet(name)");
  expect(cursorToken(harness)).toBe("greet");
  await harness.clickText("greet(name)", { dx: 6 });
  expect(cursorToken(harness)).toBe("name");
});

test("clicking an identifier BELOW an inline review card lands on it", async () => {
  writeLspConfig(["bun", SERVER]);
  // Click-to-place resolves screen y → body row → line through MainPane's own
  // measured geometry. A review card is a ROW: measure without it and every
  // click below one resolves a card-height too high — the reader clicks tok9
  // and the cursor appears on tok6. The card is deliberately TALL (a wrapping
  // body) so an off-by-the-card-height cannot land on the intended token by
  // accident.
  const repo = createFixtureRepo();
  repo.write("tsconfig.json", "{}\n");
  // Tall enough to scroll: the w re-anchor below reads the TOP VISIBLE line,
  // which is a second, independent consumer of the same carded geometry.
  const body = Array.from({ length: 60 }, (_, i) => `const tok${i} = ${i};`).join("\n") + "\n";
  repo.write("main.ts", body);
  repo.git("add -A");
  repo.git('commit -qm "seed"');
  repo.write("main.ts", body + "const extra = 1;\n");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("E");
  await harness.waitForText("main.ts (file)");
  await harness.waitForText("const tok0 = 0;");
  await harness.press("RETURN");

  // A card under line 1, several rows tall.
  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("c");
  await harness.waitForText("ctrl+s save comment");
  await harness.type(
    "this body is long enough that it wraps onto several rendered rows, which is the point: " +
      "a click below a card that was measured away misses by the card's whole height, not by one row",
  );
  await harness.press("s", { ctrl: true });
  await harness.waitForText("commented main.ts:1 (1 total)");
  await harness.press("h"); // leave select mode (it isolates the key chain)
  await harness.waitForGone("v anchor");

  // waitUntil, not a bare read: the cursor is painted through an effect, so it
  // is not on the frame the click resolves on. These were the flakiest
  // assertions in the suite.
  const card = harness;
  await card.clickText("tok9");
  await card.waitUntil(() => cursorToken(card) === "tok9", "cursor on tok9");
  // The SECOND click takes the other geometry path: with a cursor live,
  // handleCodeClick reuses the render geometry (navGeo) instead of measuring
  // on demand. Both must count the card.
  await card.clickText("tok3");
  await card.waitUntil(() => cursorToken(card) === "tok3", "cursor on tok3");

  // Re-anchor: > scrolls the cursor off, w activates on the first identifier
  // of the new TOP VISIBLE line — a scrollTop → row → line resolution the
  // controller does against ITS geometry. Off by the card's height there and
  // w lands on a token that is not the one at the top of the screen.
  await card.pressUntil(">", () => cursorToken(card) === "", "cursor scrolled off");
  await card.press("w");
  await card.waitUntil(() => cursorToken(card) !== "", "cursor re-anchored");
  const topVisible = harness.screen().match(/tok\d+/)?.[0] ?? "";
  expect(topVisible).not.toBe("tok0"); // really scrolled
  expect(cursorToken(harness)).toBe(topVisible);
});

test("clicking a tab-indented identifier maps the rendered column back through tab expansion", async () => {
  writeLspConfig(["bun", SERVER]);
  // A tab-indented line is the whole point: the click lands at a RENDERED column
  // (each tab expanded to two spaces) that placeCursorAtRendered must map BACK
  // through the SAME expansion (rawOffsetToRendered) to reach the raw
  // identifier. `qq` is two chars behind two tabs, so its rendered start (col 4)
  // sits PAST its raw span [2,4): with the mapping reduced to identity the click
  // resolves off `qq` entirely (no containing token, no later token) and the
  // cursor never activates. Tab-free fixtures can't see this — raw == rendered.
  const repo = createFixtureRepo();
  repo.write("tsconfig.json", "{}\n");
  repo.write("indent.ts", "const top = 1;\n\t\tqq = 2;\n");
  repo.git("add -A");
  repo.git('commit -qm "seed"');
  // Modify so it lands in the files panel; the tab line stays as context.
  repo.write("indent.ts", "const top = 1;\n\t\tqq = 2;\nconst tail = 3;\n");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("E"); // explorer
  await harness.waitForText("indent.ts (file)");
  await harness.press("RETURN"); // focus the main pane on the file view

  await harness.clickText("qq");
  expect(cursorToken(harness)).toBe("qq");
});

test("clicking a non-identifier target (hunk header, off-token column) is a silent no-op", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  // A narrow terminal renders the COMPACT diff, which — unlike a file view —
  // shows the `@@ …` hunk-header rows the no-op guard protects.
  harness = await launchApp(repo, { width: 120 });
  await harness.waitForText("[2] Files");
  await harness.press("2"); // files panel
  await harness.waitForText("main.ts");
  await harness.press("0"); // list.open → focus the main pane on the compact diff
  await harness.waitForText("UNSTAGED CHANGES");

  await harness.press("w");
  const anchored = cursorToken(harness);
  expect(anchored).toBe("greet"); // a cursor is established on the first token

  // A click on the hunk-header row is not a click on code: the row type is
  // "hunk-header", not "stack-line", so handleCodeClick returns WITHOUT resolving
  // a new-side line and the cursor stays put. (Dropping that guard reads
  // `.cell.newLineNumber` off a header row that has no cell.)
  await harness.clickText("@@");
  expect(cursorToken(harness)).toBe(anchored);

  // A click that DOES land on a code row but OFF every identifier — the trailing
  // `= 1;` region of the added line, well right of `extra` — must also leave the
  // cursor untouched: placeCursorAtRendered finds no containing token and no
  // token starting at/after the click column, so it returns rather than snapping
  // the cursor onto that line's first identifier. (A fallback that snapped to
  // idents[0] would move the cursor to `extra` here.)
  await harness.clickText("extra", { dx: 8 });
  expect(cursorToken(harness)).toBe(anchored);
});

test("a SPLIT-rendered compact diff navigates: w places, a left-pane click does not", async () => {
  writeLspConfig(["bun", SERVER]);
  setDefTarget("util.ts", 0, 16); // `greet` in util.ts
  const repo = seedCodeRepo();
  // Width 170 → the compact diff renders SPLIT, which used to refuse w/g
  // outright ("code navigation needs a worktree file view").
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("2"); // files panel
  await harness.waitForText("main.ts");
  await harness.press("0"); // focus the main pane on the compact diff
  await harness.waitForText("UNSTAGED CHANGES");

  await harness.press("w");
  expect(harness.screen()).not.toContain("code navigation needs");
  expect(cursorToken(harness)).toBe("greet");

  // The identifier cursor lives on the NEW side — the right pane. A context
  // line renders in BOTH panes, so `name` appears twice on one row: the left
  // copy is the old side and must place NOTHING (a silent column jump would
  // move the cursor to a token the reader did not click), the right copy
  // places normally. One row, two clicks — the pane is the only difference.
  const left = harness.locateText("name");
  const rightX = harness
    .screen()
    .split("\n")
    [left.y]!.indexOf("name", left.x + 4);
  expect(rightX).toBeGreaterThan(left.x); // the row really does have both copies
  await harness.click(left.x, left.y);
  expect(cursorToken(harness)).toBe("greet");
  await harness.click(rightX, left.y);
  expect(cursorToken(harness)).toBe("name");

  // g resolves through the real server: an ordinary jump, not a layout refusal.
  await harness.clickText("greet");
  await harness.press("g");
  await harness.waitForText("util.ts (file)");
  expect(harness.screen()).not.toContain("code navigation needs");
});

test("w re-anchors to the viewport when the cursor scrolled off-screen", async () => {
  writeLspConfig(["bun", SERVER]);
  // A tall file so it scrolls: `alpha` on line 1, ~40 filler lines, `omega`
  // last. tsconfig makes it a workspace; commit clean, then modify so it lands
  // in the explorer as a file view.
  const repo = createFixtureRepo();
  repo.write("tsconfig.json", "{}\n");
  const body =
    "const alpha = 1;\n" +
    Array.from({ length: 40 }, (_, i) => `const filler${i} = ${i};`).join("\n") +
    "\nconst omega = 99;\n";
  repo.write("tall.ts", body);
  repo.git("add -A");
  repo.git('commit -qm "seed"');
  repo.write("tall.ts", body + "const extra = 1;\n");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("E"); // explorer
  await harness.waitForText("tall.ts (file)");
  await harness.press("RETURN"); // focus main

  const app = harness;
  await app.press("w"); // cursor on `alpha`, line 1, visible
  await app.waitUntil(() => cursorToken(app) === "alpha", "cursor on alpha");

  // pressUntil, not press: `>` issued while the body is still laying out
  // resolves against a non-final height and moves NOWHERE — the key is
  // swallowed, so waiting cannot recover it. The jump is absolute, so
  // re-pressing is safe. This was the suite's flakiest step (~half of runs).
  await app.pressUntil(">", () => cursorToken(app) === "", "cursor scrolled off");

  // Pressing w now RE-ANCHORS to the first identifier of the NEW top visible
  // line rather than hopping the off-screen line-1 cursor. The proof of a real
  // re-anchor (not a plain step) is WHERE it lands: on the topmost filler now on
  // screen — a high-numbered one deep in the file — NOT filler0, which is where
  // a reverted re-anchor would land (single-stepping alpha→filler0 and then
  // scrolling that into view). Reading the first filler off the frame keeps the
  // assertion robust to the exact viewport height while still pinning "near the
  // new top, not still hopping from line 1".
  await harness.press("w");
  await app.waitUntil(() => cursorToken(app) !== "", "cursor re-anchored");
  const token = cursorToken(app);
  const topVisibleFiller = harness.screen().match(/filler\d+/)?.[0] ?? "";
  expect(topVisibleFiller).not.toBe("filler0"); // scrolled deep, not at the top
  expect(token).toBe(topVisibleFiller); // landed on the top visible line's token
  expect(token).not.toBe("alpha");
});

test("w activates the cursor; w/W hop tokens; esc dismisses", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  // No cursor yet.
  expect(cursorToken(harness)).toBe("");

  // w activates on the first identifier of the top line (greet; import/from
  // are keywords).
  await harness.press("w");
  await harness.waitForText("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");

  // w hops forward (the next identifier — "util" inside the import string).
  await harness.press("w");
  expect(cursorToken(harness)).toBe("util");

  // W hops back to greet.
  await harness.press("W", { shift: true });
  expect(cursorToken(harness)).toBe("greet");

  // The BACK key peels the cursor (main.back → codeNav.peel) without leaving
  // the view. `h` is a BACK key alongside esc (keys.ts BACK, one binding row)
  // and delivers a plain byte; esc's lone \x1B is buffered by the test parser
  // until a settle flush, so `h` exercises the identical peel path reliably.
  await harness.press("h");
  expect(cursorToken(harness)).toBe("");
  expect(harness.screen()).toContain("main.ts (file)");
});

test("g jumps to the definition file; ctrl+o walks back", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");

  // g resolves the definition via the fake server (canned util.ts location).
  await harness.press("g");
  await harness.waitForText("util.ts (file)");
  expect(harness.screen()).toContain("const prefix");
  // The cursor LANDS on the target: canned (line 2, char 4) 0-based → line 3,
  // whose first identifier at/after char 4 is `prefix` (`return` is a
  // keyword). Guards the cross-file landing consuming against the ORIGIN
  // file's content (the pending placement is path-gated) — caught live.
  expect(cursorToken(harness)).toBe("prefix");

  // ctrl+o pops back to the origin file view, cursor restored on the FROM
  // identifier.
  await harness.press("TAB", { shift: true });
  await harness.waitForText("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");

  // ctrl+o with an empty stack notices.
  await harness.press("TAB", { shift: true });
  await harness.waitForText("no jump to go back to");
});

test("g on a same-file definition moves the cursor without masking the view", async () => {
  writeLspConfig(["bun", SERVER]);
  // Canned target is the ORIGIN file (main.ts) itself: 0-based line 1 / char 6
  // → file line 2 "const name", whose identifier at char 6 is `name`.
  setDefTarget("main.ts", 1, 6);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");

  await harness.press("g");
  // Same-file branch: notice names a LINE (not path:line), the view stays
  // main.ts (no jump mask), and the cursor LANDS on the target token.
  await harness.waitForText("jumped to line 2");
  expect(harness.screen()).toContain("main.ts (file)");
  expect(cursorToken(harness)).toBe("name");

  // The FROM was still pushed onto the stack: ctrl+o restores greet in place.
  await harness.press("TAB", { shift: true });
  await harness.waitForText("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");
});

test("a definition landing on a token-less line clears the cursor, no resurrection", async () => {
  writeLspConfig(["bun", SERVER]);
  // util.ts line 4 (0-based 3) is a bare `}` — no identifier. The jump lands
  // there, consumePending finds no token, and must clear the pending + dismiss
  // silently (A6b): a pending that outlived its landing would resurrect a
  // cursor on a later remount of the same file.
  setDefTarget("util.ts", 3, 0);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");
  await harness.press("g");
  await harness.waitForText("util.ts (file)"); // the jump landed
  // consumePending ran on the `}` line, found no token, and applied null — no
  // cursor painted, and the pending was cleared (never left to resurrect).
  expect(cursorToken(harness)).toBe("");
  // The view is intact and interactive: w re-activates fresh from the top,
  // proving the null landing left clean state, not a wedged pending.
  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet"); // util.ts's first identifier
});

test("g on a definition outside the repository notices instead of navigating", async () => {
  writeLspConfig(["bun", SERVER]);
  // A sibling checkout / global typings target: the server resolves it as a
  // path ABOVE the repo root, which the boundary guard must refuse.
  setDefTarget("../outside.ts", 0, 0);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");
  await harness.press("g");
  await harness.waitForText("definition outside repository");
  // The view didn't change and the cursor stayed on the origin token.
  expect(harness.screen()).toContain("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");
});

test("ineligible view (rev lens) notices instead of navigating", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press("4"); // commits panel
  await harness.waitForText("seed");
  await harness.press("u", { shift: true }); // browse the tree at the seed commit → explorer @ rev
  await harness.waitForText("Explorer @");
  await harness.waitForText("util.ts"); // the pinned tree listed its files
  await harness.press("RETURN"); // focus the main pane on the rev-pinned file view

  // The server reads DISK, not the pinned rev — the nav surface is off under a
  // lens, so w must notice rather than tokenize against divergent content.
  await harness.press("w");
  await harness.waitForText("code navigation needs a worktree file view");
});

test("ineligible view (commit) notices instead of navigating", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press("4"); // commits panel
  await harness.waitForText("seed");
  await harness.press("0"); // focus the commit view (not a file view)
  await harness.waitForText("Author:");
  await harness.press("w");
  await harness.waitForText("code navigation needs a worktree file view");
});

test("missing server binary degrades to a notice", async () => {
  // The not-found path exists only when NO candidate can run: tsgo is off (the
  // helper's default) and typescript points at nothing.
  writeLspConfig(["stage-nonexistent-lsp-binary-xyz"]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");
  await harness.press("g");
  await harness.waitForText("not found");
});

test("an unusable preferred server hands off to the next candidate", async () => {
  // The regression this whole change exists to prevent: tsgo is PREFERRED but
  // its binary does not exist, so typescript must answer instead of navigation
  // going dark. Both commands are pinned, so the case does not depend on what
  // the developer happens to have installed.
  writeLspConfig(["bun", SERVER], { tsgo: { command: ["stage-nonexistent-lsp-binary-xyz"] } });
  const repo = seedCodeRepo();
  setDefTarget("util.ts", 0, 16);
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");
  await harness.press("g");
  await harness.waitForText("jumped to util.ts:1");
});

test("g on a null-definition result notices, leaving the view and cursor intact", async () => {
  writeLspConfig(["bun", SERVER]);
  process.env["STAGE_TEST_DEF_MODE"] = "null"; // the server answers definition null
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");
  await harness.press("g");
  await harness.waitForText("no definition found");
  // Nothing navigated and the origin cursor is still painted.
  expect(harness.screen()).toContain("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");
});

test("w on a view with no identifiers notices and paints no cursor", async () => {
  writeLspConfig(["bun", SERVER]);
  // Its OWN fixture (not seedCodeRepo): the shared seed's explorer sort would
  // shift the default selection. A single file whose every word is a keyword or
  // a number — no tokenizable identifier anywhere.
  const repo = createFixtureRepo();
  repo.write("tsconfig.json", "{}\n");
  repo.write("punct.ts", "if (1) { return; }\n");
  repo.git("add -A");
  repo.git('commit -qm "seed"');
  repo.write("punct.ts", "if (1) { return; }\nwhile (0) { break; }\n");
  harness = await launchApp(repo, { width: 170 });

  await harness.waitForText("[2] Files");
  await harness.press("E"); // explorer
  await harness.waitForText("punct.ts (file)");
  await harness.press("RETURN"); // focus the main pane

  await harness.press("w");
  await harness.waitForText("no identifiers in view");
  expect(cursorToken(harness)).toBe("");
});

test("g on an executesCode server confirms once, then trusts the session", async () => {
  // Its OWN fixture (A3): adding lib.rs to the shared seed would displace
  // main.ts as the explorer's default selection and hang the ts tests. The rust
  // server carries executesCode:true; a command override keeps that flag, so
  // the confirm names the effective argv0 ("bun").
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ lsp: { rust: { command: ["bun", SERVER] } } }, null, 2));
  setDefTarget("lib.rs", 0, 0); // canned target: lib.rs line 1 (same-file jump)

  const repo = createFixtureRepo();
  repo.write("Cargo.toml", '[package]\nname = "x"\n');
  repo.write("lib.rs", "pub fn greet(name: &str) -> String {\n    name.to_string()\n}\n");
  repo.git("add -A");
  repo.git('commit -qm "seed"');
  repo.write("lib.rs", "pub fn greet(name: &str) -> String {\n    name.to_string()\n}\n// edit\n");
  harness = await launchApp(repo, { width: 170 });

  await harness.waitForText("[2] Files");
  await harness.press("E"); // explorer
  // Cargo.toml sorts before lib.rs, so step down to lib.rs before focusing.
  await harness.waitForText("Cargo.toml (file)");
  await harness.press("j");
  await harness.waitForText("lib.rs (file)");
  await harness.press("RETURN"); // focus the main pane

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");
  await harness.press("g");
  // The trust confirm gates the first spawn of an executesCode server.
  await harness.waitForText("executes repository code");
  await harness.press("y"); // accept → the jump proceeds
  await harness.waitForText("jumped to line 1");

  // Trust is session-scoped: a second g must NOT re-confirm. But the notice
  // still reads "jumped to line 1" from the first jump, and the harness's
  // waitPredicate checks the CURRENT frame before it ever polls — a bare
  // waitForText("jumped to line 1") would pass INSTANTLY off that stale notice,
  // and the not.toContain below would then run before withServer's async chain
  // (loadConfig → ctx.confirm) could re-open a modal, so a regressed trust guard
  // would ship green. Walk the jump stack empty first: that resets the notice to
  // a DISTINCT string (and restores the greet cursor the second g needs), so the
  // second g's waitForText has to genuinely POLL for a fresh jump — if trust
  // regressed and the confirm modal reopened, "jumped to line 1" never returns
  // and this times out instead of passing.
  await harness.press("TAB", { shift: true }); // walk back → greet cursor, stack empty
  await harness.press("TAB", { shift: true }); // empty stack → distinct notice
  await harness.waitForText("no jump to go back to");
  expect(cursorToken(harness)).toBe("greet");

  await harness.press("g");
  await harness.waitForText("jumped to line 1");
  expect(harness.screen()).not.toContain("executes repository code");
});

test("trust PERSISTS across sessions: a second launch skips the confirm", async () => {
  // The session test above proves the in-memory trustedRef Set suppresses a
  // re-confirm within ONE launch — it never touches grantTrust/isTrusted (a
  // no-op grant + a `true` gate leave it green). This exercises the persistence
  // wiring: grant via the REAL confirm flow, then relaunch against the SAME
  // sandboxed XDG_CACHE_HOME (a fresh hook with an empty Set), where only the
  // on-disk grant read through isTrusted can skip the prompt.
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ lsp: { rust: { command: ["bun", SERVER] } } }, null, 2));
  setDefTarget("lib.rs", 0, 0);

  const repo = createFixtureRepo();
  repo.write("Cargo.toml", '[package]\nname = "x"\n');
  repo.write("lib.rs", "pub fn greet(name: &str) -> String {\n    name.to_string()\n}\n");
  repo.git("add -A");
  repo.git('commit -qm "seed"');
  repo.write("lib.rs", "pub fn greet(name: &str) -> String {\n    name.to_string()\n}\n// edit\n");

  const openLibAndJump = async (app: AppHarness) => {
    await app.waitForText("[2] Files");
    await app.press("E"); // explorer
    await app.waitForText("Cargo.toml (file)");
    await app.press("j");
    await app.waitForText("lib.rs (file)");
    await app.press("RETURN"); // focus the main pane
    await app.press("w");
    expect(cursorToken(app)).toBe("greet");
    await app.press("g");
  };

  // First session: the confirm gates the spawn; y grants and persists.
  // harness.dispose() would rm the repo dir via repo.dispose(); the SECOND
  // launch needs the SAME root (the trust grant is keyed by it), so the first
  // launch gets a no-op-dispose view and the real repo (deleted in afterEach)
  // backs the second.
  harness = await launchApp({ ...repo, dispose: () => {} }, { width: 170 });
  await openLibAndJump(harness);
  await harness.waitForText("executes repository code");
  await harness.press("y");
  await harness.waitForText("jumped to line 1");
  // grantTrust wrote the on-disk grant (the persistence half is real, not just
  // the session Set): a no-op grant would leave the trust store empty. Scan the
  // sandboxed cache home rather than reconstruct the hashed path — git resolves
  // the repo root's symlinks, so repo.root here need not equal ctx.repo.root.
  const trustDir = path.join(process.env["XDG_CACHE_HOME"]!, "stage", "trust");
  const grants = fs.existsSync(trustDir)
    ? fs
        .readdirSync(trustDir)
        .map((name) => fs.readFileSync(path.join(trustDir, name), "utf8"))
        .filter((body) => body.includes("rust"))
    : [];
  expect(grants.length).toBeGreaterThan(0);

  // Tear the whole session down — a fresh <App>, a fresh useCodeNav with an
  // empty trustedRef, and a fresh LSP client — so ONLY the persisted grant can
  // suppress the prompt.
  await harness.dispose();
  await destroyLspClients();

  // Second session against the same cache home: the isTrusted gate reads the
  // persisted grant and g jumps WITHOUT re-confirming. Replacing the
  // `!isTrusted(...)` gate term with `true` (always-prompt) reopens the modal
  // here and this times out.
  harness = await launchApp(repo, { width: 170 });
  await openLibAndJump(harness);
  await harness.waitForText("jumped to line 1");
  expect(harness.screen()).not.toContain("executes repository code");
});

test("s opens the symbol picker; a pick jumps in-file and ctrl+o restores the FROM", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet"); // FROM anchor for the jump-back

  await harness.press("s");
  // The typeahead lists the canned symbols (naming main.ts's own tokens).
  await harness.waitForText("name · variable · 2");
  await harness.type("name");
  await harness.press("RETURN");

  // Same-file landing: the view stays main.ts and the cursor lands on `name`
  // (symbol at 0-based line 1 char 6 → file line 2, first token at char 6).
  await harness.waitForText("jumped to line 2");
  expect(harness.screen()).toContain("main.ts (file)");
  expect(cursorToken(harness)).toBe("name");

  // ctrl+o restores the FROM identifier (greet), the same as a definition jump.
  await harness.press("TAB", { shift: true });
  await harness.waitForText("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");
});

test("the symbol picker jumps on a bare Enter — no typing needed", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("s");
  await harness.waitForText("main · function · 1"); // the top canned symbol

  // The picker's whole point: the corpus IS the choice, so Enter with an EMPTY
  // query takes the highlighted row. Under the PROMPT guard (checkout-by-name's
  // inert empty Enter) this swallowed the key and the modal sat open forever.
  await harness.press("RETURN");
  await harness.waitForText("jumped to line 1");
  expect(harness.screen()).not.toContain("Symbols in"); // the modal closed
  expect(cursorToken(harness)).toBe("greet"); // line 1, char 9 → inside greet
});

// NOT TESTED HERE (harness limit, verified by hand): a bare Enter after ↑↓ has
// moved the highlight off row 0. The mock input delivers an arrow's "\x1B[B" in
// a way the modal reads as a bare ESC, so pressing DOWN inside a modal CLOSES
// it instead of moving the highlight (the same escape-buffering quirk the
// esc-dismiss comment above describes). Arrows work correctly against a real
// terminal — confirmed with terminal-control: ↓ moved the highlight to
// `d · constant · 7` and Enter jumped there with the cursor on `d`.

test("s with a flat SymbolInformation response still lists and lands", async () => {
  writeLspConfig(["bun", SERVER]);
  process.env["STAGE_TEST_SYMBOLS_MODE"] = "flat";
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("s");
  await harness.waitForText("extra · variable · 4");
  await harness.type("extra");
  await harness.press("RETURN");
  // extra: 0-based line 3 char 6 → file line 4 "const extra = 1;", token at 6.
  await harness.waitForText("jumped to line 4");
  expect(cursorToken(harness)).toBe("extra");
});

test("K shows the hover strip; back peels it before the cursor; w clears it", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  // K without a cursor: the position IS the question, so it asks for one.
  await harness.press("K", { shift: true });
  await harness.waitForText("press w to pick an identifier first");

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");
  await harness.press("K", { shift: true });
  // The fenced signature survives markdown normalization, the prose follows,
  // and the strip is a FOOTER — the diff still renders above it.
  await harness.waitForText("function greet(name: string): string");
  expect(harness.screen()).toContain("Greets somebody.");
  expect(harness.screen()).toContain("const extra = 1;");

  // BACK peels the strip FIRST, leaving the cursor alone (h is a BACK key and
  // delivers a plain byte — see the esc-buffering note above).
  await harness.press("h");
  await harness.waitForGone("function greet(name: string): string");
  expect(cursorToken(harness)).toBe("greet");
  // …and only the next one dismisses the cursor.
  await harness.press("h");
  expect(cursorToken(harness)).toBe("");

  // Moving the cursor drops a shown strip: a signature under a moved cursor
  // would be a lie.
  await harness.press("w");
  await harness.press("K", { shift: true });
  await harness.waitForText("function greet(name: string): string");
  await harness.press("w");
  await harness.waitForGone("function greet(name: string): string");
  expect(cursorToken(harness)).toBe("util");
});

// The progress notice outlives its own answer otherwise: the signature lands in
// the info strip while "resolving hover…" sits below it claiming the work is
// still running, for the whole notice timeout. Every FAILING path replaces the
// notice already; only success left it standing.
test("a resolved hover takes its own progress notice down", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  await harness.press("K", { shift: true });
  await harness.waitForText("function greet(name: string): string");
  // Asserted with the answer ON SCREEN, which is the whole point: the two
  // cannot be true together.
  expect(harness.screen()).not.toContain("resolving hover");
});

test("a pushed diagnostic underlines its range and reads out in the info strip", async () => {
  writeLspConfig(["bun", SERVER]);
  process.env["STAGE_TEST_DIAGNOSTICS"] = "1"; // one unsolicited push after didOpen
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  // The opt-in: merely VIEWING a file must never spawn a server, so nothing is
  // diagnosed until a nav action opens the document.
  await harness.press("w");
  expect(underlinedSpans(harness)).toEqual([]);

  // K is that action, and unlike a cross-file g it keeps the diagnosed file on
  // screen. Two more hops put the cursor on the diagnosed line (`name`, file
  // line 2), so the strip reads the squiggle's message.
  await harness.press("K", { shift: true });
  await harness.waitForText("function greet(name: string): string");
  await harness.press("w"); // util
  await harness.press("w"); // name
  expect(cursorToken(harness)).toBe("name");
  // Also covers the 300ms delivery debounce.
  await harness.waitForText("✗ test error: first");

  // The squiggle itself: a REAL underline attribute in the error color, over
  // the diagnosed range only. The server's severity-4 hint on line 4 is
  // dropped by policy — underlining every unused variable is noise.
  const marks = underlinedSpans(harness);
  expect(marks.map((mark) => mark.text)).toEqual(["name"]);
  expect(sameColor(marks[0]!.fg, THEME.removed)).toBe(true);
  expect(harness.screen()).toContain("const extra = 1;");
});

test("tab jumps forward after ctrl+o; a new jump clears the forward stack", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  // Nothing ahead yet — and tab is NOT next-panel here (main shadows global).
  await harness.press("TAB");
  await harness.waitForText("no jump to go forward to");

  await harness.press("w");
  await harness.press("g");
  await harness.waitForText("util.ts (file)");
  expect(cursorToken(harness)).toBe("prefix");

  await harness.press("TAB", { shift: true });
  await harness.waitForText("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");

  // tab replays the hop exactly: same file, same cursor.
  await harness.press("TAB");
  await harness.waitForText("util.ts (file)");
  expect(cursorToken(harness)).toBe("prefix");

  // The vim rule: a NEW jump invalidates everything ahead of you.
  await harness.press("TAB", { shift: true });
  await harness.waitForText("main.ts (file)");
  await harness.press("g");
  await harness.waitForText("util.ts (file)");
  await harness.press("TAB");
  await harness.waitForText("no jump to go forward to");
});

test("after a full unwind (g then ctrl+o), a single BACK leaves the pane — no wasted keypress", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  await harness.press("g");
  await harness.waitForText("util.ts (file)");
  expect(cursorToken(harness)).toBe("prefix");

  // ctrl+o fully unwinds: jumpStack empties while the forward stack keeps
  // util.ts's position — the invisible layer that used to steal an esc.
  await harness.press("TAB", { shift: true });
  await harness.waitForText("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");

  // BACK #1 peels the cursor (codeNav.peel), still inside the main pane.
  await harness.press("h");
  expect(cursorToken(harness)).toBe("");

  // BACK #2 must LEAVE the pane in ONE press, clearing the stale forward stack
  // in the SAME keypress rather than spending a press silently emptying it (the
  // regression). Proof that focus is now on the source panel: `w` no longer
  // activates a code-nav cursor (it is `main`-context only) — under the
  // regression the pane would still be focused and `w` would re-paint `greet`.
  await harness.press("h");
  await harness.press("w");
  expect(cursorToken(harness)).toBe("");
  expect(harness.screen()).toContain("main.ts (file)");
});

test("a full unwind then navigating AWAY clears the forward stack (no tab resurrection)", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  await harness.press("g");
  await harness.waitForText("util.ts (file)");
  expect(cursorToken(harness)).toBe("prefix");

  // Full unwind: jumpStack empties, the forward stack holds util.ts's position.
  await harness.press("TAB", { shift: true });
  await harness.waitForText("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");

  // Navigate AWAY via a panel jump — NOT esc/main.back, NOT a new g. The only
  // thing that can clear the now-stale forward stack on this path is the
  // invalidation effect firing on the contentSource change.
  await harness.press("4"); // the commits panel
  await harness.waitForText("seed");

  // Return to the main file view and tab: a surviving forward entry would
  // resurrect the jump into util.ts. The invalidation effect must have cleared
  // it, so tab has nothing ahead.
  await harness.press("E"); // explorer
  await harness.waitForText("main.ts (file)");
  await harness.press("RETURN"); // focus the main pane
  await harness.press("TAB");
  await harness.waitForText("no jump to go forward to");
});

test("tab still switches panels when a PANEL is focused (the shadow is main-only)", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press("2"); // the files panel, NOT the main pane
  await harness.press("TAB"); // → the branches slot (global.nextPanel)
  await harness.press("n"); // a branches-context verb proves where focus went
  await harness.waitForText("New branch off");
});

test("s on an empty symbol result notices instead of opening the picker", async () => {
  writeLspConfig(["bun", SERVER]);
  process.env["STAGE_TEST_SYMBOLS_MODE"] = "empty";
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("s");
  await harness.waitForText("no symbols in view");
  // No modal opened — the file view is still the focused surface.
  expect(harness.screen()).toContain("main.ts (file)");
});

/** All code the frame paints with the selected-row background (theme.panelAlt),
 *  concatenated — the references pane highlights only its cursor's hit row, and
 *  when the main pane is focused the sidebar's own selection reads "main.ts",
 *  which never collides with the asserted code substrings. */
function highlightedText(app: AppHarness): string {
  const frame = app.setup.captureSpans();
  const parts: string[] = [];
  for (const line of frame.lines) {
    for (const span of line.spans) {
      if (sameColor(span.bg, THEME.panelAlt)) {
        parts.push(span.text);
      }
    }
  }
  return parts.join("");
}

test("r lists references grouped by file; j/k move; enter jumps and ctrl+o returns", async () => {
  writeLspConfig(["bun", SERVER]);
  process.env["STAGE_TEST_REFS"] = "1"; // the canned multi-file references set
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet"); // the FROM anchor, captured at r

  // r opens the results list, titled by the symbol and grouped by file: two
  // main.ts hits, one util.ts hit.
  await harness.press("r");
  await harness.waitForText("references to greet");
  expect(harness.screen()).toContain("main.ts  (2)");
  expect(harness.screen()).toContain("util.ts  (1)");

  // The cursor starts on hit 0 (main.ts line 1, the import).
  expect(highlightedText(harness)).toContain('import { greet } from "./util";');

  // j moves to hit 1 (main.ts line 3, the call).
  await harness.press("j");
  expect(highlightedText(harness)).toContain("console.log(greet(name));");
  expect(highlightedText(harness)).not.toContain('import { greet } from "./util";');

  // j again → the util.ts hit; enter jumps there (cross-file) and pushes the
  // jump stack. The landing cursor is on util.ts's greet (line 1, char 16).
  await harness.press("j");
  await harness.press("RETURN");
  await harness.waitForText("util.ts (file)");
  expect(harness.screen()).toContain("const prefix");
  expect(cursorToken(harness)).toBe("greet");

  // ctrl+o returns to the origin file with the FROM identifier restored — a
  // picked reference walks back exactly like any jump.
  await harness.press("TAB", { shift: true });
  await harness.waitForText("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");
});

test("esc closes the references list back to the origin file view", async () => {
  writeLspConfig(["bun", SERVER]);
  process.env["STAGE_TEST_REFS"] = "1";
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  await harness.press("r");
  await harness.waitForText("references to greet");

  // BACK (h is a BACK key delivering a plain byte, like the other tests) drops
  // the references mask and KEEPS focus on main — the origin file re-derives.
  await harness.press("h");
  await harness.waitForText("main.ts (file)");
  await harness.waitForGone("references to greet");
  // Focus is still main: w re-activates a code-nav cursor (main-context only).
  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");
});

test("r with no active cursor notices instead of opening the list", async () => {
  writeLspConfig(["bun", SERVER]);
  process.env["STAGE_TEST_REFS"] = "1";
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  // No cursor yet — references needs a picked identifier (the position IS the
  // query), like g and K.
  await harness.press("r");
  await harness.waitForText("press w to pick an identifier first");
  expect(harness.screen()).toContain("main.ts (file)");
});

test("the identifier cursor activates and navigates on a compact diff", async () => {
  writeLspConfig(["bun", SERVER]);
  const repo = seedCodeRepo();
  // A narrow terminal so the compact diff renders STACK layout (a wide terminal
  // splits it) — the layout the code-nav geometry (always stack, headers shown)
  // is aligned for.
  harness = await launchApp(repo, { width: 120 });
  await harness.waitForText("[2] Files");

  // The files panel's default view is the COMPACT diff (not the `v` file view).
  // main.ts is the only modified file, so it is selected; focus the main pane
  // via list.open (l/right), NOT enter (which opens the staging editor).
  await harness.press("2"); // files panel
  await harness.waitForText("main.ts");
  await harness.press("0"); // list.open → focus the main pane on the compact diff
  await harness.waitForText("UNSTAGED CHANGES"); // the compact diff's section label

  // w activates on the top visible token of the compact diff: navTargetOf
  // resolves a single-section compact diff, and the cursor paints on the right
  // token. (This unscrolled activation does NOT exercise the geometry-alignment
  // terms — bodyRow clamps to 0 regardless — so the header/offset geometry is
  // pinned by the "compact-diff geometry" unit test below, not here.)
  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");

  // The full nav pipeline runs from the compact diff: g jumps to the definition.
  await harness.press("g");
  await harness.waitForText("util.ts (file)");
  expect(cursorToken(harness)).toBe("prefix");
});

test("a SAME-FILE definition from a compact diff moves the cursor (not just the notice)", async () => {
  writeLspConfig(["bun", SERVER]);
  // Canned target is the compact diff's OWN file (main.ts): 0-based line 1 /
  // char 6 → file line 2 "const name", identifier `name`. The same-file branch
  // places the cursor against the CURRENT content, which here is the compact
  // diff (fileView undefined, titled the bare path) — not a "(file)" view. A
  // placement guard that only accepts file views silently drops this landing:
  // the cursor stays on greet while the notice still claims a jump.
  setDefTarget("main.ts", 1, 6);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 120 });
  await harness.waitForText("[2] Files");

  await harness.press("2"); // files panel
  await harness.waitForText("main.ts");
  await harness.press("0"); // focus the main pane on the compact diff
  await harness.waitForText("UNSTAGED CHANGES");

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");

  await harness.press("g");
  await harness.waitForText("jumped to line 2");
  // The cursor actually RELOCATED to the definition token on the compact diff.
  expect(cursorToken(harness)).toBe("name");
  // Still the compact diff (same-file jump never masks with a "(file)" view).
  expect(harness.screen()).toContain("UNSTAGED CHANGES");
});

// ── unit: the compact-diff nav geometry (the load-bearing alignment terms) ──
//
// activate()/scroll-follow both read navTargetOf(content).offsetRows and
// selectGeometry(..., fileViewStyle). On a SCROLLED compact diff a wrong value
// misaligns the cursor by every file/hunk-header row, but the E2E test above
// activates unscrolled (bodyRow clamps to 0), so it can't see either term. This
// pins both directly: a compact diff (fileView undefined) renders WITH hunk +
// file headers a file view hides, so its hunk-header rows have height and its
// offsetRows carries the extra file-header row.
test("compact-diff nav geometry: hunk headers shown, file-header row counted", () => {
  const theme = resolveTheme("github-dark-default", null);
  const budget = newDiffViewBudget();
  const file = fileContentToDiffFiles(
    "t.ts",
    "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n",
    budget,
  )[0]!;

  // showHunkHeaders is driven by fileViewStyle === undefined: a compact diff
  // KEEPS its hunk-header rows (height > 0); a file view hides them (height 0).
  // Reverting selectGeometry's showHunkHeaders to a hard-coded false collapses
  // the compact case to 0-height and fails the first expect.
  const hunkHeaderHeights = (style: "hints" | undefined) => {
    const geometry = selectGeometry(file, theme, 80, false, style, undefined);
    return geometry.plannedRows
      .map((planned, index) => ({
        type: planned.row.type,
        height: geometry.rowBounds[index]?.height ?? 0,
      }))
      .filter((row) => row.type === "hunk-header")
      .map((row) => row.height);
  };
  expect(hunkHeaderHeights(undefined).some((height) => height > 0)).toBe(true);
  expect(hunkHeaderHeights("hints").every((height) => height === 0)).toBe(true);

  // offsetRows: a compact diff counts the visible file-header row a file view
  // omits (the A7 term). Dropping `if (content.fileView === undefined)
  // offsetRows += 1` collapses this to equality and fails.
  const compact = { kind: "diff", title: "t.ts", sections: [{ files: [file] }] };
  const fileView = {
    kind: "diff",
    title: "t.ts (file)",
    fileView: "hints" as const,
    sections: [{ files: [file] }],
  };
  const compactOffset = navTargetOf(compact)?.offsetRows;
  const fileViewOffset = navTargetOf(fileView)?.offsetRows;
  expect(compactOffset).toBe((fileViewOffset ?? 0) + 1);
});

// ── unit: code nav under a SPLIT render ─────────────────────────────────────
//
// The gates still refuse code nav on a split-rendered compact diff (they lift
// in a later step), so these drive the geometry chain directly — the same
// functions MainPane and useCodeNav call, measured against the layout the pane
// really renders. A stack row IS a line; a split row is two, one of them
// possibly an `empty` filler, so every stack-only guard in the chain answers
// "nothing here" for a whole split view: the cursor anchors on token 0 however
// far the reader scrolled, and a click places nothing anywhere.

const NAV_THEME = resolveTheme("github-dark-default", null);
const NAV_WIDTH = 80;

/**
 * A compact diff whose change block is DELIBERATELY uneven, so the two layouts
 * cannot be confused for each other:
 *
 * ```
 *   context   const alpha = 0;   | const alpha = 0;
 *   deletion  const oldOne = 1;  | const newOne = 11111;   addition  ← paired
 *   deletion  const oldTwo = 2;  | (empty)                           ← right dead
 *   context   const bravo = 4;   | const bravo = 4;
 *   (empty)                      | const newExtra = 3;     addition  ← left dead
 *   context   const charlie = 5; | const charlie = 5;
 * ```
 *
 * New-side lines are 1 alpha, 2 newOne, 3 bravo, 4 newExtra, 5 charlie. The
 * right cell's text is deliberately LONGER than the left's, so a mapping that
 * measured the wrong column would run off a different end.
 */
function navFixture(layout: "split" | "stack", wrap = false) {
  const patch = [
    "diff --git a/t.ts b/t.ts",
    "--- a/t.ts",
    "+++ b/t.ts",
    "@@ -1,5 +1,5 @@",
    " const alpha = 0;",
    "-const oldOne = 1;",
    "-const oldTwo = 2;",
    "+const newOne = 11111;",
    " const bravo = 4;",
    "+const newExtra = 3;",
    " const charlie = 5;",
    "",
  ].join("\n");
  const file = patchToDiffFiles(patch, "unit", newDiffViewBudget())[0]!;
  // fileViewStyle undefined = the compact render (hunk headers shown), which is
  // the only nav surface that honors the layout setting — a file view is
  // stack-rendered under any setting (MainPane's effectiveLayout).
  return selectGeometry(file, NAV_THEME, NAV_WIDTH, wrap, undefined, undefined, layout);
}

/** One row's code-only text as the RENDERER produces it for a column. */
function navCodeText(
  geometry: ReturnType<typeof navFixture>,
  row: number,
  side: "left" | "right" | undefined,
  wrap = false,
) {
  return renderCodeOnlyPlannedRowText(geometry.plannedRows[row]!, {
    width: NAV_WIDTH,
    lineNumberDigits: geometry.lineNumberDigits,
    showLineNumbers: true,
    showHunkHeaders: true,
    wrapLines: wrap,
    codeHorizontalOffset: 0,
    theme: NAV_THEME,
    side,
  });
}

/** codeNavClickTarget bound to one row of one geometry — a click at a content
 *  column, the way MainPane hands it (screen x minus the pane's x). */
function navClickAt(geometry: ReturnType<typeof navFixture>, bodyRow: number, wrap = false) {
  return (column: number) =>
    codeNavClickTarget(geometry, {
      bodyRow,
      column,
      contentWidth: NAV_WIDTH,
      wrapLines: wrap,
      showHunkHeaders: true,
      theme: NAV_THEME,
    });
}

test("topVisibleNewLine reads a SPLIT row's new side, not stack rows only", () => {
  const split = navFixture("split");
  const stack = navFixture("stack");

  // The activation anchor for every scroll position in the view. Under a
  // stack-only guard the split column is all nulls, and activate() falls back
  // to the first token in the FILE — the cursor appears off-screen.
  expect(split.rowBounds.map((bounds) => topVisibleNewLine(split, bounds.top))).toEqual([
    1, 1, 2, 3, 3, 4, 5,
  ]);
  expect(stack.rowBounds.map((bounds) => topVisibleNewLine(stack, bounds.top))).toEqual([
    1, 1, 2, 2, 2, 3, 4, 5,
  ]);

  // Row 3 is the deletion whose right cell is an `empty` filler: it addresses
  // no new-side line at all, so the scan must carry on to the next row that
  // does (bravo, new line 3) rather than stopping on it or giving up.
  expect(sideCell(split.plannedRows[3]!, "new")).toBeNull();
  expect(sideCell(split.plannedRows[3]!, "old")?.oldLineNumber).toBe(3);
  expect(topVisibleNewLine(split, split.rowBounds[3]!.top)).toBe(3);

  // Row 5 is the mirror case — an empty LEFT cell — and its new-side line is
  // the row's own, not the next one's.
  expect(sideCell(split.plannedRows[5]!, "old")).toBeNull();
  expect(topVisibleNewLine(split, split.rowBounds[5]!.top)).toBe(4);

  // Past the last row there is nothing below to anchor on, either way.
  expect(topVisibleNewLine(split, 999)).toBeNull();
  expect(topVisibleNewLine(stack, 999)).toBeNull();
});

test("a code-nav click in the LEFT pane places nothing; the right pane maps to the new side", () => {
  const geo = navFixture("split");
  const paired = 2; // old `oldOne` on the left, new `newOne` on the right
  const at = navClickAt(geo, geo.rowBounds[paired]!.top);
  const { leftWidth, rightWidth } = resolveSplitPaneWidths(NAV_WIDTH);

  // The identifier cursor lives in the NEW-side line space, which in split is
  // the right pane. Every column of the old-side pane — rail, gutter and code
  // alike — must place nothing: silently jumping columns would put the cursor
  // on a token the reader did not click.
  for (let column = 0; column < leftWidth; column += 1) {
    expect(at(column)).toBeNull();
  }

  // The right pane's own rail + gutter clamp to code column 0 (a click in the
  // chrome addresses the start of the line, never a null placement).
  const { gutterWidth } = resolveSplitCellGeometry(rightWidth, geo.lineNumberDigits, true, 1);
  const codeStart = leftWidth + 1 + gutterWidth;
  expect(at(leftWidth)).toEqual({ line: 2, column: 0 });
  expect(at(codeStart - 1)).toEqual({ line: 2, column: 0 });
  expect(at(codeStart)).toEqual({ line: 2, column: 0 });

  // From there the map is 1:1 onto the RIGHT cell's text — the pane-local
  // column is what makes that true. A mapping that forgot to subtract the left
  // pane would land `code.length` columns past the token, off the line.
  const code = navCodeText(geo, paired, "right")[0]!;
  expect(code).toBe("const newOne = 11111;");
  const wanted = code.indexOf("newOne");
  const hit = at(codeStart + wanted)!;
  expect(hit.column).toBe(wanted);
  expect(code.slice(hit.column)).toStartWith("newOne");
  // A click past the end of the code clamps to its length (there is no cursor
  // beyond the text), and it is the RIGHT cell's length, not the left's.
  expect(at(NAV_WIDTH - 1)!.column).toBe(code.length);
  expect(code.length).toBeGreaterThan(navCodeText(geo, paired, "left")[0]!.length);
});

test("a code-nav click on a split row with no new-side line places nothing", () => {
  const geo = navFixture("split");
  // Row 3's right cell is an `empty` filler and row 0 is the `@@` header:
  // neither addresses a new-side line, so a click anywhere on them — including
  // the right pane, where the cursor does live — is a silent no-op.
  const { leftWidth } = resolveSplitPaneWidths(NAV_WIDTH);
  for (const row of [0, 3]) {
    const at = navClickAt(geo, geo.rowBounds[row]!.top);
    expect(at(leftWidth + 8)).toBeNull();
    expect(at(NAV_WIDTH - 1)).toBeNull();
  }
});

test("a code-nav click on a WRAPPED split row resolves the sub-row against its own column", () => {
  // Two independently wrapped columns with the row as tall as the taller one:
  // the offset of a click on visual line N is the length of THIS column's
  // first N wrapped lines, never the other column's (the left cell here is one
  // line tall while the right wraps three times).
  const patch = [
    "diff --git a/t.ts b/t.ts",
    "--- a/t.ts",
    "+++ b/t.ts",
    "@@ -1,3 +1,3 @@",
    " const alpha = 0;",
    "-const short = 1;",
    `+const wrapped = [${Array.from({ length: 8 }, (_, i) => `item${i}`).join(", ")}];`,
    " const omega = 9;",
    "",
  ].join("\n");
  const file = patchToDiffFiles(patch, "unit", newDiffViewBudget())[0]!;
  const geo = selectGeometry(file, NAV_THEME, NAV_WIDTH, true, undefined, undefined, "split");
  const row = 2;
  const bounds = geo.rowBounds[row]!;
  const lines = navCodeText(geo, row, "right", true);
  expect(lines.length).toBe(3);
  expect(bounds.height).toBe(3); // the row is as tall as its taller column

  const { leftWidth, rightWidth } = resolveSplitPaneWidths(NAV_WIDTH);
  const { gutterWidth } = resolveSplitCellGeometry(rightWidth, geo.lineNumberDigits, true, 1);
  const codeStart = leftWidth + 1 + gutterWidth;
  let consumed = 0;
  for (const [index, text] of lines.entries()) {
    const at = navClickAt(geo, bounds.top + index, true);
    expect(at(codeStart)).toEqual({ line: 2, column: consumed });
    expect(at(codeStart + 3)!.column).toBe(consumed + 3);
    consumed += text.length;
  }
  // The left column has ONE wrapped line, so a click in it on the row's third
  // visual line clamps there — and it is still refused, being the old side.
  expect(navClickAt(geo, bounds.top + 2, true)(leftWidth - 1)).toBeNull();
});

test("a one-sided file in a SPLIT pane takes no pane offset", () => {
  // The created file renders stacked inside the split pane (resolveFileLayout),
  // so its code sits at the content's own left edge. codeNavClickTarget reads
  // that off the ROW's text side rather than a layout the caller passes — with
  // the caller's "split" it would subtract a whole pane width and place the
  // cursor deep into the line (or nowhere).
  const patch = [
    "diff --git a/n.ts b/n.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/n.ts",
    "@@ -0,0 +1,2 @@",
    "+const created = 1;",
    "+const second = 2;",
    "",
  ].join("\n");
  const file = patchToDiffFiles(patch, "unit", newDiffViewBudget())[0]!;
  const geo = selectGeometry(file, NAV_THEME, NAV_WIDTH, false, undefined, undefined, "split");
  const row = 1; // header 0, then the two additions
  const at = navClickAt(geo, geo.rowBounds[row]!.top);
  const { gutterWidth } = resolveStackCellGeometry(NAV_WIDTH, geo.lineNumberDigits, true, 1, true);
  const codeStart = 1 + gutterWidth;
  const code = navCodeText(geo, row, undefined)[0]!;
  const wanted = code.indexOf("created");
  expect(at(codeStart + wanted)).toEqual({ line: 1, column: wanted });
  // Past the split midpoint is still this row's own code, not a right pane.
  expect(at(NAV_WIDTH - 1)!.column).toBe(code.length);
});

test("the stack click mapping is unchanged: no pane offset, the gutter clamps to column 0", () => {
  const geo = navFixture("stack");
  const addition = 4; // `+const newOne = 11111;`, new-side line 2
  const at = navClickAt(geo, geo.rowBounds[addition]!.top);
  // A stack row IS the pane: column 0 is its rail, not another column's code.
  expect(at(0)).toEqual({ line: 2, column: 0 });
  const { gutterWidth } = resolveStackCellGeometry(NAV_WIDTH, geo.lineNumberDigits, true, 1, false);
  const codeStart = 1 + gutterWidth;
  const code = navCodeText(geo, addition, undefined)[0]!;
  expect(at(codeStart)).toEqual({ line: 2, column: 0 });
  const wanted = code.indexOf("newOne");
  expect(at(codeStart + wanted)!.column).toBe(wanted);
  expect(at(NAV_WIDTH - 1)!.column).toBe(code.length);
  // Deletion rows carry no new-side line in stack either.
  expect(navClickAt(geo, geo.rowBounds[2]!.top)(codeStart)).toBeNull();
});
