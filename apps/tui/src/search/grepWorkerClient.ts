/**
 * The main-thread handle to the live-grep worker (grepWorker.ts). Owns the Bun
 * Worker, matches replies to requests by id, and — crucially — turns worker
 * DEATH into a value: a crash/exit (or our own terminate) settles every pending
 * promise with a degraded outcome and makes all future calls degrade too, never
 * rejecting and never hanging. That mirrors fff's availability-is-a-value rule:
 * a dead grep worker reads exactly like a missing dylib.
 *
 * A Bun Worker is an in-process thread. The query cap that guards the native
 * matcher's process-aborting panic is enforced on the MAIN THREAD before
 * grep() is ever reached (see fffClient.searchGrepAsync / MAX_SEARCH_QUERY_LENGTH)
 * — this handle only shuttles already-validated queries across.
 */
import type { GrepWorkerRequest, GrepWorkerResponse, RawGrepOutcome } from "./grepWorker";
import { MAX_SEARCH_QUERY_LENGTH } from "./queryCap";

export type { RawGrepMatch, RawGrepOutcome } from "./grepWorker";

export interface GrepWorkerHandle {
  /** Always resolves — a dead/failed worker yields { ok: false }, never a
   *  rejection (an unhandled rejection off the render path is a silent bug). */
  grep(query: string, maxResults: number): Promise<RawGrepOutcome>;
  /** Re-walk the worker's index; resolves true once the rescan has LANDED,
   *  false on any hiccup or a dead worker. Never rejects. */
  reindex(): Promise<boolean>;
  terminate(): void;
}

const DEAD_OUTCOME: RawGrepOutcome = { ok: false, error: "grep worker unavailable" };

/**
 * Resolve the worker entry URL for BOTH the standalone binary and dev — Bun
 * gives them different shapes, and a single relative specifier can't span both.
 *
 * `bun build --compile` (Bun 1.3.x) does NOT auto-embed workers spawned via
 * `new URL(...)`; grepWorker.ts is therefore an explicit build entrypoint (see
 * package.json). Bun embeds each entrypoint at its path relative to the
 * entrypoints' COMMON BASE — here src/ (main.tsx lives there), so the worker
 * lands at `<bunfs>/root/search/grepWorker.js`. But every bundled module's
 * `import.meta.url` collapses to the executable root (`<bunfs>/root/<bin>`), so
 * from here the worker is at `./search/grepWorker.js`.
 *
 * Under `bun run`/`bun test` there is no bundle: `import.meta.url` is THIS file
 * (src/search/), the worker is the sibling `./grepWorker.js` (Bun's dev resolver
 * maps the `.js` specifier onto the `.ts` source), and the src/ common-base
 * flattening never happens.
 *
 * The `$bunfs` marker in `import.meta.url` is the reliable tell for a compiled
 * run. If grepWorker.ts ever moves relative to src/, the compiled branch's
 * "search/" segment must move with it (a runtime worker-death degrade, caught by
 * the compiled-binary grep check, not the type checker).
 */
function grepWorkerUrl(): URL {
  return import.meta.url.includes("$bunfs")
    ? new URL("./search/grepWorker.js", import.meta.url)
    : new URL("./grepWorker.js", import.meta.url);
}

/** Create a worker for `root`, or null if the Worker constructor throws (an
 *  unsupported platform / bundling gap) — the same null degrade as a missing
 *  engine. The worker builds its own FileFinder off an init message. */
export function createGrepWorker(root: string): GrepWorkerHandle | null {
  let worker: Worker;
  try {
    worker = new Worker(grepWorkerUrl(), { type: "module" });
  } catch {
    return null;
  }

  let dead = false;
  let nextId = 1;
  const pendingGrep = new Map<number, (outcome: RawGrepOutcome) => void>();
  const pendingReindex = new Map<number, (ok: boolean) => void>();

  // Idempotent: Bun fires "close" even for our OWN terminate(), so die() runs
  // twice on a clean shutdown — the guard makes the second run a no-op.
  const die = (): void => {
    if (dead) {
      return;
    }
    dead = true;
    for (const resolve of pendingGrep.values()) {
      resolve(DEAD_OUTCOME);
    }
    for (const resolve of pendingReindex.values()) {
      resolve(false);
    }
    pendingGrep.clear();
    pendingReindex.clear();
    try {
      worker.terminate();
    } catch {
      // Already gone; teardown must not throw.
    }
  };

  worker.onmessage = (event: MessageEvent<GrepWorkerResponse>) => {
    const message = event.data;
    if (message.kind === "grep") {
      const resolve = pendingGrep.get(message.id);
      if (resolve) {
        pendingGrep.delete(message.id);
        resolve(message.outcome);
      }
    } else {
      const resolve = pendingReindex.get(message.id);
      if (resolve) {
        pendingReindex.delete(message.id);
        resolve(message.ok);
      }
    }
  };
  // Death detection: an uncaught error in the worker fires "error"; a thread
  // exit (crash, process.exit, or terminate) fires "close". Either settles
  // everything pending and flips the handle to permanent-degrade.
  worker.onerror = () => die();
  worker.onmessageerror = () => die();
  worker.addEventListener("close", () => die());

  const post = (message: GrepWorkerRequest): boolean => {
    try {
      worker.postMessage(message);
      return true;
    } catch {
      die();
      return false;
    }
  };

  post({ kind: "init", root });

  return {
    grep(query, maxResults) {
      // Structural cap at THIS doorway too, not just searchGrepAsync's: this
      // is an exported handle, and an over-cap needle reaching the worker's
      // FFI aborts the whole process (queryCap.ts). Convention is not a guard.
      if (query.length > MAX_SEARCH_QUERY_LENGTH) {
        return Promise.resolve({ ok: false, error: "query too long" } as RawGrepOutcome);
      }
      if (dead) {
        return Promise.resolve(DEAD_OUTCOME);
      }
      const id = nextId++;
      return new Promise((resolve) => {
        pendingGrep.set(id, resolve);
        if (!post({ kind: "grep", id, query, maxResults })) {
          pendingGrep.delete(id);
          resolve(DEAD_OUTCOME);
        }
      });
    },
    reindex() {
      if (dead) {
        return Promise.resolve(false);
      }
      const id = nextId++;
      return new Promise((resolve) => {
        pendingReindex.set(id, resolve);
        if (!post({ kind: "reindex", id })) {
          pendingReindex.delete(id);
          resolve(false);
        }
      });
    },
    terminate() {
      die();
    },
  };
}
