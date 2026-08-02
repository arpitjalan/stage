import { useEffect, useRef } from "react";
import { checkForUpdate, type UpdateAvailable } from "../../updateCheck";

/**
 * One update check per launch, throttled inside checkForUpdate by the state
 * file. QUIET by design — a dev run, no network, no releases and an
 * already-current build all resolve to null with nothing shown (the same rule
 * auto-fetch follows: offline is normal).
 *
 * The result goes to the footer through showNotice, so it inherits that row's
 * timeout and its last-write-wins rule. That rule is the known cost here: the
 * check resolves a few hundred ms after boot, so a user acting immediately can
 * lose this notice to their own action's feedback (or vice versa). Accepted
 * because the throttle makes it a once-per-interval event, and because a
 * second notification surface is a steeper price than a rare collision.
 */
export function useUpdateCheck(
  enabled: boolean,
  showNotice: (text: string) => void,
  check: () => Promise<UpdateAvailable | null> = checkForUpdate,
): void {
  // Through refs so neither an inline `check` (the test seam) nor showNotice
  // (rebuilt every render) can re-arm the effect — one check per launch is the
  // whole contract.
  const checkRef = useRef(check);
  checkRef.current = check;
  const noticeRef = useRef(showNotice);
  noticeRef.current = showNotice;
  // Latched at MOUNT, and deliberately not in the effect's deps: a live
  // false→true toggle in the settings modal would otherwise fire a check
  // immediately and pop its notice over the open modal. The setting describes
  // what happens at LAUNCH, so it takes effect at the next one.
  const enabledAtMount = useRef(enabled);

  useEffect(() => {
    if (!enabledAtMount.current) {
      return;
    }
    let disposed = false;
    void (async () => {
      let found: UpdateAvailable | null = null;
      try {
        found = await checkRef.current();
      } catch {
        // Quiet: an unexpected throw is the same non-event as a failed fetch.
        return;
      }
      if (disposed || !found) {
        return;
      }
      noticeRef.current(`stage ${found.tag} available — ${found.command}`);
    })();
    return () => {
      disposed = true;
    };
  }, []);
}
