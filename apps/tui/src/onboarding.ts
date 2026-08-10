import { readState, saveState } from "./core/state";
import { compareVersions } from "./updateCheck";
import { VERSION } from "./version";

/**
 * First-run onboarding STATE. The welcome's content lives in
 * ui/lib/welcomeRows.ts — this module only answers "ask?" and records "asked".
 *
 * Separate from `onboarded` (the lazygit-import question) on purpose: a user
 * who answers the import offer has been told nothing about the app, so both
 * run on the same launch, welcome first.
 */

/**
 * Answered in THIS process, whatever the state file said at launch.
 *
 * Session remounts <App> on every repo switch (`key={repo.root}`), which
 * re-runs the boot effect — while the props that drive it were computed once,
 * at launch. Without this, dismissing the welcome and then switching repos
 * shows it again, and re-offers a lazygit import the user already answered.
 * A module flag rather than a ref, because a remount discards refs too.
 */
let answeredThisSession = false;

export function onboardingAnswered(): boolean {
  return answeredThisSession;
}

/** Called by every path that shows and closes a boot question. */
export function markOnboardingAnswered(): void {
  answeredThisSession = true;
}

/** Test seam: the flag outlives a harness teardown otherwise, and the next
 *  test's first launch would silently skip the modal it means to assert on. */
export function resetOnboardingSession(): void {
  answeredThisSession = false;
}

/**
 * True when this launch should show the welcome — i.e. nothing has ever been
 * shown to this user.
 *
 * ABSENT and BEHIND are deliberately different, which is why state carries a
 * version and not a flag. Absent is a new user, and they want the modal.
 * Behind means they were welcomed under an older stage and what they are owed
 * is what changed since — so a "what's new" beat hangs off that branch and
 * must NOT re-show the welcome. Until such a beat exists, being behind shows
 * nothing, which is why this asks only whether the field is there.
 */
export async function pendingWelcome(): Promise<boolean> {
  return (await readState()).welcomeVersion === undefined;
}

/**
 * The version this user was last told about, when this build is NEWER than it
 * — the "behind" branch pendingWelcome's comment reserves. Null when they are
 * new (they get the welcome instead), or already current.
 *
 * Returns the anchor rather than a boolean because the caller needs both ends
 * of the range: what they last saw, and what they run now.
 */
export async function pendingNotesSince(): Promise<string | null> {
  const seen = (await readState()).welcomeVersion;
  if (seen === undefined) {
    return null;
  }
  return compareVersions(VERSION, seen) > 0 ? seen : null;
}

/** Record that the notes for THIS build have been shown, so they are not shown
 *  again. The same stamp markWelcomeSeen writes — one anchor, whichever beat
 *  moved it, because both answer "when were they last told anything". */
export async function markNotesSeen(): Promise<void> {
  await markWelcomeSeen();
}

/** Record that it has been seen, stamped with the version that showed it —
 *  the anchor a later changelog measures from. Called for every dismissal,
 *  including esc and a backdrop click: the welcome is shown once whether or
 *  not it was read. */
export async function markWelcomeSeen(): Promise<void> {
  // Best effort, like the other state writers: an unwritable config dir must
  // cost the user a repeated welcome, never a failed launch.
  try {
    await saveState({ welcomeVersion: VERSION });
  } catch {
    // Next launch asks again, which is the harmless failure.
  }
}
