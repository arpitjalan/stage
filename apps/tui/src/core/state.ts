import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Global (cross-repo) session state — lazygit's state.yml to config.json's
 * user_config.yml. Nothing here is hand-authored: it is what stage remembers
 * between runs, and every field is optional so an absent file is a valid state.
 */
export interface StageState {
  /** Repository roots, most-recently-opened first (the <c-r> switcher). */
  recentRepos?: string[];
  /** `:` shell commands, most-recently-run first, across every repository. */
  shellHistory?: string[];
  /**
   * First run is over: the one-time lazygit import has been considered.
   *
   * Set whether it imported, found nothing, or failed — the point is that it
   * happens ONCE. Without it a user with no lazygit config would pay the probe
   * on every launch, and one with a config they declined would be re-imported.
   */
  onboarded?: boolean;
  /**
   * The stage version whose welcome the user has seen (see onboarding.ts).
   *
   * A VERSION, not a flag, because `onboarded` above cannot answer this: it is
   * set for anyone who simply has no lazygit config, so it marks people shown
   * nothing at all. And the app's own version rather than a counter, because
   * the question it will be asked is "what changed since the last time they
   * were told anything" — which is what a release version answers and a
   * private counter does not.
   *
   * Absent means nothing has ever been shown, which is what every state file
   * written before this field says by omission.
   */
  welcomeVersion?: string;
  /**
   * Epoch ms of the last release check (see updateCheck.ts). State, not
   * config: writing it into the hand-edited config.json would accumulate
   * machine bookkeeping in a file the user owns.
   */
  lastUpdateCheck?: number;
}

/** The two capped MRU lists, by state key. */
type MruKey = "recentRepos" | "shellHistory";

/** Order-of-magnitude match to lazygit's own recent-repos list. */
const RECENT_REPOS_MAX = 20;
/** lazygit's own shell-history cap (state.yml's CustomCommandsHistory). */
const SHELL_HISTORY_MAX = 1000;

export function statePath() {
  // Same resolution as configPath: user data, not cache — a lost recent-repos
  // list is not regenerable from the repo.
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "stage", "state.json");
}

/** Read the state file; missing or malformed files read as empty state. */
export async function readState(): Promise<StageState> {
  const raw = await readRawState();
  const state: StageState = {};
  const recentRepos = readStringList(raw, "recentRepos");
  if (recentRepos.length > 0) {
    state.recentRepos = recentRepos;
  }
  const shellHistory = readStringList(raw, "shellHistory");
  if (shellHistory.length > 0) {
    state.shellHistory = shellHistory;
  }
  if (raw["onboarded"] === true) {
    state.onboarded = true;
  }
  const welcomeVersion = raw["welcomeVersion"];
  if (typeof welcomeVersion === "string" && welcomeVersion !== "") {
    state.welcomeVersion = welcomeVersion;
  }
  const lastUpdateCheck = raw["lastUpdateCheck"];
  if (typeof lastUpdateCheck === "number" && Number.isFinite(lastUpdateCheck)) {
    state.lastUpdateCheck = lastUpdateCheck;
  }
  return state;
}

// Writes are read-modify-write and chain like config.ts's saveChain, so two
// in-flight updates can never build on the same stale read.
//
// Cross-process races are ACCEPTED, not solved: two stage instances booting at
// once can each read-then-write and drop one entry. The window is one
// read→write, a lockfile is not worth it for an MRU list, and lazygit's
// state.yml has the identical race.
let saveChain: Promise<unknown> = Promise.resolve();

/** Queue one merge onto the write chain; `mutate` runs INSIDE the chain. */
function chainStateWrite(
  mutate: (raw: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const next = saveChain.then(async () => {
    const raw = await readRawState();
    const file = statePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Unlike config.json (written on deliberate user action), this file is
    // written on every boot and every repo hop, so a kill mid-write is far
    // likelier — and a truncated file reads as empty, silently eating the
    // whole list. Write beside the target and rename (atomic on POSIX); the
    // pid keeps two stage processes off each other's temp file.
    const temp = `${file}.${process.pid}.tmp`;
    try {
      await Bun.write(temp, `${JSON.stringify(mutate(raw), null, 2)}\n`);
      fs.renameSync(temp, file);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
  });
  // A failed save must not wedge every later one.
  saveChain = next.catch(() => {});
  return next;
}

/**
 * Merge updates into state.json, preserving keys this version doesn't know
 * about (forward compatibility) and creating the file/directory on first save.
 */
export function saveState(updates: Partial<StageState>): Promise<void> {
  return chainStateWrite((raw) => ({ ...raw, ...updates }));
}

/** Wait for every queued state write to land (tests drain this before tearing
 *  down a temp XDG home — a straggler would write into the NEXT test's sandbox
 *  or the real ~/.config). */
export function flushStateWrites(): Promise<unknown> {
  return saveChain;
}

/** Move `root` to the front of the recent list (no duplicate), capped. Best
 *  effort: recording happens on a session mount and must never surface. */
export async function recordRecentRepo(root: string): Promise<void> {
  await promote("recentRepos", root, RECENT_REPOS_MAX);
}

/** Drop `root` from the recent list (the picker prunes an entry it just found
 *  dead). Same best-effort contract as recordRecentRepo. */
export async function forgetRecentRepo(root: string): Promise<void> {
  await drop("recentRepos", root);
}

/** Move `command` to the front of the `:` history (no duplicate), capped. */
export async function recordShellCommand(command: string): Promise<void> {
  // The shell's own `ignorespace` (HISTCONTROL): a command typed with a leading
  // space is run but never recorded. It is the only privacy affordance, and it
  // is one users already have in their fingers — so it must not be second-
  // guessed with heuristics. Living here rather than at the call site keeps
  // "what is not saved" in one place.
  if (command.startsWith(" ") || command.trim() === "") {
    return;
  }
  await promote("shellHistory", command, SHELL_HISTORY_MAX);
}

/** Drop `command` from the `:` history (the recall prompt's ctrl+d — the
 *  recovery path when a secret was typed WITHOUT the leading space). */
export async function forgetShellCommand(command: string): Promise<void> {
  await drop("shellHistory", command);
}

/** Dedup-to-front + cap, shared by both MRU lists. Best effort: neither a repo
 *  hop nor a shell run is worth failing over a read-only config dir. */
async function promote(key: MruKey, value: string, max: number): Promise<void> {
  try {
    await chainStateWrite((raw) => ({
      ...raw,
      [key]: [value, ...readStringList(raw, key).filter((entry) => entry !== value)].slice(0, max),
    }));
  } catch {
    // As above.
  }
}

/** Remove every occurrence of `value` from an MRU list. Same contract. */
async function drop(key: MruKey, value: string): Promise<void> {
  try {
    await chainStateWrite((raw) => ({
      ...raw,
      [key]: readStringList(raw, key).filter((entry) => entry !== value),
    }));
  } catch {
    // As above.
  }
}

function readStringList(raw: Record<string, unknown>, key: MruKey): string[] {
  const value = raw[key];
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

async function readRawState(): Promise<Record<string, unknown>> {
  try {
    const file = Bun.file(statePath());
    if (!(await file.exists())) {
      return {};
    }
    const parsed: unknown = await file.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}
