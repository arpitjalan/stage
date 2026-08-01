/**
 * The LSP boundary against a FAKE-BUT-REAL server (test/lspTestServer.ts): a
 * genuine Content-Length JSON-RPC subprocess. No mocks — every case spawns a
 * real child and drives it through the real vscode-jsonrpc transport.
 */
import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  destroyLspClients,
  diagnosticsFor,
  getLspClient,
  lspAvailability,
  lspAvailabilitySummary,
  onDiagnostics,
  resolveServerForFile,
  resolveWorkspaceRoot,
  type LspDiagnostic,
  type LspServerDef,
} from "./lspClient";
import { LSP_SERVERS } from "./servers";

const SERVER = path.join(import.meta.dir, "..", "..", "test", "lspTestServer.ts");

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-lsp-"));
  fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}");
  fs.writeFileSync(path.join(dir, "main.ts"), "export const x = 1;\n");
  fs.writeFileSync(path.join(dir, "util.ts"), "export const y = 2;\n");
  return dir;
}

function tsDef(overrides: Partial<LspServerDef> = {}): LspServerDef {
  return {
    id: "typescript",
    extensions: [".ts"],
    rootMarkers: ["tsconfig.json"],
    command: ["bun", SERVER],
    ...overrides,
  };
}

const roots: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined) {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key];
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

afterEach(async () => {
  await destroyLspClients();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
    delete savedEnv[key];
  }
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("happy path: initialize → didOpen → definition returns the canned location", async () => {
  const root = tempRoot();
  roots.push(root);
  const client = await getLspClient(root, tsDef(), root);
  expect(client).not.toBeNull();
  const result = await client!.definition(path.join(root, "main.ts"), 0, 13);
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.locations.length).toBe(1);
    expect(result.locations[0]!.path.endsWith("util.ts")).toBe(true);
    // 0-based from the server; the client passes it through untouched.
    expect(result.locations[0]!.line).toBe(2);
    expect(result.locations[0]!.character).toBe(4);
  }
});

test("references: a canned multi-file result normalizes to absolute-path locations", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_REFS", "1");
  const client = await getLspClient(root, tsDef(), root);
  expect(client).not.toBeNull();
  const result = await client!.references(path.join(root, "main.ts"), 0, 9);
  expect(result.ok).toBe(true);
  if (result.ok) {
    // Two hits in main.ts, one in util.ts (the canned set) — the same flat
    // Location[] shape as definition, so normalizeLocations is reused.
    expect(result.locations.length).toBe(3);
    expect(result.locations.filter((loc) => loc.path.endsWith("main.ts")).length).toBe(2);
    expect(result.locations.filter((loc) => loc.path.endsWith("util.ts")).length).toBe(1);
    expect(result.locations[0]!.line).toBe(0);
    expect(result.locations[0]!.character).toBe(9);
  }
});

test("references: an empty result is an ok, empty list", async () => {
  const root = tempRoot();
  roots.push(root);
  // No STAGE_TEST_REFS → the fake server answers [].
  const client = await getLspClient(root, tsDef(), root);
  const result = await client!.references(path.join(root, "main.ts"), 0, 9);
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.locations).toEqual([]);
  }
});

test("references: a hanging server times out to a value, never a hang", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_REFS", "1");
  setEnv("STAGE_TEST_HANG", "references");
  setEnv("STAGE_LSP_TIMEOUT_MS", "300");
  const client = await getLspClient(root, tsDef(), root);
  const result = await client!.references(path.join(root, "main.ts"), 0, 9);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toBe("timed out");
  }
});

test("spawn-missing binary: availability reports not-found and the client is null", async () => {
  const root = tempRoot();
  roots.push(root);
  const def = tsDef({ command: ["stage-nonexistent-binary-xyz-42"] });
  const availability = lspAvailability(def);
  expect(typeof availability === "object" && availability.kind === "not found").toBe(true);
  const client = await getLspClient(root, def, root);
  expect(client).toBeNull();
});

test("broken set: a server that dies on initialize is never respawned", async () => {
  const root = tempRoot();
  roots.push(root);
  const spawnLog = path.join(root, "spawns.log");
  setEnv("STAGE_TEST_SPAWN_LOG", spawnLog);
  setEnv("STAGE_TEST_DIE", "initialize");

  const first = await getLspClient(root, tsDef(), root);
  expect(first).toBeNull();
  const spawnsAfterFirst = fs.readFileSync(spawnLog, "utf8").length;
  expect(spawnsAfterFirst).toBe(1);

  // Broken keys are never retried this session: no second spawn.
  const second = await getLspClient(root, tsDef(), root);
  expect(second).toBeNull();
  expect(fs.readFileSync(spawnLog, "utf8").length).toBe(1);
});

test("in-flight dedup: two concurrent getLspClient share one spawn", async () => {
  const root = tempRoot();
  roots.push(root);
  const spawnLog = path.join(root, "spawns.log");
  setEnv("STAGE_TEST_SPAWN_LOG", spawnLog);

  const [a, b] = await Promise.all([
    getLspClient(root, tsDef(), root),
    getLspClient(root, tsDef(), root),
  ]);
  expect(a).not.toBeNull();
  expect(a).toBe(b);
  expect(fs.readFileSync(spawnLog, "utf8").length).toBe(1);
});

test("request timeout resolves to a value, not a hang", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_HANG", "definition");
  setEnv("STAGE_LSP_TIMEOUT_MS", "200");

  const client = await getLspClient(root, tsDef(), root);
  expect(client).not.toBeNull();
  const result = await client!.definition(path.join(root, "main.ts"), 0, 13);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toBe("timed out");
  }
});

test("child killed mid-request settles the pending definition, never hangs", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_HANG", "definition");

  const client = await getLspClient(root, tsDef(), root);
  expect(client).not.toBeNull();
  const pending = client!.definition(path.join(root, "main.ts"), 0, 13);
  // Kill the server mid-request: the pending definition must resolve { ok: false }.
  await client!.destroy();
  const settled = await Promise.race([
    pending,
    new Promise<{ ok: false; error: string }>((resolve) =>
      setTimeout(() => resolve({ ok: false, error: "test-timeout" }), 3000),
    ),
  ]);
  expect(settled.ok).toBe(false);
  if (!settled.ok) {
    expect(settled.error).not.toBe("test-timeout");
  }
});

test("STAGE_NO_LSP degrades getLspClient to null", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_NO_LSP", "1");
  const client = await getLspClient(root, tsDef(), root);
  expect(client).toBeNull();
});

test("documentSymbol: hierarchical DocumentSymbol[] flattens depth-first with depth", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_SYMBOLS_MODE", "hierarchical");
  const client = await getLspClient(root, tsDef(), root);
  const result = await client!.documentSymbol(path.join(root, "main.ts"));
  expect(result.ok).toBe(true);
  if (result.ok) {
    // main (depth 0) → its child name (depth 1) → extra (depth 0), document
    // order preserved. Position from selectionRange.start (0-based).
    expect(result.symbols.map((s) => [s.name, s.depth])).toEqual([
      ["main", 0],
      ["name", 1],
      ["extra", 0],
    ]);
    const name = result.symbols[1]!;
    expect(name.kind).toBe(13);
    expect(name.line).toBe(1);
    expect(name.character).toBe(6);
  }
});

test("documentSymbol: flat SymbolInformation[] normalizes at depth 0", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_SYMBOLS_MODE", "flat");
  const client = await getLspClient(root, tsDef(), root);
  const result = await client!.documentSymbol(path.join(root, "main.ts"));
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.symbols.map((s) => s.name)).toEqual(["main", "name", "extra"]);
    // A flat list has no hierarchy — every symbol is depth 0.
    expect(result.symbols.every((s) => s.depth === 0)).toBe(true);
    // Position from location.range.start.
    expect(result.symbols[2]!.line).toBe(3);
    expect(result.symbols[2]!.character).toBe(6);
  }
});

test("documentSymbol: an empty result is an ok, empty list", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_SYMBOLS_MODE", "empty");
  const client = await getLspClient(root, tsDef(), root);
  const result = await client!.documentSymbol(path.join(root, "main.ts"));
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.symbols).toEqual([]);
  }
});

// ── hover ─────────────────────────────────────────────────────────────────────

test("hover: the canned MarkupContent round-trips through the boundary untouched", async () => {
  const root = tempRoot();
  roots.push(root);
  const client = await getLspClient(root, tsDef(), root);
  const result = await client!.hover(path.join(root, "main.ts"), 0, 13);
  expect(result.ok).toBe(true);
  if (result.ok) {
    // The boundary does NOT interpret markdown (src/ui/lib/hoverText does):
    // it hands the wire shape through so the layering holds.
    const contents = result.contents as { kind?: string; value?: string };
    expect(contents.kind).toBe("markdown");
    expect(contents.value).toContain("function greet(name: string): string");
  }
});

test("hover: a null response is an ok result with null contents", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_HOVER_MODE", "null");
  const client = await getLspClient(root, tsDef(), root);
  const result = await client!.hover(path.join(root, "main.ts"), 0, 13);
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.contents).toBeNull();
  }
});

test("hover: a hanging server times out to a value, never a hang", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_HANG", "hover");
  setEnv("STAGE_LSP_TIMEOUT_MS", "200");
  const client = await getLspClient(root, tsDef(), root);
  const result = await client!.hover(path.join(root, "main.ts"), 0, 13);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toBe("timed out");
  }
});

// ── diagnostics ───────────────────────────────────────────────────────────────

/** Poll until `check` is true (the pushes are unsolicited AND debounced, so
 *  there is nothing to await on). */
async function until(check: () => boolean, budgetMs = 4000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("diagnostics: an unsolicited push reaches onDiagnostics, normalized", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_DIAGNOSTICS", "1");
  const received: Array<{ path: string; diagnostics: LspDiagnostic[] }> = [];
  const unsubscribe = onDiagnostics((absPath, diagnostics) =>
    received.push({ path: absPath, diagnostics }),
  );
  try {
    const client = await getLspClient(root, tsDef(), root);
    // didOpen is what triggers the server's push; openIfActive is the
    // no-spawn door onto an already-running client.
    await client!.openIfActive(path.join(root, "main.ts"));
    await until(() => received.length > 0);
    expect(received.length).toBe(1);
    expect(received[0]!.path).toBe(path.join(root, "main.ts"));
    // Both severities survive the boundary (dropping hints is a UI policy);
    // 0-based line/character are passed through.
    expect(
      received[0]!.diagnostics.map((d) => [d.line, d.startChar, d.endChar, d.severity]),
    ).toEqual([
      [1, 6, 10, 1],
      [3, 6, 11, 4],
    ]);
    expect(received[0]!.diagnostics[0]!.message).toBe("test error: first");
  } finally {
    unsubscribe();
  }
});

test("diagnostics: the LAST push wins and the debounce delivers once", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_DIAGNOSTICS", "double");
  const received: LspDiagnostic[][] = [];
  const unsubscribe = onDiagnostics((_absPath, diagnostics) => received.push(diagnostics));
  try {
    const client = await getLspClient(root, tsDef(), root);
    await client!.openIfActive(path.join(root, "main.ts"));
    await until(() => received.length > 0);
    // Two whole-file pushes 20ms apart collapse into ONE delivery carrying the
    // newer message (servers re-push whole files: last wins, no merging).
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(received.length).toBe(1);
    expect(received[0]![0]!.message).toBe("test error: second");
  } finally {
    unsubscribe();
  }
});

test("diagnostics: unsubscribe stops delivery; a late subscriber gets a replay", async () => {
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_DIAGNOSTICS", "1");
  const kept: string[] = [];
  const dropped: string[] = [];
  const unsubscribeKept = onDiagnostics((absPath) => kept.push(absPath));
  const unsubscribeDropped = onDiagnostics((absPath) => dropped.push(absPath));
  unsubscribeDropped();
  // Idempotent (the watchRepo contract): a second call must not throw or
  // resurrect delivery.
  unsubscribeDropped();
  try {
    const client = await getLspClient(root, tsDef(), root);
    await client!.openIfActive(path.join(root, "main.ts"));
    await until(() => kept.length > 0);
    expect(kept.length).toBe(1);
    expect(dropped.length).toBe(0);

    // The push already happened: a subscriber arriving now must still see it
    // (the UI subscribes long after the server has spoken).
    const replayed: Array<{ path: string; count: number }> = [];
    const unsubscribeLate = onDiagnostics((absPath, diagnostics) =>
      replayed.push({ path: absPath, count: diagnostics.length }),
    );
    unsubscribeLate();
    expect(replayed).toEqual([{ path: path.join(root, "main.ts"), count: 2 }]);
  } finally {
    unsubscribeKept();
  }
});

test("diagnostics: an edited file resyncs via didChange, replacing the stale push", async () => {
  // Without didChange the server stays pinned to the version-1 didOpen text, so
  // its diagnostics drift onto content that moved. Editing the file on disk and
  // re-touching it (openIfActive, as the refresh-driven effect does) must push
  // a didChange carrying the new text, and the server re-pushes fresh marks.
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_DIAGNOSTICS", "1");
  const main = path.join(root, "main.ts");
  const messages: string[] = [];
  const unsubscribe = onDiagnostics((_absPath, diagnostics) => {
    const first = diagnostics[0]?.message;
    if (first) {
      messages.push(first);
    }
  });
  try {
    const client = await getLspClient(root, tsDef(), root);
    await client!.openIfActive(main); // didOpen → "test error: first"
    await until(() => messages.includes("test error: first"));

    // Edit on disk, then re-touch: unchanged text is a no-op, changed text
    // emits didChange and the server re-pushes.
    fs.writeFileSync(main, "export const x = 1;\nexport const z = 3;\n");
    await client!.openIfActive(main);
    await until(() => messages.includes("test error: changed"));
    expect(messages).toContain("test error: changed");

    // A re-touch with no on-disk change sends no didChange (no new push): the
    // stored last message stays "test error: changed".
    await client!.openIfActive(main);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(diagnosticsFor(main)[0]?.message).toBe("test error: changed");
  } finally {
    unsubscribe();
  }
});

test("diagnostics: a push received inside the debounce window delivers nothing after destroy()", async () => {
  // The debounce-window-then-teardown path (cancelDiagnostics in destroy/die):
  // a publishDiagnostics stored moments before destroy() must never fan out
  // onto a torn-down client. The observable is the CONTRACT (no post-teardown
  // delivery), guarded jointly by cancelDiagnostics clearing the pending timer
  // AND the timer's own `!alive` bail — a delivery-level test cannot isolate one
  // from the other, but it does lock the path, which previously had no coverage.
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_DIAGNOSTICS", "1");
  // Only NON-EMPTY deliveries are the hazard: destroy() legitimately fans out
  // an empty-clear (dropDiagnostics), but the real "test error: first" push
  // pending in the debounce window must never land on the torn-down client.
  const delivered: LspDiagnostic[][] = [];
  const unsubscribe = onDiagnostics((_absPath, diagnostics) => {
    if (diagnostics.length > 0) {
      delivered.push(diagnostics);
    }
  });
  try {
    const client = await getLspClient(root, tsDef(), root);
    await client!.openIfActive(path.join(root, "main.ts"));
    // Catch the push mid-debounce: diagnosticsFor is non-empty the instant the
    // push is stored, and the 300ms fan-out timer is scheduled with that same
    // store write — so here the timer is pending but has NOT fired.
    await until(() => diagnosticsFor(path.join(root, "main.ts")).length > 0);
    expect(delivered.length).toBe(0);
    await client!.destroy();
    // Well past the debounce — a surviving delivery would have landed by now.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(delivered.length).toBe(0);
  } finally {
    unsubscribe();
  }
});

test("diagnostics: a crashed server's stored squiggles are purged and subscribers cleared", async () => {
  // The die() path (server exit) must drop the client's diagnosticStore entries
  // AND notify subscribers with an empty list — otherwise a crashed server's
  // last squiggles stay painted and replay to a later subscriber.
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_DIAGNOSTICS", "1");
  // The server exits ~20ms after pushing: a REAL child exit drives the client's
  // die() path (not destroy()), which is the finding's uncovered branch.
  setEnv("STAGE_TEST_DIE", "after-diagnostics");
  const main = path.join(root, "main.ts");
  const cleared: string[] = [];
  const unsubscribe = onDiagnostics((absPath, diagnostics) => {
    if (diagnostics.length === 0) {
      cleared.push(absPath);
    }
  });
  try {
    const client = await getLspClient(root, tsDef(), root);
    await client!.openIfActive(main);
    await until(() => diagnosticsFor(main).length > 0); // the push landed + stored
    await until(() => diagnosticsFor(main).length === 0); // then the server died
    expect(diagnosticsFor(main)).toEqual([]); // store purged by die()
    expect(cleared).toContain(main); // subscribers told it is gone
  } finally {
    unsubscribe();
  }
});

test("a server that crashes AFTER starting is evicted, not handed out as a corpse", async () => {
  // die() used to only set alive=false: the dead client stayed in `clients`, so
  // getLspClient kept returning it and every request answered "server
  // unavailable" for the rest of the session. `broken` recorded failed STARTS
  // only, so resolution also had no way to hand the file to another candidate.
  const root = tempRoot();
  roots.push(root);
  const spawnLog = path.join(root, "spawns.log");
  setEnv("STAGE_TEST_SPAWN_LOG", spawnLog);
  setEnv("STAGE_TEST_DIAGNOSTICS", "1");
  setEnv("STAGE_TEST_DIE", "after-diagnostics");
  const main = path.join(root, "main.ts");

  const first = await getLspClient(root, tsDef(), root);
  expect(first).not.toBeNull();
  await first!.openIfActive(main);
  await until(() => diagnosticsFor(main).length > 0);
  await until(() => diagnosticsFor(main).length === 0); // the child exited

  // Not the corpse, and not a respawn either: a crasher retried per keypress is
  // the exact cost the broken set exists to avoid.
  const second = await getLspClient(root, tsDef(), root);
  expect(second).toBeNull();
  expect(fs.readFileSync(spawnLog, "utf8").length).toBe(1);
  // Availability can now SEE the death, because the corpse left `clients`.
  expect(lspAvailability(tsDef())).toBe("broken");
});

test("one workspace's crash does not report the server broken for its siblings", async () => {
  // Now that an ordinary crash marks a key, the id-wide "broken" answer became
  // actively harmful: rootMarkerTiers gives a monorepo one client PER PACKAGE
  // (this repo is that shape — apps/tui + apps/website), and withServer notices
  // and RETURNS on "broken" without ever spawning. So a crash in one package
  // would kill code navigation in every sibling for the rest of the session.
  const root = tempRoot();
  roots.push(root);
  const crashed = path.join(root, "pkg-a");
  const healthy = path.join(root, "pkg-b");
  fs.mkdirSync(crashed, { recursive: true });
  fs.mkdirSync(healthy, { recursive: true });

  setEnv("STAGE_TEST_DIE", "initialize");
  expect(await getLspClient(root, tsDef(), crashed)).toBeNull();

  expect(lspAvailability(tsDef(), crashed)).toBe("broken");
  expect(lspAvailability(tsDef(), healthy)).toBe("active");
  // And the sibling really can still start one.
  setEnv("STAGE_TEST_DIE", undefined);
  expect(await getLspClient(root, tsDef(), healthy)).not.toBeNull();
});

test("a transport death kills the process it orphaned", async () => {
  // die() is wired to four channels, and connection.onError is the one that can
  // fire with the child STILL RUNNING (unframed bytes on stdout). Evicting from
  // `clients` without killing would leave destroyLspClients — which reaps only
  // `clients.values()` — nothing to find, so the server would outlive the repo
  // switch that exists to stop exactly that.
  const root = tempRoot();
  roots.push(root);
  const exitLog = path.join(root, "exits.log");
  setEnv("STAGE_TEST_EXIT_LOG", exitLog);
  setEnv("STAGE_TEST_CORRUPT_AFTER_INIT", "1");

  await getLspClient(root, tsDef(), root);
  await until(() => lspAvailability(tsDef(), root) === "broken");
  expect(await getLspClient(root, tsDef(), root)).toBeNull();
  // The point of the test: the child is GONE, not merely forgotten. Without
  // die()'s kill this file never appears — nothing else reaps an evicted client.
  await until(() => fs.existsSync(exitLog));
  expect(fs.readFileSync(exitLog, "utf8").length).toBeGreaterThan(0);
});

test("a late death event cannot evict the client that replaced it", async () => {
  // die() closes over `key`, not over its own client. A second firing — the
  // predecessor's exit arriving after its key was reused — would otherwise
  // delete a HEALTHY client from `clients` and poison the key while that client
  // is still alive, unreachable and never reaped.
  const root = tempRoot();
  roots.push(root);
  setEnv("STAGE_TEST_DIE", "initialize");
  expect(await getLspClient(root, tsDef(), root)).toBeNull(); // generation 1 dies

  // The sweep clears the key, exactly as a repo reopen would.
  await destroyLspClients(root);
  setEnv("STAGE_TEST_DIE", undefined);
  const second = await getLspClient(root, tsDef(), root); // generation 2, healthy
  expect(second).not.toBeNull();

  // Any straggling event from generation 1 has had its turn by now; generation 2
  // must still be the registered, reachable client.
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(await getLspClient(root, tsDef(), root)).toBe(second!);
  const result = await second!.definition(path.join(root, "main.ts"), 0, 13);
  expect(result.ok).toBe(true);
});

test("an intentional destroy does not poison the key for the next open", async () => {
  // A repo teardown must leave the key reusable, now that death marks it broken.
  // Behavioural on purpose: two mechanisms deliver it (the destroying flag, and
  // destroyLspClients' sweep), and this pins the OUTCOME rather than either one
  // — removing the flag alone still passes, because the sweep covers it today.
  const root = tempRoot();
  roots.push(root);
  const spawnLog = path.join(root, "spawns.log");
  setEnv("STAGE_TEST_SPAWN_LOG", spawnLog);

  const first = await getLspClient(root, tsDef(), root);
  expect(first).not.toBeNull();
  await destroyLspClients(root);
  // Give the child's exit event the turn it needs to land.
  await until(() => lspAvailability(tsDef()) !== "broken");

  const second = await getLspClient(root, tsDef(), root);
  expect(second).not.toBeNull();
  expect(fs.readFileSync(spawnLog, "utf8").length).toBe(2); // a real respawn
});

test("lspAvailabilitySummary lists installed servers and honors STAGE_NO_LSP", async () => {
  // No spawning — a pure PATH probe of every server's argv0.
  const summary = lspAvailabilitySummary();
  // Format: "<ids> on PATH (n/total)" or "none on PATH (0/total)"; the total is
  // the whole server table, so it must not be hard-coded to an old count.
  expect(summary).toMatch(/^\d+\/\d+ on PATH|^disabled/);
  const total = Number(summary.match(/^\d+\/(\d+) on PATH/)?.[1] ?? "0");
  expect(total).toBeGreaterThanOrEqual(13); // deno/ts/tsgo/rust/go/py/ty/…

  setEnv("STAGE_NO_LSP", "1");
  expect(lspAvailabilitySummary()).toBe("disabled (STAGE_NO_LSP)");
});

test("lspAvailabilitySummary is an inventory: every installed server, plus the count", () => {
  // It reports binaries, NOT which one wins — `lsp` can flip preference per
  // repo, so any claim about the winner here would be wrong for the users who
  // configured one. The count LEADS so the about row's width clamp cannot cut
  // it off. The total is derived, never hard-coded — a 14th server must not
  // fail a test that has nothing to do with it.
  withStubBins(["typescript-language-server", "tsgo", "gopls"]);
  const summary = lspAvailabilitySummary();
  expect(summary).toBe(`3/${LSP_SERVERS.length} on PATH — tsgo, typescript, go`);
});

// ── resolveServerForFile: the deno/tsserver exclusion walk ─────────────────────
//
// serverForFile (data) answers deno for every ts-family file because deno is
// first in the table; resolveServerForFile (fs) is what production actually uses
// to disambiguate. These cases pin its four distinct paths: single-candidate
// skip, deno-marker-first precedence, the multi-level dir→root climb, and the
// no-marker fallback to typescript (NOT candidates[0], which is deno).

/** A bare temp dir plus any marker files (relative paths) written empty. */
function makeRepo(markers: string[] = []): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-resolve-"));
  for (const marker of markers) {
    const target = path.join(dir, marker);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "");
  }
  roots.push(dir);
  return dir;
}

/**
 * Replace PATH with a dir holding exactly these argv0 names as executable
 * stubs. Resolution prefers a candidate that is actually installed, so every
 * marker-semantics case MUST pin PATH — otherwise it answers differently on a
 * machine that happens to have tsgo (or ty) installed, and the suite passes or
 * fails by accident of the developer's toolchain. An empty list means "nothing
 * installed", which isolates the marker and ordering rules.
 */
function withStubBins(names: string[]): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-bin-"));
  for (const name of names) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(file, 0o755);
  }
  roots.push(dir);
  setEnv("PATH", dir);
}

test("resolveServerForFile: an unknown extension (or no dot) resolves to null", () => {
  withStubBins([]);
  const root = makeRepo();
  expect(resolveServerForFile(path.join(root, "README.md"), root)).toBeNull();
  expect(resolveServerForFile(path.join(root, "Makefile"), root)).toBeNull();
});

test("resolveServerForFile: a single-candidate extension skips the walk (no marker needed)", () => {
  // .rs and .go each map to exactly one server, so resolution returns it
  // regardless of any workspace marker on disk — and regardless of PATH, since
  // there is no second candidate a missing binary could hand off to.
  withStubBins([]);
  const root = makeRepo();
  expect(resolveServerForFile(path.join(root, "lib.rs"), root)?.id).toBe("rust");
  expect(resolveServerForFile(path.join(root, "main.go"), root)?.id).toBe("go");
});

test("resolveServerForFile: a deno.json marker excludes tsserver (deno wins)", () => {
  withStubBins([]);
  const root = makeRepo(["deno.json"]);
  expect(resolveServerForFile(path.join(root, "mod.ts"), root)?.id).toBe("deno");
});

test("resolveServerForFile: a tsconfig.json marker resolves typescript", () => {
  withStubBins(["typescript-language-server"]);
  const root = makeRepo(["tsconfig.json"]);
  expect(resolveServerForFile(path.join(root, "main.ts"), root)?.id).toBe("typescript");
});

test("resolveServerForFile: a package.json marker (no tsconfig) resolves typescript", () => {
  withStubBins(["typescript-language-server"]);
  const root = makeRepo(["package.json"]);
  expect(resolveServerForFile(path.join(root, "main.ts"), root)?.id).toBe("typescript");
});

test("resolveServerForFile: deno.json BESIDE package.json still resolves deno (precedence)", () => {
  // The precedence rule is candidate ORDER, not marker order on disk: at each
  // dir level deno's markers are checked before typescript's, so a repo carrying
  // both resolves deno — the opencode exclusion.
  withStubBins([]);
  const root = makeRepo(["deno.json", "package.json", "tsconfig.json"]);
  expect(resolveServerForFile(path.join(root, "main.ts"), root)?.id).toBe("deno");
});

test("resolveServerForFile: the marker is found by walking dir → repo root", () => {
  // Marker only at the repo root; the file lives two dirs down. The walk must
  // climb to find it rather than only inspecting the file's own directory.
  withStubBins([]);
  const root = makeRepo(["deno.json", "src/nested/x.ts"]);
  expect(resolveServerForFile(path.join(root, "src", "nested", "x.ts"), root)?.id).toBe("deno");
});

test("resolveServerForFile: a nearer marker beats a farther one on the climb", () => {
  // deno.json at the root, tsconfig.json in the file's own dir — the walk stops
  // at the FIRST dir with any candidate marker, so the nearer tsconfig wins.
  withStubBins(["typescript-language-server"]);
  const root = makeRepo(["deno.json", "pkg/tsconfig.json", "pkg/main.ts"]);
  expect(resolveServerForFile(path.join(root, "pkg", "main.ts"), root)?.id).toBe("typescript");
});

test("resolveServerForFile: no marker anywhere excludes deno from the fallback", () => {
  // The bare-repo default: candidates are [deno, tsgo, typescript] but deno is
  // exclusive, so it never answers without its own marker — the node servers do.
  withStubBins(["typescript-language-server"]);
  const root = makeRepo(["src/main.ts"]);
  expect(resolveServerForFile(path.join(root, "src", "main.ts"), root)?.id).toBe("typescript");
});

// ── the usable-candidate tiebreak (tsgo/typescript, ty/python) ─────────────────
//
// Two servers now share the ts-family markers and two share .py. Marker order
// alone would hand every TS repo to whichever is listed first even on a machine
// that has only the other one installed — silently removing navigation the user
// had. These cases pin the tiebreak: preference is table order, but only among
// candidates that can actually run.

test("resolveServerForFile: tsgo wins over typescript when BOTH are installed", () => {
  // Nothing installs tsgo by accident, so having it IS the request to use it.
  // `lsp: {"tsgo": false}` is the way back to tsserver.
  withStubBins(["typescript-language-server", "tsgo"]);
  const root = makeRepo(["tsconfig.json"]);
  expect(resolveServerForFile(path.join(root, "main.ts"), root)?.id).toBe("tsgo");
});

test("resolveServerForFile: tsgo answers when typescript-language-server is NOT installed", () => {
  // THE regression guard: without the usable check this repo would resolve to
  // typescript and the user would get "not found" despite having a working
  // ts-family server on PATH.
  withStubBins(["tsgo"]);
  const root = makeRepo(["tsconfig.json"]);
  expect(resolveServerForFile(path.join(root, "main.ts"), root)?.id).toBe("tsgo");
});

test("resolveServerForFile: ty answers when pyright is NOT installed", () => {
  withStubBins(["ty"]);
  const root = makeRepo(["pyproject.toml"]);
  expect(resolveServerForFile(path.join(root, "app.py"), root)?.id).toBe("ty");
});

test("resolveServerForFile: ty wins over pyright when both are installed", () => {
  withStubBins(["pyright-langserver", "ty"]);
  const root = makeRepo(["pyproject.toml"]);
  expect(resolveServerForFile(path.join(root, "app.py"), root)?.id).toBe("ty");
});

test("resolveServerForFile: pyright answers a ty.toml repo when ty is absent", () => {
  // The marker names ty, but a marker only decides WHICH DIRECTORY selects a
  // server — never which one wins there. Only `exclusive` does that.
  withStubBins(["pyright-langserver"]);
  const root = makeRepo(["ty.toml", "pyproject.toml"]);
  expect(resolveServerForFile(path.join(root, "app.py"), root)?.id).toBe("python");
});

test("resolveServerForFile: a ty.toml-ONLY repo does not strand a pyright user", () => {
  // ty.toml matches ty and nothing else, so a pool built from "candidates whose
  // own marker hit at this dir" would contain ty alone and hand a pyright-only
  // machine a server it cannot run — losing navigation that worked before ty
  // existed in the table. The pool is every non-exclusive candidate for the
  // extension, which is what keeps pyright reachable here.
  withStubBins(["pyright-langserver"]);
  const root = makeRepo(["ty.toml"]);
  expect(resolveServerForFile(path.join(root, "app.py"), root)?.id).toBe("python");
});

test("resolveServerForFile: preference decides, and only config reverses it", () => {
  // Preference is table order among the candidates that can run. The `lsp` map
  // is the only thing that reverses it — no marker on disk does.
  withStubBins(["pyright-langserver", "ty"]);
  const root = makeRepo(["pyproject.toml"]);
  expect(resolveServerForFile(path.join(root, "app.py"), root)?.id).toBe("ty");
  expect(resolveServerForFile(path.join(root, "app.py"), root, { ty: false })?.id).toBe("python");
});

test("resolveServerForFile: a deno repo with NO deno binary stays on deno", () => {
  // The exclusion is a correctness rule, not a preference: tsserver resolves a
  // Deno project's URL imports and globals wrongly, so a missing deno must
  // surface as "deno not found" rather than a silent wrong-semantics answer.
  // deno is alone in its match set, so the tiebreak can never reach past it.
  withStubBins(["typescript-language-server", "tsgo"]);
  const root = makeRepo(["deno.json", "package.json"]);
  expect(resolveServerForFile(path.join(root, "mod.ts"), root)?.id).toBe("deno");
});

test("resolveServerForFile: nothing installed still names the repo's own server", () => {
  // An empty match set falls back to its first member so the caller's notice
  // names what the repo asked for, instead of resolving to null (no notice) or
  // to a server the repo excluded.
  withStubBins([]);
  const root = makeRepo(["deno.json"]);
  expect(resolveServerForFile(path.join(root, "mod.ts"), root)?.id).toBe("deno");
});

test("resolveServerForFile: a config-disabled server hands off instead of going dark", () => {
  // lsp: {"typescript": false} is the documented way to opt into tsgo. Without
  // config in the resolver it would pick typescript, then report "disabled" —
  // killing ts navigation entirely rather than falling through.
  withStubBins(["typescript-language-server", "tsgo"]);
  const root = makeRepo(["tsconfig.json"]);
  const resolved = resolveServerForFile(path.join(root, "main.ts"), root, { tsgo: false });
  expect(resolved?.id).toBe("typescript");
});

test("resolveServerForFile: an lsp.command override counts as installed", () => {
  // The override points at a binary that is NOT the built-in argv0; probing the
  // built-in name would read as "not installed" and skip a server the user
  // explicitly configured.
  withStubBins(["my-custom-tsgo"]);
  const root = makeRepo(["tsconfig.json"]);
  const resolved = resolveServerForFile(path.join(root, "main.ts"), root, {
    tsgo: { command: ["my-custom-tsgo", "--lsp", "--stdio"] },
  });
  expect(resolved?.id).toBe("tsgo");
});

test("resolveServerForFile: `lsp: false` is ignored here, not read as all-disabled", () => {
  // The feature-off decision belongs to resolveEffectiveServer, which still
  // needs a def to word its notice from — so the resolver must not treat the
  // whole-feature switch as per-server information. Only tsgo is installed, so
  // "ignored" (tsgo) and "read as all-disabled" (typescript, the unusable
  // preferred) give DIFFERENT answers — with both installed the case would pass
  // either way and prove nothing.
  withStubBins(["typescript-language-server"]);
  const root = makeRepo(["tsconfig.json"]);
  expect(resolveServerForFile(path.join(root, "main.ts"), root, false)?.id).toBe("typescript");
});

// ── resolveWorkspaceRoot: the tiered monorepo walk ─────────────────────────────
//
// typescript declares rootMarkerTiers [[tsconfig,jsconfig],[lockfiles],
// [package.json]]: a per-package tsconfig outranks a NEARER bare package.json
// (which a flat nearest-marker list cannot express). Non-tiered servers (rust)
// keep the flat walk. The real production defs are used (not synthetic).

const tsServerDef = LSP_SERVERS.find((server) => server.id === "typescript")!;
const rustServerDef = LSP_SERVERS.find((server) => server.id === "rust")!;

test("resolveWorkspaceRoot: a per-package tsconfig wins over a higher lockfile", () => {
  // Lockfile at the repo root, tsconfig in the package: tier 1 (tsconfig) is
  // walked first across the WHOLE path and finds pkg, so pkg wins.
  const root = makeRepo(["package-lock.json", "pkg/tsconfig.json", "pkg/src/main.ts"]);
  const file = path.join(root, "pkg", "src", "main.ts");
  expect(resolveWorkspaceRoot(tsServerDef, file, root)).toBe(path.join(root, "pkg"));
});

test("resolveWorkspaceRoot: the lockfile dir wins when no tsconfig exists", () => {
  // No tsconfig anywhere → tier 1 misses; tier 2 (lockfiles) finds the root.
  const root = makeRepo(["pnpm-lock.yaml", "pkg/package.json", "pkg/src/main.ts"]);
  const file = path.join(root, "pkg", "src", "main.ts");
  // A nearer bare package.json exists in pkg, but the lockfile tier is higher
  // priority, so the lockfile dir (root) wins — no redundant per-package root.
  expect(resolveWorkspaceRoot(tsServerDef, file, root)).toBe(root);
});

test("resolveWorkspaceRoot: a bare package.json wins only when no tsconfig/lockfile", () => {
  const root = makeRepo(["pkg/package.json", "pkg/src/main.ts"]);
  const file = path.join(root, "pkg", "src", "main.ts");
  expect(resolveWorkspaceRoot(tsServerDef, file, root)).toBe(path.join(root, "pkg"));
});

test("resolveWorkspaceRoot: no tier marker anywhere falls back to the repo root", () => {
  const root = makeRepo(["src/main.ts"]);
  const file = path.join(root, "src", "main.ts");
  expect(resolveWorkspaceRoot(tsServerDef, file, root)).toBe(root);
});

test("resolveWorkspaceRoot: a non-tiered server keeps the flat nearest-marker walk", () => {
  // rust has no rootMarkerTiers: the flat rootMarkers (Cargo.toml) walk is
  // unchanged — nearest dir with the marker wins, else the repo root.
  const root = makeRepo(["Cargo.toml", "crate/Cargo.toml", "crate/src/lib.rs"]);
  const file = path.join(root, "crate", "src", "lib.rs");
  expect(resolveWorkspaceRoot(rustServerDef, file, root)).toBe(path.join(root, "crate"));
  const bare = makeRepo(["src/lib.rs"]);
  expect(resolveWorkspaceRoot(rustServerDef, path.join(bare, "src", "lib.rs"), bare)).toBe(bare);
});
