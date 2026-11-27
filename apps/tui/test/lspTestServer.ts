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
 *  - STAGE_TEST_EXIT_LOG: append a byte on process exit. Separate from the spawn
 *    log because the dedup tests count that one exactly; this is how a test
 *    proves the CHILD died rather than just that the client stopped using it.
 *  - STAGE_TEST_DIE=initialize: exit the instant initialize arrives (broken set).
 *  - STAGE_TEST_CORRUPT_AFTER_INIT=1: write one UNFRAMED line to stdout right
 *    after answering initialize, then stay alive and keep serving. The client's
 *    reader cannot parse it, so connection.onError fires with the PROCESS still
 *    healthy — the one death channel that does not imply an exited child, and
 *    the shape that lets a client be evicted while its process keeps running.
 *  - STAGE_TEST_HANG=definition: never answer definition (timeout / kill tests).
 *  - STAGE_TEST_DEF_MODE=null: answer definition with null (no-definition-found).
 *  - STAGE_TEST_DEF_FILE (default "util.ts"), STAGE_TEST_DEF_LINE (default "2"),
 *    STAGE_TEST_DEF_CHAR (default "4"): the canned target.
 *  - STAGE_TEST_SYMBOLS_MODE: "hierarchical" (default, DocumentSymbol[] with a
 *    nested child) | "flat" (SymbolInformation[]) | "empty" ([]): the
 *    documentSymbol response shape. The canned symbols name main.ts's own
 *    tokens so a same-file landing is assertable.
 *  - STAGE_TEST_HOVER_MODE=null: answer hover with null (no-hover-info path).
 *  - STAGE_TEST_HANG=hover: never answer hover (timeout path).
 *  - STAGE_TEST_REFS: "1" answers references with a canned multi-file Location[]
 *    (two hits in main.ts, one in util.ts) so the references pane's grouping is
 *    assertable; unset answers []. STAGE_TEST_HANG=references never answers.
 *  - STAGE_TEST_DIAGNOSTICS: "1" pushes ONE unsolicited publishDiagnostics
 *    after didOpen (a real server's behavior — ~457ms, unrequested); "double"
 *    pushes a second one right after so the client's last-wins + debounce can
 *    be asserted. The canned range covers main.ts's `name` (0-based line 1,
 *    chars 6-10) plus a severity-4 hint the UI must DROP. A subsequent
 *    textDocument/didChange re-pushes with the message "test error: changed",
 *    so a client that resyncs an edited file (didChange, not a pinned didOpen)
 *    can be observed switching to the fresh diagnostic.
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

if (process.env["STAGE_TEST_EXIT_LOG"]) {
  const noteExit = () => {
    try {
      fs.appendFileSync(process.env["STAGE_TEST_EXIT_LOG"]!, "x");
    } catch {
      // best-effort
    }
  };
  process.on("exit", noteExit);
  // child.kill() sends SIGTERM, and a default SIGTERM death runs no "exit"
  // handler at all — without this the log stays empty however dead the process
  // is. Gated on the env var so no other test's server changes behaviour.
  process.on("SIGTERM", () => {
    noteExit();
    process.exit(0);
  });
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
    capabilities: {
      definitionProvider: true,
      referencesProvider: true,
      documentSymbolProvider: true,
      textDocumentSync: 1,
    },
    serverInfo: { name: "stage-test-server" },
  };
});

connection.onNotification("initialized", () => {
  initialized = true;
  if (process.env["STAGE_TEST_CORRUPT_AFTER_INIT"] === "1") {
    // Unframed bytes: no Content-Length header, so the client's reader errors
    // out while this process stays up and keeps serving.
    process.stdout.write("this is not a framed lsp message\n");
  }
  // The landmine: server→client request. If the client's stub doesn't answer,
  // this promise never resolves and later requests would still work — but the
  // happy-path test asserts a definition round-trips, which needs the client
  // listening. Fire and forget; log the answer to stderr for debugging.
  void connection
    .sendRequest("workspace/configuration", { items: [{ section: "stage" }] })
    .then((answer) => process.stderr.write(`config answered: ${JSON.stringify(answer)}\n`))
    .catch(() => {});
});

// Unsolicited, exactly like a real server: no request, no capability
// negotiation beyond initialize. The severity-4 hint is deliberate — the UI
// paints errors and warnings only.
const push = (uri: string, message: string) =>
  void connection.sendNotification("textDocument/publishDiagnostics", {
    uri,
    diagnostics: [
      {
        range: { start: { line: 1, character: 6 }, end: { line: 1, character: 10 } },
        severity: 1,
        source: "stage-test",
        message,
      },
      {
        range: { start: { line: 3, character: 6 }, end: { line: 3, character: 11 } },
        severity: 4,
        source: "stage-test",
        message: "hint that must not paint",
      },
    ],
  });

connection.onNotification("textDocument/didOpen", (params: { textDocument?: { uri?: string } }) => {
  const uri = params.textDocument?.uri;
  if (!uri) {
    return;
  }
  opened.add(uri);
  const mode = process.env["STAGE_TEST_DIAGNOSTICS"];
  if (!mode) {
    return;
  }
  push(uri, "test error: first");
  if (mode === "double") {
    // A second whole-file push: last wins, and the debounce collapses both
    // into one delivery.
    setTimeout(() => push(uri, "test error: second"), 20);
  }
  if (process.env["STAGE_TEST_DIE"] === "after-diagnostics") {
    // Crash after pushing (a real child exit → the client's die() path), so a
    // test can assert a dead server's stored squiggles get purged.
    setTimeout(() => process.exit(1), 20);
  }
});

// The client resyncs an edited file with didChange (not a fresh didOpen — the
// document stays open). A real server re-analyzes and re-pushes; mirror that so
// a test can watch the stale didOpen-time diagnostic get replaced.
connection.onNotification(
  "textDocument/didChange",
  (params: { textDocument?: { uri?: string } }) => {
    const uri = params.textDocument?.uri;
    if (!uri || !process.env["STAGE_TEST_DIAGNOSTICS"]) {
      return;
    }
    push(uri, "test error: changed");
  },
);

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
    if (process.env["STAGE_TEST_DEF_MODE"] === "null") {
      // No definition found: the client must notice, not navigate.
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

// References: a canned flat Location[] spanning two files (main.ts twice,
// util.ts once) so the pane's file-grouping and cross-file jump are assertable.
// includeDeclaration is false in the request; the canned set is usages only.
connection.onRequest("textDocument/references", (params: { textDocument?: { uri?: string } }) => {
  if (process.env["STAGE_TEST_HANG"] === "references") {
    return new Promise(() => {});
  }
  const uri = params.textDocument?.uri;
  if (!initialized || !uri || !opened.has(uri)) {
    return null;
  }
  if (!process.env["STAGE_TEST_REFS"]) {
    return [];
  }
  const dir = path.dirname(fileURLToPath(uri));
  const mainUri = pathToFileURL(path.join(dir, "main.ts")).toString();
  const utilUri = pathToFileURL(path.join(dir, "util.ts")).toString();
  const loc = (u: string, line: number, character: number) => ({
    uri: u,
    range: { start: { line, character }, end: { line, character: character + 5 } },
  });
  // main.ts line 1 `greet` (import), line 3 `greet` (call); util.ts line 1
  // `greet` (the function name inside the decl line).
  return [loc(mainUri, 0, 9), loc(mainUri, 2, 12), loc(utilUri, 0, 16)];
});

// Canned document symbols naming the VIEWED file's own tokens (main.ts: `name`
// at 0-based line 1 char 6, `extra` at line 3 char 6), so a same-file landing
// is assertable. Hierarchical nests `name` under `main` to exercise depth.
connection.onRequest<unknown, never>(
  "textDocument/documentSymbol",
  (params: { textDocument?: { uri?: string } }) => {
    const uri = params.textDocument?.uri;
    if (!initialized || !uri || !opened.has(uri)) {
      return null;
    }
    const mode = process.env["STAGE_TEST_SYMBOLS_MODE"] ?? "hierarchical";
    if (mode === "empty") {
      return [];
    }
    if (mode === "flat") {
      // SymbolInformation[]: flat, position from location.range.start.
      const loc = (line: number, character: number) => ({
        uri,
        range: {
          start: { line, character },
          end: { line, character: character + 4 },
        },
      });
      return [
        { name: "main", kind: 12, location: loc(0, 9) },
        { name: "name", kind: 13, location: loc(1, 6) },
        { name: "extra", kind: 13, location: loc(3, 6) },
      ];
    }
    // DocumentSymbol[]: hierarchical, position from selectionRange.start.
    const sym = (
      name: string,
      kind: number,
      line: number,
      character: number,
      children?: unknown[],
    ) => ({
      name,
      kind,
      range: { start: { line, character }, end: { line: line + 1, character: 0 } },
      selectionRange: { start: { line, character }, end: { line, character: character + 4 } },
      ...(children ? { children } : {}),
    });
    return [sym("main", 12, 0, 9, [sym("name", 13, 1, 6)]), sym("extra", 13, 3, 6)];
  },
);

// Hover: the probe-verified typescript-language-server shape — a fenced code
// block carrying the signature, plus prose, plus the hovered symbol's range.
connection.onRequest("textDocument/hover", (params: { textDocument?: { uri?: string } }) => {
  if (process.env["STAGE_TEST_HANG"] === "hover") {
    return new Promise(() => {});
  }
  const uri = params.textDocument?.uri;
  if (!initialized || !uri || !opened.has(uri)) {
    return null;
  }
  if (process.env["STAGE_TEST_HOVER_MODE"] === "null") {
    return null;
  }
  return {
    contents: {
      kind: "markdown",
      value: "\n```typescript\nfunction greet(name: string): string\n```\n\nGreets somebody.\n",
    },
    range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } },
  };
});

connection.onRequest("shutdown", () => null);
connection.onNotification("exit", () => process.exit(0));

// Swallow anything else so an unexpected server→client message never crashes.
connection.onRequest(() => null);
connection.onNotification(() => {});

connection.listen();
