import { useEffect, useRef } from "react";
import { fetchBackground } from "../../core/mutations";

/**
 * Background auto-fetch: an immediate fetch on arm (lazygit's startup
 * fetch), then one per interval. QUIET by design — offline is normal, so
 * failures produce no notice and nothing logs to the command log (the
 * fetch runs outside the queue's logged context; see fetchBackground for
 * why it must not be enqueued). The in-flight guard keeps a slow network
 * from stacking ticks; a completed tick refreshes (exit 1 = a remote
 * failed but the others' refs may have updated) so ahead/behind stays
 * live even when the fs watcher is degraded. Both settings come through
 * useSettings state, so the row toggle AND a config-editor reload re-arm
 * via the deps. A remote-less repo's tick is one instant no-op spawn.
 */
export function useAutoFetch(
  root: string,
  enabled: boolean,
  intervalSeconds: number,
  bumpRefresh: () => void,
) {
  const busyRef = useRef(false);
  useEffect(() => {
    if (!enabled) {
      return;
    }
    let disposed = false;
    const tick = async () => {
      if (disposed || busyRef.current) {
        return;
      }
      busyRef.current = true;
      try {
        await fetchBackground(root);
        if (!disposed) {
          bumpRefresh();
        }
      } catch {
        // Quiet: spawn failure or an unexpected exit — the next tick retries,
        // and the user-facing `f` fetch reports errors loudly.
      } finally {
        busyRef.current = false;
      }
    };
    void tick();
    // Finite-guard, not just a floor: Math.max(1, NaN) is NaN, and
    // setInterval(fn, NaN) busy-spins at 0ms.
    const seconds = Number.isFinite(intervalSeconds) ? Math.max(1, intervalSeconds) : 60;
    const timer = setInterval(() => void tick(), seconds * 1000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [enabled, intervalSeconds, root, bumpRefresh]);
}
