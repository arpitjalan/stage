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
  getLspClient,
  lspAvailability,
  resolveServerForFile,
  type LspServerDef,
} from "./lspClient";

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

test("resolveServerForFile: an unknown extension (or no dot) resolves to null", () => {
  const root = makeRepo();
  expect(resolveServerForFile(path.join(root, "README.md"), root)).toBeNull();
  expect(resolveServerForFile(path.join(root, "Makefile"), root)).toBeNull();
});

test("resolveServerForFile: a single-candidate extension skips the walk (no marker needed)", () => {
  // .rs and .go each map to exactly one server, so resolution returns it
  // regardless of any workspace marker on disk.
  const root = makeRepo();
  expect(resolveServerForFile(path.join(root, "lib.rs"), root)?.id).toBe("rust");
  expect(resolveServerForFile(path.join(root, "main.go"), root)?.id).toBe("go");
});

test("resolveServerForFile: a deno.json marker excludes tsserver (deno wins)", () => {
  const root = makeRepo(["deno.json"]);
  expect(resolveServerForFile(path.join(root, "mod.ts"), root)?.id).toBe("deno");
});

test("resolveServerForFile: a tsconfig.json marker resolves typescript", () => {
  const root = makeRepo(["tsconfig.json"]);
  expect(resolveServerForFile(path.join(root, "main.ts"), root)?.id).toBe("typescript");
});

test("resolveServerForFile: a package.json marker (no tsconfig) resolves typescript", () => {
  const root = makeRepo(["package.json"]);
  expect(resolveServerForFile(path.join(root, "main.ts"), root)?.id).toBe("typescript");
});

test("resolveServerForFile: deno.json BESIDE package.json still resolves deno (precedence)", () => {
  // The precedence rule is candidate ORDER, not marker order on disk: at each
  // dir level deno's markers are checked before typescript's, so a repo carrying
  // both resolves deno — the opencode exclusion.
  const root = makeRepo(["deno.json", "package.json", "tsconfig.json"]);
  expect(resolveServerForFile(path.join(root, "main.ts"), root)?.id).toBe("deno");
});

test("resolveServerForFile: the marker is found by walking dir → repo root", () => {
  // Marker only at the repo root; the file lives two dirs down. The walk must
  // climb to find it rather than only inspecting the file's own directory.
  const root = makeRepo(["deno.json", "src/nested/x.ts"]);
  expect(resolveServerForFile(path.join(root, "src", "nested", "x.ts"), root)?.id).toBe("deno");
});

test("resolveServerForFile: a nearer marker beats a farther one on the climb", () => {
  // deno.json at the root, tsconfig.json in the file's own dir — the walk stops
  // at the FIRST dir with any candidate marker, so the nearer tsconfig wins.
  const root = makeRepo(["deno.json", "pkg/tsconfig.json", "pkg/main.ts"]);
  expect(resolveServerForFile(path.join(root, "pkg", "main.ts"), root)?.id).toBe("typescript");
});

test("resolveServerForFile: no marker anywhere falls back to typescript, not deno", () => {
  // The bare-repo default: candidates are [deno, typescript] but the fallback is
  // the plain-node typescript server, NOT candidates[0] (deno).
  const root = makeRepo(["src/main.ts"]);
  expect(resolveServerForFile(path.join(root, "src", "main.ts"), root)?.id).toBe("typescript");
});
