/**
 * The LSP boundary: stage's single door to language servers, cloning the fff
 * availability-is-a-value rule (src/search/fffClient.ts). A missing binary, an
 * unsupported file type, STAGE_NO_LSP=1, or a server that dies on start makes
 * the feature degrade to a notice — go-to-definition is never a boot
 * dependency, and a broken server is remembered so one failed spawn isn't one
 * per keypress.
 *
 * Transport is vscode-jsonrpc over a Node child process. This is the one place
 * stage spawns through node:child_process instead of gitRunner's Bun.spawn:
 * vscode-jsonrpc's StreamMessageReader/Writer consume Node streams, and
 * Bun.spawn yields web streams the reader/writer cannot drive (probe-verified
 * under Bun 1.3.14).
 *
 * src/lsp imports only src/core/config (its own config section, read lazily so
 * the test harness's config file reaches it — the App never re-reads config)
 * and src/lsp/servers. It imports nothing of src/ui; src/ui may import it.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from "vscode-jsonrpc/node";
import { loadConfig } from "../core/config";
import { languageIdForFile, LSP_SERVERS, type LspServerDef, serverForFile } from "./servers";

export { serverForFile, type LspServerDef };

/** One resolved definition target (absolute path + 0-based position). */
export interface LspLocation {
  /** Absolute filesystem path (decoded from the file:// URI). */
  path: string;
  line: number;
  character: number;
}

export type DefinitionResult =
  | { ok: true; locations: LspLocation[] }
  | { ok: false; error: string };

/** One symbol from documentSymbol, flattened from either response shape. Line
 *  and character are 0-based (the selectionRange/location range start). */
export interface LspSymbol {
  name: string;
  /** LSP SymbolKind (1–26); the controller maps it to a short label. */
  kind: number;
  line: number;
  character: number;
  /** Nesting depth in a hierarchical DocumentSymbol tree (0 for a flat list). */
  depth: number;
}

export type DocumentSymbolResult =
  | { ok: true; symbols: LspSymbol[] }
  | { ok: false; error: string };

/** One live server connection, keyed by workspace root + server id. */
export interface LspClient {
  readonly def: LspServerDef;
  readonly workspaceRoot: string;
  /** Resolve the definition at a 0-based (line, UTF-16 character) in absPath.
   *  Never rejects: death, timeout, and empty results are values. */
  definition(absPath: string, line: number, character: number): Promise<DefinitionResult>;
  /** The document symbols of absPath (both DocumentSymbol[] and
   *  SymbolInformation[] shapes normalized). Never rejects. */
  documentSymbol(absPath: string): Promise<DocumentSymbolResult>;
  /** Shutdown/exit with a short grace, then kill. Idempotent. */
  destroy(): Promise<void>;
}

/** Why a server is (un)available — surfaced as a notice by the controller.
 *  The command override (config) must be applied BEFORE calling this, so the
 *  argv0 it probes and names is the effective one. */
export type LspAvailability =
  | "active"
  | "disabled (STAGE_NO_LSP)"
  | { kind: "not found"; argv0: string }
  | "broken";

// The per-request ceiling. Read per call so a test can shorten it
// (STAGE_LSP_TIMEOUT_MS) without a 30s wall-clock wait; unset = the 30s
// production default (tsserver answers partial state well within it).
function requestTimeoutMs(): number {
  return Number(process.env["STAGE_LSP_TIMEOUT_MS"]) || 30_000;
}
// The teardown grace: a server that ignores shutdown/exit is killed rather
// than blocking a repo switch.
const SHUTDOWN_GRACE_MS = 500;

/** Live clients by `workspaceRoot\0serverId`. A resolved entry is a client; an
 *  in-flight spawn is a promise (dedup); a value in `broken` is a dead key. */
const clients = new Map<string, LspClient>();
const inflight = new Map<string, Promise<LspClient | null>>();
const broken = new Set<string>();

function clientKey(workspaceRoot: string, serverId: string): string {
  return `${workspaceRoot}\0${serverId}`;
}

/**
 * The effective server def after config: `false` (feature-off / per-server
 * disabled) or a def whose command may be overridden. Read LAZILY on every
 * resolution — config.json is loaded once at process start and threaded as
 * Session props, so the App never re-reads it and the test harness never calls
 * loadConfig at all; reading here (per the STAGE_NO_LSP precedent) is what lets
 * a test's config file actually reach this module.
 */
export async function effectiveServerDef(
  def: LspServerDef,
): Promise<LspServerDef | "feature-off" | "feature-off-settings" | "disabled"> {
  const config = await loadConfig();
  // The options-tab "Code nav" toggle owns `codeNav` (kept SEPARATE from `lsp`
  // so a toggle cycle can't clobber a user's per-server map). A distinct value
  // lets the controller word the notice "(settings)" vs. `lsp: false`'s
  // "(lsp: false)".
  if (config.codeNav === false) {
    return "feature-off-settings";
  }
  const lsp = config.lsp;
  if (lsp === false) {
    return "feature-off";
  }
  const entry = lsp?.[def.id];
  if (entry === false) {
    return "disabled";
  }
  if (entry && entry.command && entry.command.length > 0) {
    return { ...def, command: entry.command };
  }
  return def;
}

/**
 * Availability of a (config-effective) server, sync. STAGE_NO_LSP is read per
 * call (mid-session toggling must work — the fff precedent). "broken" reports a
 * server that already died this session for some workspace.
 */
export function lspAvailability(def: LspServerDef): LspAvailability {
  if (process.env["STAGE_NO_LSP"] === "1") {
    return "disabled (STAGE_NO_LSP)";
  }
  const argv0 = def.command[0] ?? "";
  if (!Bun.which(argv0)) {
    return { kind: "not found", argv0 };
  }
  // A key can only be broken for a specific workspace; without the workspace
  // here, report broken when EVERY live/broken key for this id is broken. The
  // common case (one workspace) is exact; the notice is advisory anyway.
  const anyBroken = [...broken].some((key) => key.endsWith(`\0${def.id}`));
  const anyLive = [...clients.keys()].some((key) => key.endsWith(`\0${def.id}`));
  if (anyBroken && !anyLive) {
    return "broken";
  }
  return "active";
}

/**
 * The nearest-marker workspace root: walk file dir → repo root, first dir
 * holding one of the server's rootMarkers wins; none found falls back to the
 * repo root. Keeps monorepo packages on their own server instance even though
 * v1's callers pass a single repo.
 */
export function resolveWorkspaceRoot(
  def: LspServerDef,
  absFilePath: string,
  repoRoot: string,
): string {
  let dir = path.dirname(absFilePath);
  const stop = path.resolve(repoRoot);
  for (;;) {
    for (const marker of def.rootMarkers) {
      if (fs.existsSync(path.join(dir, marker))) {
        return dir;
      }
    }
    if (path.resolve(dir) === stop) {
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return repoRoot;
}

/**
 * The server for a file, resolving the deno/tsserver ambiguity a plain
 * extension lookup can't (serverForFile answers deno for every ts-family file
 * because deno is first in the table). Single-candidate extensions skip the
 * walk; a ts-family file walks its dir → repo root and, at EACH level, picks the
 * first candidate whose root marker is present (deno.json/deno.jsonc before
 * tsconfig.json/jsconfig.json/package.json — opencode's rule that a deno.json
 * EXCLUDES tsserver). No marker anywhere falls back to typescript, the
 * plain-node default. Lives here (with the fs code), keeping servers.ts pure
 * data; does NOT change resolveWorkspaceRoot's behavior.
 */
export function resolveServerForFile(absFilePath: string, repoRoot: string): LspServerDef | null {
  const lower = absFilePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) {
    return null;
  }
  const ext = lower.slice(dot);
  const candidates = LSP_SERVERS.filter((server) => server.extensions.includes(ext));
  if (candidates.length <= 1) {
    return candidates[0] ?? null;
  }
  let dir = path.dirname(absFilePath);
  const stop = path.resolve(repoRoot);
  for (;;) {
    for (const candidate of candidates) {
      for (const marker of candidate.rootMarkers) {
        if (fs.existsSync(path.join(dir, marker))) {
          return candidate;
        }
      }
    }
    if (path.resolve(dir) === stop) {
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return candidates.find((candidate) => candidate.id === "typescript") ?? candidates[0]!;
}

/**
 * A synchronous PATH probe of every server's argv0 for the about-tab diagnostic
 * row — binaries only, no spawning and no config read (the toggle row reports
 * config; this row reports what is installed). e.g. "typescript, go on PATH
 * (2/11)", "none on PATH (0/11)", or the STAGE_NO_LSP escape hatch.
 */
export function lspAvailabilitySummary(): string {
  if (process.env["STAGE_NO_LSP"] === "1") {
    return "disabled (STAGE_NO_LSP)";
  }
  const onPath = LSP_SERVERS.filter((server) => Bun.which(server.command[0] ?? ""));
  const total = LSP_SERVERS.length;
  if (onPath.length === 0) {
    return `none on PATH (0/${total})`;
  }
  return `${onPath.map((server) => server.id).join(", ")} on PATH (${onPath.length}/${total})`;
}

/** Answer server→client requests an unanswering client would hang the server
 *  on, and swallow every notification (probe-verified list). */
function wireServerStubs(connection: MessageConnection, workspaceRoot: string): void {
  const folderUri = pathToFileURL(workspaceRoot).toString();
  connection.onRequest("workspace/configuration", (params: { items?: unknown[] }) =>
    (params.items ?? []).map(() => null),
  );
  connection.onRequest("client/registerCapability", () => null);
  connection.onRequest("client/unregisterCapability", () => null);
  connection.onRequest("workspace/workspaceFolders", () => [
    { uri: folderUri, name: path.basename(workspaceRoot) || workspaceRoot },
  ]);
  connection.onRequest("window/workDoneProgress/create", () => null);
  // Swallow every notification (diagnostics, logs, progress) — v1 renders none.
  connection.onNotification(() => {});
}

/** Promise that rejects (as a value, via .catch at the call site) after ms. */
function timeout(ms: number): { promise: Promise<never>; cancel: () => void } {
  let handle: ReturnType<typeof setTimeout>;
  const promise = new Promise<never>((_, reject) => {
    handle = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return { promise, cancel: () => clearTimeout(handle!) };
}

async function createClient(
  repoRoot: string,
  def: LspServerDef,
  workspaceRoot: string,
): Promise<LspClient | null> {
  // Resolve argv0 up front (the availability probe): a missing binary spawns a
  // child whose streams die instantly, and writing initialize into a destroyed
  // stdin throws from inside the transport — refuse before spawning.
  if (!Bun.which(def.command[0] ?? "")) {
    return null;
  }
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(def.command[0]!, def.command.slice(1), {
      cwd: workspaceRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
  // Death-as-value (grepWorkerClient's die() idiom): a crash/exit flips the
  // client to permanent-degrade — pending definition() calls resolve
  // { ok: false }, and any in-flight initialize rejects via the death signal.
  let alive = true;
  let signalDeath: () => void = () => {};
  const deathSignal = new Promise<never>((_, reject) => {
    signalDeath = () => reject(new Error("server exited"));
  });
  // The unconsumed deathSignal must never surface as an unhandled rejection.
  deathSignal.catch(() => {});
  const die = () => {
    alive = false;
    signalDeath();
  };
  child.on("error", die);
  child.on("exit", die);

  const connection = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  );
  connection.onClose(die);
  connection.onError(die);
  wireServerStubs(connection, workspaceRoot);
  connection.listen();

  const folderUri = pathToFileURL(workspaceRoot).toString();
  try {
    const init = connection.sendRequest("initialize", {
      processId: process.pid,
      rootUri: folderUri,
      workspaceFolders: [{ uri: folderUri, name: path.basename(workspaceRoot) || workspaceRoot }],
      capabilities: {
        textDocument: {
          definition: { linkSupport: true },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          synchronization: {},
        },
        workspace: { workspaceFolders: true, configuration: true },
      },
    });
    const initTimeout = timeout(requestTimeoutMs());
    // Race the init against BOTH the timeout AND the death signal, so a server
    // that dies during initialize fails fast instead of waiting the full ceiling.
    await Promise.race([init, initTimeout.promise, deathSignal]).finally(initTimeout.cancel);
    if (!alive) {
      throw new Error("server exited during initialize");
    }
    await connection.sendNotification("initialized", {});
  } catch {
    try {
      child.kill();
    } catch {
      // best-effort
    }
    return null;
  }

  const opened = new Set<string>();
  const ensureOpen = async (absPath: string): Promise<void> => {
    const uri = pathToFileURL(absPath).toString();
    if (opened.has(uri)) {
      return;
    }
    opened.add(uri);
    let text: string;
    try {
      text = fs.readFileSync(absPath, "utf8");
    } catch {
      text = "";
    }
    await connection.sendNotification("textDocument/didOpen", {
      textDocument: { uri, languageId: languageIdForFile(absPath), version: 1, text },
    });
  };

  const client: LspClient = {
    def,
    workspaceRoot,
    async definition(absPath, line, character) {
      if (!alive) {
        return { ok: false, error: "server unavailable" };
      }
      try {
        await ensureOpen(absPath);
      } catch {
        return { ok: false, error: "server unavailable" };
      }
      const uri = pathToFileURL(absPath).toString();
      const request = connection.sendRequest("textDocument/definition", {
        textDocument: { uri },
        position: { line, character },
      });
      const requestTimeout = timeout(requestTimeoutMs());
      try {
        const raw = await Promise.race([request, requestTimeout.promise]);
        return { ok: true, locations: normalizeLocations(raw) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "server unavailable" };
      } finally {
        requestTimeout.cancel();
      }
    },
    async documentSymbol(absPath) {
      if (!alive) {
        return { ok: false, error: "server unavailable" };
      }
      try {
        await ensureOpen(absPath);
      } catch {
        return { ok: false, error: "server unavailable" };
      }
      const uri = pathToFileURL(absPath).toString();
      const request = connection.sendRequest("textDocument/documentSymbol", {
        textDocument: { uri },
      });
      const requestTimeout = timeout(requestTimeoutMs());
      try {
        const raw = await Promise.race([request, requestTimeout.promise]);
        return { ok: true, symbols: normalizeSymbols(raw) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "server unavailable" };
      } finally {
        requestTimeout.cancel();
      }
    },
    async destroy() {
      const key = clientKey(workspaceRoot, def.id);
      clients.delete(key);
      if (alive) {
        try {
          const shutdown = connection.sendRequest("shutdown");
          const grace = timeout(SHUTDOWN_GRACE_MS);
          await Promise.race([shutdown, grace.promise]).catch(() => {});
          grace.cancel();
          await connection.sendNotification("exit").catch(() => {});
        } catch {
          // teardown must not throw
        }
      }
      try {
        connection.dispose();
      } catch {
        // already disposed
      }
      try {
        child.kill();
      } catch {
        // already dead
      }
    },
  };
  // repoRoot participates only in identity bookkeeping the caller owns; keep it
  // referenced so a future per-repo teardown can find workspace clients.
  void repoRoot;
  return client;
}

/**
 * A raw definition response (Location | Location[] | LocationLink[] | null)
 * normalized to absolute-path locations. LocationLinks carry targetUri/
 * targetRange; plain Locations carry uri/range.
 */
function normalizeLocations(raw: unknown): LspLocation[] {
  const list = Array.isArray(raw) ? raw : raw === null || raw === undefined ? [] : [raw];
  const locations: LspLocation[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const uri =
      typeof record.uri === "string"
        ? record.uri
        : typeof record.targetUri === "string"
          ? record.targetUri
          : undefined;
    const range = (record.range ?? record.targetRange) as
      | { start?: { line?: number; character?: number } }
      | undefined;
    if (uri === undefined || !uri.startsWith("file:") || !range?.start) {
      continue;
    }
    let absPath: string;
    try {
      absPath = fileURLToPath(uri);
    } catch {
      continue;
    }
    locations.push({
      path: absPath,
      line: range.start.line ?? 0,
      character: range.start.character ?? 0,
    });
  }
  return locations;
}

/**
 * A raw documentSymbol response normalized to a flat LspSymbol list. Two server
 * shapes: DocumentSymbol[] (hierarchical — recurse children depth-first,
 * stamping depth, position from selectionRange.start with a range.start
 * fallback) and SymbolInformation[] (flat — location.range.start, depth 0).
 * null/undefined → []. Order is preserved (depth-first for the tree), so the
 * picker lists symbols in document order.
 */
function normalizeSymbols(raw: unknown): LspSymbol[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [];
  }
  const symbols: LspSymbol[] = [];
  // SymbolInformation carries `location`; DocumentSymbol carries
  // `selectionRange`/`range` and (maybe) `children`. Detect per item.
  const visit = (item: unknown, depth: number): void => {
    if (typeof item !== "object" || item === null) {
      return;
    }
    const record = item as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : "";
    const kind = typeof record.kind === "number" ? record.kind : 0;
    const location = record.location as
      | { range?: { start?: { line?: number; character?: number } } }
      | undefined;
    const selectionRange = record.selectionRange as
      | { start?: { line?: number; character?: number } }
      | undefined;
    const range = record.range as { start?: { line?: number; character?: number } } | undefined;
    const start = location?.range?.start ??
      selectionRange?.start ??
      range?.start ?? { line: 0, character: 0 };
    if (name !== "") {
      symbols.push({
        name,
        kind,
        line: start.line ?? 0,
        character: start.character ?? 0,
        depth,
      });
    }
    // DocumentSymbol children (SymbolInformation has none).
    if (Array.isArray(record.children)) {
      for (const child of record.children) {
        visit(child, depth + 1);
      }
    }
  };
  for (const item of raw) {
    visit(item, 0);
  }
  return symbols;
}

/**
 * Lazily spawn (and initialize) the server for one workspace, deduping
 * concurrent triggers onto one in-flight promise and remembering a failed
 * start in the broken set so it is never retried this session. Pass the
 * config-effective def (command override already applied). null = degrade.
 */
export async function getLspClient(
  repoRoot: string,
  def: LspServerDef,
  workspaceRoot: string,
): Promise<LspClient | null> {
  if (process.env["STAGE_NO_LSP"] === "1") {
    return null;
  }
  const key = clientKey(workspaceRoot, def.id);
  if (broken.has(key)) {
    return null;
  }
  const existing = clients.get(key);
  if (existing) {
    return existing;
  }
  const pending = inflight.get(key);
  if (pending) {
    return pending;
  }
  const promise = (async () => {
    const client = await createClient(repoRoot, def, workspaceRoot);
    if (client) {
      clients.set(key, client);
    } else {
      broken.add(key);
    }
    return client;
  })().finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
}

/** No-create peek at the live clients for a repo (or all). Honors STAGE_NO_LSP
 *  like getLspClient so the escape hatch silences an already-created client. */
export function activeLspClients(): LspClient[] {
  if (process.env["STAGE_NO_LSP"] === "1") {
    return [];
  }
  return [...clients.values()];
}

/**
 * Tear down clients — one repo's workspace servers on a switch, or all of them
 * (no argument) on teardown/tests. Workspace roots are at or under the repo
 * root, so the repoRoot form matches by path prefix.
 */
export async function destroyLspClients(repoRoot?: string): Promise<void> {
  const matches = (workspaceRoot: string): boolean =>
    repoRoot === undefined ||
    workspaceRoot === repoRoot ||
    workspaceRoot.startsWith(`${repoRoot}${path.sep}`);
  // An in-flight spawn isn't in `clients` yet (it moves there only once its
  // promise resolves). Await each matching one first, or a spawn started just
  // before a repo switch would register its child under the old workspace key
  // AFTER teardown and leak the language-server subprocess for the rest of the
  // session. Awaiting settles it into `clients` (or `broken`); the destroy pass
  // below then reaps it. The key is `workspaceRoot\0serverId`.
  const pending = [...inflight.entries()].filter(([key]) =>
    matches(key.slice(0, key.indexOf("\0"))),
  );
  await Promise.all(pending.map(([, promise]) => promise.catch(() => null)));
  const targets = [...clients.values()].filter((client) => matches(client.workspaceRoot));
  await Promise.all(targets.map((client) => client.destroy().catch(() => {})));
  // A broken key for a torn-down repo is cleared so a later reopen can retry.
  for (const key of broken) {
    if (repoRoot === undefined || key.startsWith(repoRoot)) {
      broken.delete(key);
    }
  }
}
