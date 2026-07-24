/**
 * A fake-but-REAL language server for the LSP tests: genuine Content-Length-
 * framed JSON-RPC over stdio (vscode-jsonrpc's own reader/writer, the same
 * framing a real server uses). No mocks — the client under test drives a real
 * subprocess.
 *
 * Behavior is deterministic and env-tunable so one script serves every case:
 *  - answers `initialize` (declaring definitionProvider), then REQUIRES the
 *    client's `initialized` notification before it will answer definition;
 *  - on `initialized`, sends a `workspace/configuration` request BACK to the
 *    client — the landmine: an unanswering client would hang here, so the
 *    happy path completing proves the stub answers;
 *  - requires a `textDocument/didOpen` for the queried document;
 *  - answers `textDocument/definition` with a canned location (a sibling
 *    STAGE_TEST_DEF_FILE at 0-based STAGE_TEST_DEF_LINE / STAGE_TEST_DEF_CHAR);
 *  - honors shutdown/exit.
 *
 * Env hooks (all optional):
 *  - STAGE_TEST_SPAWN_LOG: append a byte on startup (spawn counter for dedup).
 *  - STAGE_TEST_DIE=initialize: exit the instant initialize arrives (broken set).
 *  - STAGE_TEST_HANG=definition: never answer definition (timeout / kill tests).
 *  - STAGE_TEST_DEF_FILE (default "util.ts"), STAGE_TEST_DEF_LINE (default "2"),
 *    STAGE_TEST_DEF_CHAR (default "4"): the canned target.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";

if (process.env["STAGE_TEST_SPAWN_LOG"]) {
  try {
    fs.appendFileSync(process.env["STAGE_TEST_SPAWN_LOG"]!, "x");
  } catch {
    // best-effort
  }
}

const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);

let initialized = false;
const opened = new Set<string>();

const defFile = process.env["STAGE_TEST_DEF_FILE"] ?? "util.ts";
const defLine = Number(process.env["STAGE_TEST_DEF_LINE"] ?? "2");
const defChar = Number(process.env["STAGE_TEST_DEF_CHAR"] ?? "4");

connection.onRequest("initialize", () => {
  if (process.env["STAGE_TEST_DIE"] === "initialize") {
    // Die before responding: the client's initialize rejects on the closed
    // connection, marking the key broken (never respawned).
    process.exit(1);
  }
  return {
    capabilities: { definitionProvider: true, textDocumentSync: 1 },
    serverInfo: { name: "stage-test-server" },
  };
});

connection.onNotification("initialized", () => {
  initialized = true;
  // The landmine: server→client request. If the client's stub doesn't answer,
  // this promise never resolves and later requests would still work — but the
  // happy-path test asserts a definition round-trips, which needs the client
  // listening. Fire and forget; log the answer to stderr for debugging.
  void connection
    .sendRequest("workspace/configuration", { items: [{ section: "stage" }] })
    .then((answer) => process.stderr.write(`config answered: ${JSON.stringify(answer)}\n`))
    .catch(() => {});
});

connection.onNotification("textDocument/didOpen", (params: { textDocument?: { uri?: string } }) => {
  const uri = params.textDocument?.uri;
  if (uri) {
    opened.add(uri);
  }
});

connection.onRequest(
  "textDocument/definition",
  async (params: { textDocument?: { uri?: string } }) => {
    if (process.env["STAGE_TEST_HANG"] === "definition") {
      // Never resolve: the client's own request timeout (or a kill) must turn
      // this into a value, not a hang.
      return new Promise(() => {});
    }
    const uri = params.textDocument?.uri;
    if (!initialized || !uri || !opened.has(uri)) {
      return null;
    }
    const dir = path.dirname(fileURLToPath(uri));
    const targetUri = pathToFileURL(path.join(dir, defFile)).toString();
    return {
      uri: targetUri,
      range: {
        start: { line: defLine, character: defChar },
        end: { line: defLine, character: defChar + 3 },
      },
    };
  },
);

connection.onRequest("shutdown", () => null);
connection.onNotification("exit", () => process.exit(0));

// Swallow anything else so an unexpected server→client message never crashes.
connection.onRequest(() => null);
connection.onNotification(() => {});

connection.listen();
