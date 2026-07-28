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
}

/** Order-of-magnitude match to lazygit's own recent-repos list. */
const RECENT_REPOS_MAX = 20;

export function statePath() {
  // Same resolution as configPath: user data, not cache — a lost recent-repos
  // list is not regenerable from the repo.
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "stage", "state.json");
}

/** Read the state file; missing or malformed files read as empty state. */
export async function readState(): Promise<StageState> {
  const raw = await readRawState();
  const recentRepos = readRecentRepos(raw);
  return recentRepos.length > 0 ? { recentRepos } : {};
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
  try {
    await chainStateWrite((raw) => ({
      ...raw,
      recentRepos: [root, ...readRecentRepos(raw).filter((entry) => entry !== root)].slice(
        0,
        RECENT_REPOS_MAX,
      ),
    }));
  } catch {
    // A repo hop is not worth an error surface.
  }
}

/** Drop `root` from the recent list (the picker prunes an entry it just found
 *  dead). Same best-effort contract as recordRecentRepo. */
export async function forgetRecentRepo(root: string): Promise<void> {
  try {
    await chainStateWrite((raw) => ({
      ...raw,
      recentRepos: readRecentRepos(raw).filter((entry) => entry !== root),
    }));
  } catch {
    // As above.
  }
}

function readRecentRepos(raw: Record<string, unknown>): string[] {
  return Array.isArray(raw.recentRepos)
    ? raw.recentRepos.filter((entry): entry is string => typeof entry === "string")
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
