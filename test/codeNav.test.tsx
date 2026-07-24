/**
 * End-to-end code navigation (LSP go-to-definition) through the real <App> and
 * a real fake server (test/lspTestServer.ts) wired via the `lsp` config
 * section. The identifier cursor is verified by its painted background
 * (captureSpans — a char frame can't see color), movement hops tokens, g jumps
 * to the target file, ctrl+o walks back, esc dismisses, and a missing binary
 * degrades to a notice.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { configPath, flushConfigWrites } from "../src/core/config";
import { destroyLspClients } from "../src/lsp/lspClient";
import { resolveStageTheme } from "../src/ui/theme";
import { claimTempConfigHome, createFixtureRepo, launchApp, type AppHarness } from "./harness";

const SERVER = path.join(import.meta.dir, "lspTestServer.ts");
const CURSOR_BG = resolveStageTheme("github-dark-default").cursorBg;

let harness: AppHarness | null = null;
let restoreConfigHome: () => void;

beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-codenav-");
});

afterEach(async () => {
  await flushConfigWrites();
  await harness?.dispose();
  harness = null;
  await destroyLspClients();
  restoreConfigHome();
  // The fake server reads its canned target + modes from the (inherited) env —
  // clear them so one test's override can't leak into the next.
  delete process.env["STAGE_TEST_DEF_FILE"];
  delete process.env["STAGE_TEST_DEF_LINE"];
  delete process.env["STAGE_TEST_DEF_CHAR"];
  delete process.env["STAGE_TEST_DEF_MODE"];
  delete process.env["STAGE_TEST_SYMBOLS_MODE"];
});

/** Write the lsp config section pointing `typescript` at a chosen command. */
function writeLspConfig(command: string[]) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ lsp: { typescript: { command } } }, null, 2));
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

/** Open main.ts as a focused file view via the explorer (RETURN focuses the
 *  main pane — the `main` context is where the code-nav keys live; from the
 *  files panel `w` would hit files.commitNoHooks instead). main.ts sorts first
 *  among the root files, so it is the explorer's default selection. */
async function openMainFileView(app: AppHarness) {
  await app.waitForText("[2] Files");
  await app.press("6"); // explorer
  await app.waitForText("main.ts (file)"); // preview of the selected file
  await app.waitForText("const extra = 1;");
  await app.press("RETURN"); // focus the main pane
}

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
  await harness.press("o", { ctrl: true });
  await harness.waitForText("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");

  // ctrl+o with an empty stack notices.
  await harness.press("o", { ctrl: true });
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
  await harness.press("o", { ctrl: true });
  await harness.waitForText("main.ts (file)");
  expect(cursorToken(harness)).toBe("greet");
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
  await harness.press("b"); // browse the tree at the seed commit → explorer @ rev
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
  await harness.press("RETURN"); // focus the commit view (not a file view)
  await harness.waitForText("Author:");
  await harness.press("w");
  await harness.waitForText("code navigation needs a worktree file view");
});

test("missing server binary degrades to a notice", async () => {
  writeLspConfig(["stage-nonexistent-lsp-binary-xyz"]);
  const repo = seedCodeRepo();
  harness = await launchApp(repo, { width: 170 });
  await openMainFileView(harness);

  await harness.press("w");
  expect(cursorToken(harness)).toBe("greet");
  await harness.press("g");
  await harness.waitForText("not found");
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
  await harness.press("6"); // explorer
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
  await harness.press("6"); // explorer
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
  await harness.press("o", { ctrl: true }); // walk back → greet cursor, stack empty
  await harness.press("o", { ctrl: true }); // empty stack → distinct notice
  await harness.waitForText("no jump to go back to");
  expect(cursorToken(harness)).toBe("greet");

  await harness.press("g");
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
  await harness.press("o", { ctrl: true });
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
