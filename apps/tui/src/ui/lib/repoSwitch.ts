import { drainMutations } from "../../core/mutations";

/** Session's "the target is gone" outcome. One literal shared by the producer
 *  (Session.switchRepo) and the consumer that reacts to it (the recent-repos
 *  picker prunes the dead entry), so the two cannot drift. */
export const REPO_GONE_ERROR = "not a repository — worktree moved or removed?";

// True while a switch is in flight (drain + detect are real awaits). MODULE
// scope, not a per-instance ref: a re-root is a whole-session, whole-process
// act, and each caller builds its own switcher — a per-caller flag would let
// ctrl+r race the worktrees panel's space, the very race the guard exists for.
let switching = false;

/**
 * The prelude every session re-root shares — ALL FOUR of them (the worktrees
 * panel's space, the recent-repos picker, a submodule descent, the esc pop back
 * to a superproject): refuse over a live custom patch, refuse a second switch
 * while one is in flight, drain the mutation queue, and report a failure as a
 * notice. Only DOMAIN pre-checks belong at the call sites; every path here is
 * one guard, so the re-entrancy fix and the catch cannot drift between them.
 */
export function makeRepoSwitch(deps: {
  showNotice: (text: string) => void;
  /** True while a custom patch is being built. */
  patchActive?: () => boolean;
}) {
  /** Run the Session re-root behind the shared guards. `run` resolves to an
   *  error message, or null/undefined on success — success needs no notice
   *  here, the NEW App mounts with Session's own initial notice. `onError`
   *  gets the same message when one is reported. */
  return (run: () => Promise<string | null | undefined>, onError?: (message: string) => void) => {
    // The one in-memory thing a remount would silently destroy. A PAUSED
    // rebase/merge is fine — it is the OLD worktree's on-disk state, exactly
    // what you expect to find when you switch back (lazygit allows it too;
    // its guard is against in-FLIGHT commands, which the drain covers).
    if (deps.patchActive?.()) {
      deps.showNotice("custom patch active — apply or reset it first (ctrl+p)");
      return;
    }
    // Re-entrancy: the drain/detect awaits leave the old App interactive, so
    // a second space (possibly on a DIFFERENT row) could race two switches —
    // last setCurrent vs last chdir need not agree (review-caught).
    if (switching) {
      return;
    }
    switching = true;
    void (async () => {
      try {
        // Flush every PRE-EXISTING write before re-pointing. A write enqueued
        // during these awaits can still straddle the remount — harmless:
        // linked worktrees have separate index files, common-dir writes are
        // per-ref locked, and the watcher refresh self-corrects (the same
        // TOCTOU lazygit's busy-check has).
        await drainMutations();
        const error = await run();
        if (error !== null && error !== undefined) {
          deps.showNotice(`✗ ${error}`);
          onError?.(error);
        }
      } catch (thrown) {
        // Nothing in here may reject: this IIFE is deliberately un-awaited, and
        // main.tsx turns an unhandledRejection into a hard process exit — a bad
        // switch target must degrade to a notice, never tear the session down.
        deps.showNotice(`✗ ${thrown instanceof Error ? thrown.message : String(thrown)}`);
      } finally {
        switching = false;
      }
    })();
  };
}
