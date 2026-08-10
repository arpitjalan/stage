import { readState, saveState } from "./core/state";
import { installOwner, ownerGuidance } from "./update";
import { VERSION } from "./version";

const DEFAULT_MANIFEST_URL = "https://stagetui.com/latest.json";
/** A release manifest is small. Anything larger is not one, and a body of
 *  unbounded size is not something to hand to JSON.parse. */
const MANIFEST_MAX_BYTES = 64 * 1024;

/** A floor, not a schedule: the check runs on the first launch after the
 *  interval lapses, never on a timer of its own. One day where lazygit's
 *  `update.days` defaults to 14 — this same floor paces the NOTICE too, since
 *  a launch that does not check cannot report, and a TUI is launched many
 *  times a day. At 14 a release could sit unmentioned for two weeks; per
 *  launch it would renag someone who already chose to defer. */
export const UPDATE_CHECK_DAYS = 1;

const DAY_MS = 86_400_000;

/** Three ints, no dependency (see the deps convention). Returns >0 when `a` is
 *  newer, <0 when older, 0 when equal or when either side is unparseable — an
 *  unreadable tag must never read as "newer" and pester the user forever. */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string): [number, number, number] | null => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) {
    return 0;
  }
  for (let index = 0; index < 3; index += 1) {
    if (left[index]! !== right[index]!) {
      return left[index]! - right[index]! > 0 ? 1 : -1;
    }
  }
  return 0;
}

/** True for a `bun start` / `bun test` run rather than a shipped binary. A
 *  compiled binary reports import.meta.dir as the virtual "/$bunfs/root"
 *  (probed on bun 1.3.14; Windows uses a "~BUN" root); a dev run reports the
 *  real source directory. version.ts resolves 0.1.0 in BOTH, so the version
 *  string cannot tell them apart — a dev run must never check, and must never
 *  offer `stage update` over a binary it did not install. */
export function isPackagedBuild(dir: string = import.meta.dir): boolean {
  return dir.includes("$bunfs") || dir.includes("~BUN");
}

/**
 * The newest published tag, from the release manifest — the same document
 * install.sh reads, so an install and an update cannot disagree about which
 * version is current.
 *
 * NO FALLBACK, deliberately. A missed check is a non-event here: no notice, no
 * error, and no timestamp written, so the next launch simply tries again. The
 * installer keeps a fallback because a failed install is fatal; this one would
 * buy a day's earlier notice in a rare failure and cost a second path forever.
 */
export async function fetchLatestTag(): Promise<string | null> {
  const url = process.env["STAGE_MANIFEST_URL"] || DEFAULT_MANIFEST_URL;
  try {
    const response = await fetch(url);
    if (!response.ok) {
      return null;
    }
    const body = await response.text();
    if (body.length > MANIFEST_MAX_BYTES) {
      return null;
    }
    const parsed: unknown = JSON.parse(body);
    const tag =
      typeof parsed === "object" && parsed !== null && "tag" in parsed
        ? (parsed as { tag: unknown }).tag
        : null;
    // Shape-checked before it reaches compareVersions or any message: the
    // manifest is remote input from a host that could be wrong or hostile.
    return typeof tag === "string" && /^v[0-9]/.test(tag) ? tag : null;
  } catch {
    // Offline, DNS, a truncated body, malformed JSON — all the same non-event.
    return null;
  }
}

export interface UpdateAvailable {
  /** The published tag, as GitHub spells it (v-prefixed). */
  tag: string;
  /** What the user should run — `stage update`, or the owning package
   *  manager's command when a keg/node_modules bin owns this binary. */
  command: string;
}

export interface CheckOptions {
  now?: number;
  packaged?: boolean;
  execPath?: string;
  currentVersion?: string;
  fetchTag?: () => Promise<string | null>;
  days?: number;
}

/**
 * One throttled check. Returns null — QUIETLY — for every uninteresting case:
 * a dev run, a check inside the interval, no network, no releases, or a tag
 * that is not newer than this build. Offline is normal (the same rule
 * auto-fetch follows), so nothing here reports failure to the user.
 *
 * The timestamp is written whenever the network was actually consulted,
 * including when the answer was "up to date" — otherwise a repo with no
 * releases would re-check on every single launch.
 */
export async function checkForUpdate(options: CheckOptions = {}): Promise<UpdateAvailable | null> {
  const packaged = options.packaged ?? isPackagedBuild();
  if (!packaged) {
    return null;
  }
  const now = options.now ?? Date.now();
  const days = options.days ?? UPDATE_CHECK_DAYS;
  const state = await readState();
  const last = state.lastUpdateCheck;
  // A clock that jumped backwards (now < last) reads as "due", not as a
  // throttle lasting until the clock catches up.
  if (typeof last === "number" && now >= last && now - last < days * DAY_MS) {
    return null;
  }

  const tag = await (options.fetchTag ?? fetchLatestTag)();
  if (tag === null) {
    // No timestamp written: a failed lookup is not a check, and throttling on
    // it would hide a release for two weeks because the user was on a plane.
    return null;
  }
  // saveState merges, so this cannot disturb recentRepos/shellHistory — and it
  // must go through that chain rather than writing state.json directly, or a
  // concurrent MRU write would clobber one of the two.
  //
  // Best effort, like state.ts's own MRU writers: an unwritable config dir
  // (a `sudo stage` run that root-owns it, a read-only $HOME) must cost the
  // user the THROTTLE, not the notice. Letting this throw would propagate out
  // of the check and be swallowed as a failed lookup, hiding a real release.
  try {
    await saveState({ lastUpdateCheck: now });
  } catch {
    // Unthrottled is the right failure: the next launch checks again.
  }

  const current = options.currentVersion ?? VERSION;
  if (compareVersions(tag, current) <= 0) {
    return null;
  }
  const owner = installOwner(options.execPath ?? process.execPath);
  return { tag, command: owner ? ownerGuidance(owner) : "stage update" };
}
