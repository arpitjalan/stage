/**
 * The live-grep worker thread. searchGrep is a SYNCHRONOUS bun:ffi call into
 * the Rust engine (7–161ms per call, budget-bounded); on the render thread it
 * stalls the UI once per keystroke on a match-heavy query. So grep runs HERE,
 * off the main JS thread, and posts results back — the file palette (~1ms) stays
 * main-thread and is untouched. This worker owns its OWN FileFinder for `root`
 * (a second index for the same tree), so the process carries two engines while
 * grep is in use.
 *
 * Boundary (same rule as src/search generally, applied to worker code): this
 * module imports NOTHING of stage's — only @ff-labs/fff-bun. The protocol types
 * are defined here and imported by the main-thread client, never the reverse.
 *
 * THE PANIC CAP LIVES ON THE MAIN THREAD. A needle over ~5459 UTF-8 bytes panics
 * the native matcher, and a Rust panic aborts the WHOLE process — and a Bun
 * Worker is an in-process thread, so a panic here kills stage just the same,
 * uncatchably. The main thread refuses over-cap queries BEFORE posting them
 * (MAX_SEARCH_QUERY_LENGTH in fffClient.ts); this worker trusts that guard and
 * deliberately does not re-implement it (a second copy of the cap would be a
 * duplicated source of truth, not extra safety — nothing over-cap ever arrives).
 */
import { FileFinder } from "@ff-labs/fff-bun";

/** Raw match data as it leaves the engine — byte-offset ranges, NOT yet mapped
 *  to JS chars. The main thread owns that conversion (byteRangesToCharRanges),
 *  keeping the worker free of stage's helpers. Structured-clone-safe. */
export interface RawGrepMatch {
  relativePath: string;
  lineNumber: number;
  lineContent: string;
  matchRanges: [number, number][];
}

export type RawGrepOutcome = { ok: true; matches: RawGrepMatch[] } | { ok: false; error: string };

export type GrepWorkerRequest =
  | { kind: "init"; root: string }
  | { kind: "grep"; id: number; query: string; maxResults: number }
  | { kind: "reindex"; id: number };

export type GrepWorkerResponse =
  | { kind: "grep"; id: number; outcome: RawGrepOutcome }
  | { kind: "reindex"; id: number; ok: boolean };

// Grep tuning mirrors fffClient.searchGrep — the worker is a second copy of the
// same call, so its knobs must match the main-thread fallback exactly.
const GREP_TIME_BUDGET_MS = 150;
const SCAN_TIMEOUT_MS = 30_000;
// reindex() restarts the scan but returns before the native progress flags flip;
// wait (bounded) for the scan to actually start, then for the index to be READY
// (scan + content warmup), so grep answers reflect the fresh contents. Mirrors
// the same dance in fffClient.reindex.
const REINDEX_START_TIMEOUT_MS = 300;
const REINDEX_START_POLL_MS = 10;

let finder: FileFinder | null = null;
let root = "";
// The initial cold scan runs in the background after create(). Content grep
// answers from the WARMUP index, so a grep issued before the scan+warmup lands
// would falsely return zero hits — and unlike the main thread there is no
// scanVersion here to re-derive later. So the first grep AWAITS this gate (in the
// worker, off the render thread — the UI never blocks). Once resolved it stays
// resolved, so every later grep is immediate. reindex() has its own readiness
// wait, so this gate is only about the very first cold scan.
let indexReady: Promise<unknown> = Promise.resolve();

function initFinder(basePath: string): void {
  root = basePath;
  try {
    const created = FileFinder.create({
      basePath,
      // The one-watcher rule holds here too: the main thread drives reindex via
      // messages; the worker's own watcher stays off. No frecencyDbPath — grep
      // needs no frecency ranking, and a second writer on the palette's SQLite
      // db would only invite lock contention.
      disableWatch: true,
    });
    finder = created.ok ? created.value : null;
    if (finder) {
      indexReady = finder.waitForIndexReady(SCAN_TIMEOUT_MS).catch(() => undefined);
    }
  } catch {
    // A missing/unloadable dylib THROWS through create — degrade to null; every
    // grep then answers with an error outcome, same as a dead worker.
    finder = null;
  }
}

function runGrep(query: string, maxResults: number): RawGrepOutcome {
  if (!finder) {
    return { ok: false, error: "grep engine unavailable" };
  }
  try {
    const result = finder.grep(query, {
      mode: "plain",
      smartCase: true,
      pageSize: maxResults,
      maxMatchesPerFile: 5,
      timeBudgetMs: GREP_TIME_BUDGET_MS,
    });
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    return {
      ok: true,
      matches: result.value.items.map((match) => ({
        relativePath: match.relativePath,
        lineNumber: match.lineNumber,
        lineContent: match.lineContent,
        matchRanges: match.matchRanges,
      })),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function runReindex(): Promise<boolean> {
  if (!finder) {
    return false;
  }
  try {
    const restarted = finder.reindex(root);
    if (!restarted.ok) {
      return false;
    }
    const startDeadline = Date.now() + REINDEX_START_TIMEOUT_MS;
    while (!finder.isScanning() && Date.now() < startDeadline) {
      await new Promise((resolve) => setTimeout(resolve, REINDEX_START_POLL_MS));
    }
    const ready = await finder.waitForIndexReady(SCAN_TIMEOUT_MS);
    return ready.ok && ready.value;
  } catch {
    return false;
  }
}

// Minimal typed view of the worker global — avoids pulling the whole webworker
// lib in for two members.
declare const self: {
  onmessage: ((event: { data: GrepWorkerRequest }) => void) | null;
  postMessage: (message: GrepWorkerResponse) => void;
};

self.onmessage = (event) => {
  const message = event.data;
  switch (message.kind) {
    case "init":
      initFinder(message.root);
      return;
    case "grep": {
      const { id, query, maxResults } = message;
      // Gate on the cold-scan readiness (resolved instantly after the first time)
      // so a grep never answers from a half-built index.
      void indexReady.then(() => {
        self.postMessage({ kind: "grep", id, outcome: runGrep(query, maxResults) });
      });
      return;
    }
    case "reindex":
      void runReindex().then((ok) => self.postMessage({ kind: "reindex", id: message.id, ok }));
      return;
  }
};
