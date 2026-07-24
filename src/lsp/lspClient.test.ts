/**
 * The LSP boundary against a FAKE-BUT-REAL server (test/lspTestServer.ts): a
 * genuine Content-Length JSON-RPC subprocess. No mocks — every case spawns a
 * real child and drives it through the real vscode-jsonrpc transport.
 */
import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { destroyLspClients, getLspClient, lspAvailability, type LspServerDef } from "./lspClient";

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
