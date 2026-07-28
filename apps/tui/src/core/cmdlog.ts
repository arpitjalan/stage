import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The command log: what stage actually ran, shown to the user (lazygit's
 * command log panel). The rule is lazygit's: user ACTIONS log, refresh
 * traffic never does. Stage gets that rule almost for free — every repo
 * write already flows through the mutation queue (mutations.ts), so
 * `enqueue` wraps its task in `runLogged` and gitRunner logs any command
 * spawned inside that context. That includes reads a mutation performs as
 * part of its work (a `config --get` before a tag, a `rev-parse` before an
 * amend) — deliberately: they ran because of the action, and hiding them
 * would make the log a curated story rather than a record. Refresh reads
 * bypass the queue, so they never enter the context, even when they run
 * concurrently with a mutation — which is why this is an AsyncLocalStorage
 * and not a boolean: a flag would mislabel interleaved reads.
 */

export interface CmdLogEntry {
  /** Monotonic append id — a stable render key across ring-buffer shifts. */
  id: number;
  /** "action" = the user-level label ("staging src/app.ts"); "command" = one command line. */
  kind: "action" | "command";
  text: string;
}

const loggingContext = new AsyncLocalStorage<true>();

/** Run `operation` with command logging on: gitRunner logs every spawn inside. */
export function runLogged<T>(operation: () => Promise<T>): Promise<T> {
  return loggingContext.run(true, operation);
}

/** True while inside a runLogged context (i.e. inside a mutation). */
export function isLogging(): boolean {
  return loggingContext.getStore() === true;
}

// A ring buffer, not an unbounded array: a long session mutates thousands of
// times and the log is a glance surface, not an audit trail.
const MAX_ENTRIES = 500;
let entries: CmdLogEntry[] = [];
// Bumped on every append; useSyncExternalStore snapshots on it.
let version = 0;
const listeners = new Set<() => void>();

function append(kind: CmdLogEntry["kind"], text: string) {
  version += 1;
  // The strip renders rows single-line; a multi-line custom command must not
  // break the row stream (same policy as src/lib's single-line rule).
  entries.push({ id: version, kind, text: text.replaceAll(/\r?\n/g, " ⏎ ") });
  if (entries.length > MAX_ENTRIES) {
    entries = entries.slice(entries.length - MAX_ENTRIES);
  }
  for (const listener of listeners) {
    // logCommand sits synchronously in front of every logged spawn: a
    // throwing subscriber must degrade to a missed repaint, never abort the
    // git command it was narrating.
    try {
      listener();
    } catch {
      // Display-side failure only; the entry is already recorded.
    }
  }
}

/** Log a user-level action label; subsequent commands group under it. */
export function logAction(label: string) {
  append("action", label);
}

/**
 * The newest action label, or null before any action ran. The stall watchdog
 * names the blocked operation with it, which only works because every write is
 * issued IMMEDIATELY after its own logAction — App's runAction covers most of
 * them, and the writes that bypass it (the commit and push controllers, the
 * staging editor's apply/discard) log their own. A write that forgets would be
 * NAMED after the previous action; that is the standard this must hold to, not
 * a cosmetic one.
 */
export function lastActionLabel(): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]!.kind === "action") {
      return entries[index]!.text;
    }
  }
  return null;
}

/** Log one command line (already display-formatted). */
export function logCommand(text: string) {
  append("command", text);
}

/**
 * Display form of an argv: single-quote only the args that need it, so the
 * common case reads exactly like what you'd type. Display-only — nothing ever
 * executes this string.
 */
export function formatCommandLine(argv: string[]): string {
  return argv
    .map((arg) =>
      arg === "" || /[^\w@%+=:,./-]/.test(arg) ? `'${arg.replaceAll("'", "'\\''")}'` : arg,
    )
    .join(" ");
}

/** Current entries. Renderers snapshot on getVersion(), not array identity —
 *  appends mutate in place until the ring cap forces a copy. */
export function getEntries(): readonly CmdLogEntry[] {
  return entries;
}

export function getVersion(): number {
  return version;
}

/** Subscribe to appends; returns the unsubscribe (useSyncExternalStore shape). */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test seam: empty the buffer so assertions see only their own entries. */
export function clearEntries() {
  entries = [];
  version += 1;
  for (const listener of listeners) {
    listener();
  }
}
