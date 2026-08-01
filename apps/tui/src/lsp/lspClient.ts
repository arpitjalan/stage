/**
 * The LSP boundary: stage's single door to language servers, cloning the fff
 * availability-is-a-value rule (src/search/fffClient.ts). A missing binary, an
 * unsupported file type, STAGE_NO_LSP=1, or a server that dies — at start or
 * long after it — makes the feature degrade to a notice. Go-to-definition is
 * never a boot dependency, and a dead server is remembered so one failure isn't
 * one per keypress.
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
import { loadConfig, type StageConfig } from "../core/config";
import { languageIdForFile, LSP_SERVERS, type LspServerDef } from "./servers";

export { type LspServerDef };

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

/** A hover payload in any of the three LSP shapes (MarkupContent, a legacy
 *  MarkedString, or an array of either). The boundary passes it through
 *  untouched: turning markdown into display lines is presentation, and
 *  src/lsp must not import src/ui (see src/ui/lib/hoverText.ts). */
export type HoverContents =
  | string
  | { language?: string; value?: string; kind?: string }
  | Array<string | { language?: string; value?: string; kind?: string }>
  | null;

export type HoverResult = { ok: true; contents: HoverContents } | { ok: false; error: string };

/** One diagnostic normalized to a SINGLE new-side line. Line/characters are
 *  0-based; a range spanning lines is clamped to its start line and carries
 *  END_OF_LINE as its end (the render mapping clamps it to the line length). */
export interface LspDiagnostic {
  line: number;
  startChar: number;
  endChar: number;
  /** LSP severity: 1 error, 2 warning, 3 information, 4 hint. All four are
   *  carried; which ones get painted is a UI policy (see useCodeNav). */
  severity: 1 | 2 | 3 | 4;
  message: string;
}

/** endChar for a diagnostic clamped off a multi-line range. */
export const DIAGNOSTIC_END_OF_LINE = Number.MAX_SAFE_INTEGER;

/** One live server connection, keyed by workspace root + server id. */
export interface LspClient {
  readonly def: LspServerDef;
  readonly workspaceRoot: string;
  /** Resolve the definition at a 0-based (line, UTF-16 character) in absPath.
   *  Never rejects: death, timeout, and empty results are values. */
  definition(absPath: string, line: number, character: number): Promise<DefinitionResult>;
  /** The references to the symbol at a 0-based (line, character) — the same flat
   *  Location[] shape as definition. includeDeclaration:false (g already goes to
   *  the decl). Never rejects. */
  references(absPath: string, line: number, character: number): Promise<DefinitionResult>;
  /** The document symbols of absPath (both DocumentSymbol[] and
   *  SymbolInformation[] shapes normalized). Never rejects. */
  documentSymbol(absPath: string): Promise<DocumentSymbolResult>;
  /** The hover payload at a 0-based (line, character). Never rejects. */
  hover(absPath: string, line: number, character: number): Promise<HoverResult>;
  /** didOpen a file on an ALREADY-RUNNING server so its diagnostics start
   *  arriving — never spawns, never reads config. This is what makes squiggles
   *  appear on files you merely visit once a server is warm, while a cold repo
   *  still stays silent until the first navigation keypress (the lazy-spawn
   *  opt-in). */
  openIfActive(absPath: string): Promise<void>;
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

/** Whether argv0 resolves on PATH. PATH is passed EXPLICITLY because bare
 *  Bun.which does not observe a mutated process.env.PATH — it answers from the
 *  PATH the process started with, so a test's setEnv is silently ignored.
 *  Deliberately unmemoized: a cache keyed on PATH cannot see the mutation that
 *  actually happens (installing a binary into a directory already on PATH), and
 *  every probe site is a keypress or a modal open, not a hot loop. */
function onPath(argv0: string): boolean {
  const pathEnv = process.env["PATH"] ?? "";
  return Boolean(Bun.which(argv0, { PATH: pathEnv }));
}

// ── the diagnostics bus ───────────────────────────────────────────────────────
//
// publishDiagnostics arrives UNSOLICITED, ~half a second after didOpen, from a
// client that did not exist when the UI mounted (clients are spawned by the
// first navigation keypress). A per-client subscription would therefore have
// nothing to attach to at effect time and would miss the single push. So the
// bus is module-level and fans in from every client, and a late subscriber gets
// the stored last push per file REPLAYED on subscribe.

/** Handlers registered through onDiagnostics (module-level, client-agnostic). */
const diagnosticHandlers = new Set<(absPath: string, diagnostics: LspDiagnostic[]) => void>();
/** The last push per absolute path (servers re-push whole files: last wins).
 *  The owning client key is recorded so teardown can drop just its entries. */
const diagnosticStore = new Map<string, { key: string; diagnostics: LspDiagnostic[] }>();

// Servers storm during rapid opens; coalesce like the watcher does.
const DIAGNOSTICS_DEBOUNCE_MS = 300;

/**
 * Subscribe to diagnostics from every live (and future) server, replaying the
 * last push already stored for each file so a subscriber that mounts after the
 * push still sees it. Returns an idempotent unsubscribe (the watchRepo
 * contract).
 */
export function onDiagnostics(
  handler: (absPath: string, diagnostics: LspDiagnostic[]) => void,
): () => void {
  diagnosticHandlers.add(handler);
  for (const [absPath, entry] of diagnosticStore) {
    handler(absPath, entry.diagnostics);
  }
  return () => {
    diagnosticHandlers.delete(handler);
  };
}

/** The stored last push for a file (no subscription) — what a view switch reads
 *  so a newly-viewed file shows the squiggles its server already sent. */
export function diagnosticsFor(absPath: string): LspDiagnostic[] {
  return diagnosticStore.get(absPath)?.diagnostics ?? [];
}

/** A raw publishDiagnostics payload normalized to single-line marks. */
function normalizeDiagnostics(raw: unknown): LspDiagnostic[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: LspDiagnostic[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const range = record.range as
      | {
          start?: { line?: number; character?: number };
          end?: { line?: number; character?: number };
        }
      | undefined;
    const start = range?.start;
    if (!start || typeof start.line !== "number") {
      continue;
    }
    const endLine = range?.end?.line;
    const startChar = start.character ?? 0;
    // Multi-line ranges are clamped to the START line, running to end-of-line:
    // the renderer paints one row per line and a wrapping underline would have
    // to be re-derived per row.
    const endChar =
      typeof endLine === "number" && endLine === start.line
        ? (range?.end?.character ?? startChar + 1)
        : DIAGNOSTIC_END_OF_LINE;
    const severityRaw = typeof record.severity === "number" ? record.severity : 1;
    const severity = (severityRaw >= 1 && severityRaw <= 4 ? severityRaw : 1) as 1 | 2 | 3 | 4;
    out.push({
      line: start.line,
      startChar,
      endChar: Math.max(endChar, startChar + 1),
      severity,
      message: typeof record.message === "string" ? record.message : "",
    });
  }
  return out;
}

/** Resolution + config in one answer. A string is a reason the caller turns
 *  into a notice; `disabled` carries the def so the notice can name it. */
export type EffectiveServer =
  | { kind: "ok"; def: LspServerDef }
  | { kind: "disabled"; def: LspServerDef }
  | "no-server"
  | "feature-off"
  | "feature-off-settings";

/**
 * Resolve a file to its config-effective server: pick the candidate (PATH,
 * config and this session's failures all count — see resolveServerForFile),
 * then apply the feature toggles and any command override.
 *
 * Resolution and config are ONE step because resolution needs config: a
 * disabled or command-overridden server changes which candidate is usable, and
 * splitting them would either read config.json twice per keypress or let the
 * per-server map pick a server it had already been told not to use. Read LAZILY
 * — config.json is loaded once at process start and threaded as Session props,
 * so the App never re-reads it and the test harness never calls loadConfig at
 * all; reading here (per the STAGE_NO_LSP precedent) is what lets a test's
 * config file actually reach this module.
 */
export async function resolveEffectiveServer(
  absFilePath: string,
  repoRoot: string,
): Promise<EffectiveServer> {
  const config = await loadConfig();
  // The options-tab "Code nav" toggle owns `codeNav` (kept SEPARATE from `lsp`
  // so a toggle cycle can't clobber a user's per-server map). A distinct value
  // lets the controller word the notice "(settings)" vs. `lsp: false`'s
  // "(lsp: false)".
  if (config.codeNav === false) {
    return "feature-off-settings";
  }
  if (config.lsp === false) {
    return "feature-off";
  }
  const resolved = resolveServerForFile(absFilePath, repoRoot, config.lsp);
  if (!resolved) {
    return "no-server";
  }
  const entry = config.lsp?.[resolved.id];
  // Reached when no candidate was usable AND the preferred one is the disabled
  // one — so the notice can be a half-truth (the fallback may simply not be
  // installed). It still names a server the user did turn off, which is the
  // most actionable thing available without a reason channel.
  if (entry === false) {
    return { kind: "disabled", def: resolved };
  }
  const def =
    entry && entry.command && entry.command.length > 0
      ? { ...resolved, command: entry.command }
      : resolved;
  return { kind: "ok", def };
}

/**
 * Availability of a (config-effective) server, sync. STAGE_NO_LSP is read per
 * call (mid-session toggling must work — the fff precedent). "broken" reports a
 * server that already died this session for some workspace.
 */
export function lspAvailability(def: LspServerDef, workspaceRoot?: string): LspAvailability {
  if (process.env["STAGE_NO_LSP"] === "1") {
    return "disabled (STAGE_NO_LSP)";
  }
  const argv0 = def.command[0] ?? "";
  if (!onPath(argv0)) {
    return { kind: "not found", argv0 };
  }
  // Brokenness is PER WORKSPACE, and callers that can say which one must, now
  // that an ordinary crash marks a key: a monorepo runs one client per package
  // (rootMarkerTiers), so the id-wide fallback below reports a crash in one
  // package as "broken" for every sibling and the controller notices out
  // instead of spawning a server that would work. Without a workspace the
  // fallback stands — every live/broken key for this id is broken — which is
  // exact for the one-workspace case the about tab asks about.
  if (workspaceRoot !== undefined) {
    return broken.has(clientKey(workspaceRoot, def.id)) ? "broken" : "active";
  }
  const anyBroken = [...broken].some((key) => key.endsWith(`\0${def.id}`));
  const anyLive = [...clients.keys()].some((key) => key.endsWith(`\0${def.id}`));
  if (anyBroken && !anyLive) {
    return "broken";
  }
  return "active";
}

/**
 * Every command stage would try for a file this server claims, in preference
 * order. The not-found notice names them ALL: with two candidates per language
 * the first one is an arbitrary thing to recommend, and a reader who has
 * neither installed needs to know both exist rather than be pointed at whichever
 * happens to lead the table. An `exclusive` server answers alone — a deno.json
 * repo must not be told to install tsserver, which would read it wrongly.
 */
export function candidateCommands(def: LspServerDef): string[] {
  if (def.exclusive) {
    return [def.command[0] ?? ""];
  }
  return LSP_SERVERS.filter(
    (server) => !server.exclusive && server.extensions.some((ext) => def.extensions.includes(ext)),
  ).map((server) => server.command[0] ?? "");
}

/**
 * The workspace root for a file. When the server declares rootMarkerTiers, the
 * walk is TIERED: the whole file-dir → repo-root climb runs for tier 1, and only
 * if no dir in the path carries a tier-1 marker does it retry for tier 2, etc.;
 * no tier hits → the repo root. Within a tier the nearest dir wins. This is what
 * lets a per-package tsconfig outrank a nearer bare package.json (a flat
 * nearest-marker list cannot, since the nearer dir's marker always wins first).
 * Without rootMarkerTiers it is the flat rootMarkers walk (rust/go/etc.
 * unchanged). Keeps monorepo packages on their own server instance.
 */
export function resolveWorkspaceRoot(
  def: LspServerDef,
  absFilePath: string,
  repoRoot: string,
): string {
  const stop = path.resolve(repoRoot);
  // One climb for a marker set; the nearest dir carrying any of them, or null.
  const climb = (markers: string[]): string | null => {
    let dir = path.dirname(absFilePath);
    for (;;) {
      for (const marker of markers) {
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
    return null;
  };
  if (def.rootMarkerTiers) {
    for (const tier of def.rootMarkerTiers) {
      const hit = climb(tier);
      if (hit !== null) {
        return hit;
      }
    }
    return repoRoot;
  }
  return climb(def.rootMarkers) ?? repoRoot;
}

/**
 * The server for a file, resolving the ambiguity a plain extension lookup can't
 * (three servers claim the ts-family, two claim .py). Single-candidate
 * extensions skip the walk; otherwise the file's dir → repo root is climbed and
 * the FIRST dir carrying any candidate's marker decides.
 *
 * What that dir decides is only whether an `exclusive` server claimed it. Among
 * the rest, preference is table order and a candidate that cannot actually run
 * is passed over, so a table entry for a server the user has not installed
 * cannot take navigation away from one they have. The pool is every
 * NON-EXCLUSIVE candidate for the extension, not just the ones whose own marker
 * hit: ty declares `ty.toml` on top of python's markers, so a dir carrying only
 * `ty.toml` matches ty alone, and a matched-only pool would strand a
 * pyright-user with no fallback.
 */
export function resolveServerForFile(
  absFilePath: string,
  repoRoot: string,
  lsp?: StageConfig["lsp"],
): LspServerDef | null {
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
  // `lsp: false` is the whole feature off, NOT per-server information: ignored
  // here so the caller still receives a def to word its feature-off notice from.
  const perServer = lsp === false ? undefined : lsp;
  const usable = (candidate: LspServerDef): boolean => {
    const entry = perServer?.[candidate.id];
    if (entry === false) {
      return false;
    }
    // The override's argv0, not the built-in one — a user who points
    // lsp.<id>.command at a custom binary must not read as "not installed".
    if (!onPath(entry?.command?.[0] ?? candidate.command[0] ?? "")) {
      return false;
    }
    return !broken.has(
      clientKey(resolveWorkspaceRoot(candidate, absFilePath, repoRoot), candidate.id),
    );
  };
  // Preferred-but-unusable still wins over nothing: the caller's "not found" /
  // "disabled" notice must name a server the repo asked for. When nothing can
  // run, a candidate the user did NOT switch off is the more useful thing to
  // name — otherwise turning off the leading server on a machine that has
  // neither reports "disabled for tsgo", which blames the config for a missing
  // install. "disabled" is then reserved for when every candidate is off.
  const pool = candidates.filter((candidate) => !candidate.exclusive);
  const fromPool = (): LspServerDef | null =>
    pool.find(usable) ??
    pool.find((candidate) => perServer?.[candidate.id] !== false) ??
    pool[0] ??
    null;
  let dir = path.dirname(absFilePath);
  const stop = path.resolve(repoRoot);
  for (;;) {
    // An exclusive marker (deno.json) means this server and nothing else, even
    // when its binary is missing. Directories are NOT partitioned by marker
    // family — a Deno project with npm interop carries deno.json beside
    // package.json — so this is checked before any usability tiebreak, or a
    // missing deno would hand that project to tsserver, which resolves its URL
    // imports and globals wrongly.
    const claimed = candidates.find(
      (candidate) =>
        candidate.exclusive &&
        candidate.rootMarkers.some((marker) => fs.existsSync(path.join(dir, marker))),
    );
    if (claimed) {
      return claimed;
    }
    if (
      candidates.some((candidate) =>
        candidate.rootMarkers.some((marker) => fs.existsSync(path.join(dir, marker))),
      )
    ) {
      return fromPool();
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
  return fromPool();
}

/**
 * A synchronous PATH probe of every server's argv0 for the about-tab diagnostic
 * row — binaries only, no spawning and no config read (the toggle row reports
 * config; this row reports what is installed). e.g. "2/18 on PATH — typescript,
 * go", "0/18 on PATH", or the STAGE_NO_LSP escape hatch.
 *
 * An inventory, NOT an attribution: `lsp` flips which of two same-extension
 * servers wins per repo, so a PATH-only row cannot name the winner without
 * being wrong for whoever configured one. The COUNT leads because the about row
 * clamps its value column — a trailing count is the first thing cut.
 */
export function lspAvailabilitySummary(): string {
  if (process.env["STAGE_NO_LSP"] === "1") {
    return "disabled (STAGE_NO_LSP)";
  }
  const installed = LSP_SERVERS.filter((server) => onPath(server.command[0] ?? ""));
  const total = LSP_SERVERS.length;
  if (installed.length === 0) {
    return `0/${total} on PATH`;
  }
  return `${installed.length}/${total} on PATH — ${installed.map((server) => server.id).join(", ")}`;
}

/** Answer server→client requests an unanswering client would hang the server
 *  on, route publishDiagnostics, and swallow every other notification
 *  (probe-verified list). Registration order against the catch-all is
 *  irrelevant: vscode-jsonrpc prefers a specific handler and only falls back to
 *  the star handler. */
function wireServerStubs(
  connection: MessageConnection,
  workspaceRoot: string,
  onPublishDiagnostics: (uri: string, raw: unknown) => void,
): void {
  const folderUri = pathToFileURL(workspaceRoot).toString();
  connection.onNotification(
    "textDocument/publishDiagnostics",
    (params: { uri?: string; diagnostics?: unknown }) => {
      if (typeof params?.uri === "string") {
        onPublishDiagnostics(params.uri, params.diagnostics);
      }
    },
  );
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
  if (!onPath(def.command[0] ?? "")) {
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
  // Debounced diagnostics fan-out, cancelled on teardown: a push received a
  // moment before destroy()/die() must not fire after connection.dispose() —
  // in a test that is a setState on a torn-down tree plus a stray timer.
  const key = clientKey(workspaceRoot, def.id);
  let diagnosticsTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingDiagnosticPaths = new Set<string>();
  const cancelDiagnostics = () => {
    if (diagnosticsTimer) {
      clearTimeout(diagnosticsTimer);
      diagnosticsTimer = null;
    }
    pendingDiagnosticPaths.clear();
  };
  // Purge this client's stored diagnostics and TELL subscribers they are gone:
  // a crashed or torn-down server's squiggles must not stay painted (and must
  // not be replayed to a later subscriber). Both teardown paths use it.
  const dropDiagnostics = () => {
    cancelDiagnostics();
    for (const [absPath, entry] of diagnosticStore) {
      if (entry.key !== key) {
        continue;
      }
      diagnosticStore.delete(absPath);
      for (const handler of diagnosticHandlers) {
        handler(absPath, []);
      }
    }
  };
  // Set by destroy() before it disposes/kills, so the exit and close events its
  // own teardown raises are not read as a crash. Load-bearing for a server that
  // ignores shutdown/exit and is only reaped by child.kill(): that exit lands
  // after destroyLspClients has already swept `broken`, so without the flag the
  // key stays poisoned and the next open of that repo has no server. A server
  // that honours the exit notification dies inside destroy()'s own awaits, ahead
  // of the sweep — which is why the shipped test cannot tell the two apart.
  let destroying = false;
  const die = () => {
    // ONE SHOT. die is wired to four channels (child error/exit, connection
    // close/error) and they fire in combination. Idempotence is not cosmetic:
    // this closure captures `key`, not the client, so a SECOND firing long after
    // this client lost the key would evict whatever holds it now. A stray
    // unframed byte on stdout raises onError alone with the process still
    // healthy, which is exactly how a client can be evicted, replaced, and then
    // hit by its predecessor's exit event.
    if (!alive) {
      return;
    }
    alive = false;
    dropDiagnostics();
    signalDeath();
    if (destroying) {
      return;
    }
    // A server that started cleanly and then died is remembered exactly like one
    // that never started. Evicting it is what stops getLspClient handing out a
    // corpse that answers every request "server unavailable" for the rest of the
    // session; marking it broken is what stops the next keypress respawning a
    // crasher, and what lets resolveServerForFile hand the file to another
    // candidate. Both were missing: `broken` only ever recorded failed STARTS.
    clients.delete(key);
    broken.add(key);
    // Evicting means destroyLspClients can no longer reap this child — it walks
    // `clients`. The connection channels can fire with the PROCESS still alive,
    // so without this the repo switch that used to kill the server now leaves it
    // running against the old worktree for the rest of the session.
    try {
      child.kill();
    } catch {
      // already dead — the ordinary case, since most deaths are the exit event
    }
  };
  child.on("error", die);
  child.on("exit", die);

  const connection = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  );
  connection.onClose(die);
  connection.onError(die);
  wireServerStubs(connection, workspaceRoot, (uri, raw) => {
    let absPath: string;
    try {
      absPath = fileURLToPath(uri);
    } catch {
      return;
    }
    // Store immediately (a replay-on-subscribe must never serve stale marks),
    // notify on the debounce.
    diagnosticStore.set(absPath, { key, diagnostics: normalizeDiagnostics(raw) });
    pendingDiagnosticPaths.add(absPath);
    if (diagnosticsTimer) {
      return;
    }
    diagnosticsTimer = setTimeout(() => {
      diagnosticsTimer = null;
      const paths = [...pendingDiagnosticPaths];
      pendingDiagnosticPaths.clear();
      if (!alive) {
        return;
      }
      for (const target of paths) {
        const entry = diagnosticStore.get(target);
        for (const handler of diagnosticHandlers) {
          handler(target, entry?.diagnostics ?? []);
        }
      }
    }, DIAGNOSTICS_DEBOUNCE_MS);
  });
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
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          hover: { contentFormat: ["plaintext", "markdown"] },
          publishDiagnostics: {},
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

  // Tracks each open document's synced version and the exact text the server
  // was last told about. Without the text, a file edited on disk after didOpen
  // would keep the server pinned to the version-1 content: stage disables the
  // server's own file watcher, so the only way its diagnostics realign with the
  // new lines is a didChange carrying the fresh full text.
  const opened = new Map<string, { version: number; text: string }>();
  const ensureOpen = async (absPath: string): Promise<void> => {
    const uri = pathToFileURL(absPath).toString();
    let text: string;
    try {
      text = fs.readFileSync(absPath, "utf8");
    } catch {
      text = "";
    }
    const existing = opened.get(uri);
    if (existing) {
      // Unchanged since the last sync: nothing to tell the server.
      if (existing.text === text) {
        return;
      }
      // The file changed on disk. Push the whole new text (full-document sync)
      // so stale marks clear and live ones land on the shifted lines, instead
      // of the version-1 diagnostics drifting onto content that has moved.
      const version = existing.version + 1;
      opened.set(uri, { version, text });
      await connection.sendNotification("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
      return;
    }
    // First open. Set the map entry BEFORE the await so two concurrent opens of
    // the same not-yet-open file can't both emit a didOpen (the sync section up
    // to here runs atomically; readFileSync is synchronous).
    opened.set(uri, { version: 1, text });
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
    async references(absPath, line, character) {
      if (!alive) {
        return { ok: false, error: "server unavailable" };
      }
      try {
        await ensureOpen(absPath);
      } catch {
        return { ok: false, error: "server unavailable" };
      }
      const uri = pathToFileURL(absPath).toString();
      const request = connection.sendRequest("textDocument/references", {
        textDocument: { uri },
        position: { line, character },
        // g already jumps to the declaration; references lists the USAGES.
        context: { includeDeclaration: false },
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
    async hover(absPath, line, character) {
      if (!alive) {
        return { ok: false, error: "server unavailable" };
      }
      try {
        await ensureOpen(absPath);
      } catch {
        return { ok: false, error: "server unavailable" };
      }
      const uri = pathToFileURL(absPath).toString();
      const request = connection.sendRequest("textDocument/hover", {
        textDocument: { uri },
        position: { line, character },
      });
      const requestTimeout = timeout(requestTimeoutMs());
      try {
        const raw = await Promise.race([request, requestTimeout.promise]);
        const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<
          string,
          unknown
        >;
        return { ok: true, contents: (record.contents ?? null) as HoverContents };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "server unavailable" };
      } finally {
        requestTimeout.cancel();
      }
    },
    async openIfActive(absPath) {
      if (!alive) {
        return;
      }
      try {
        await ensureOpen(absPath);
      } catch {
        // A didOpen that fails just means no diagnostics — never a notice.
      }
    },
    async destroy() {
      destroying = true;
      dropDiagnostics();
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
    // The broken re-check is not redundant: createClient can hand back a client
    // that died inside its own last await (the `initialized` write), and die()
    // has already marked the key. Registering it anyway would strand the pair —
    // getLspClient checks broken first and returns null forever, while
    // activeClientForFile keeps finding the corpse in `clients`.
    if (client && !broken.has(key)) {
      clients.set(key, client);
    } else {
      broken.add(key);
    }
    return broken.has(key) ? null : client;
  })().finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
}

/**
 * The ALREADY-RUNNING client that owns a file, or null. No spawn, no config
 * read, no await — this is the diagnostics opt-in's middle path: visiting a
 * file on a warm server opens it (squiggles appear), while a cold repo stays
 * silent until the first navigation keypress spawns something.
 */
export function activeClientForFile(absFilePath: string, repoRoot: string): LspClient | null {
  if (process.env["STAGE_NO_LSP"] === "1") {
    return null;
  }
  // No server has ever spawned this session: skip the marker/root resolution
  // walks (each a chain of fs.existsSync stats). This is the common case — a
  // repo with no language server pays nothing per file selection, which the
  // (unconditional) resolution below would otherwise charge on every j/k.
  if (clients.size === 0) {
    return null;
  }
  // Every candidate for the extension is tried, NOT the resolved preference:
  // resolution now depends on config, and this path deliberately reads none, so
  // asking it which server "should" own the file would look up typescript while
  // an opted-into tsgo holds the live client — silently ending diagnostics for
  // exactly the users who configured the non-default. A live client for this
  // file's workspace is the answer regardless of which candidate it is; the
  // command override never changes def.id, so the key stays correct.
  const lower = absFilePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) {
    return null;
  }
  const ext = lower.slice(dot);
  for (const candidate of LSP_SERVERS) {
    if (!candidate.extensions.includes(ext)) {
      continue;
    }
    const client = clients.get(
      clientKey(resolveWorkspaceRoot(candidate, absFilePath, repoRoot), candidate.id),
    );
    if (client) {
      return client;
    }
  }
  return null;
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
