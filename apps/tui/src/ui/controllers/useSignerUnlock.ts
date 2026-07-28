import { useRenderer } from "@opentui/react";
import { useEffect, useRef, useState } from "react";
import { activeWriteLabel } from "../../core/mutations";
import { planSignerUnlock, readSigningSetup, type UnlockResult } from "../../core/signer";
import { currentTtyPath } from "../lib/shellCommand";
import type { ControllerContext } from "./context";

/**
 * Unlocking git's signing agent without leaving stage: the terminal is handed
 * to gpg's OWN pinentry (the suspend/resume dance $EDITOR and custom commands
 * already use), gpg collects the passphrase, and stage never sees it.
 *
 * Two entry points, one implementation — the commit editor's ctrl+g (unlock
 * before submitting, or after a stalled submit, with the typed message intact)
 * and the stalled-write modal's third answer.
 */
/** How long the editor's ctrl+g stays armed after naming the write it would
 *  end. Long enough to read the notice and answer, short enough that the answer
 *  belongs to the write it was given for. */
const ARM_MS = 10_000;

export function useSignerUnlock(
  ctx: ControllerContext,
  deps: {
    /** Kill the write the queue is stuck on and forget the stall, returning its
     *  label and a promise for the kill landing — the unlock cannot share the
     *  agent with a gpg that is still holding a pinentry, so a stalled write is
     *  ENDED, never resumed. */
    abortStalledWrite: () => { label: string; settled: Promise<void> } | null;
    /** The label of the write a call would abandon, read WITHOUT ending it —
     *  the editor's ctrl+g states that cost before it is paid. */
    stalledWriteLabel: () => string | null;
  },
) {
  const renderer = useRenderer();
  const root = ctx.repo.root;
  const busyRef = useRef(false);
  // Whether signing is configured at all, for the commit editor's hint. Read
  // once per repo: a mid-session `git config commit.gpgsign true` leaves a
  // stale `false` here, which costs only the hint — the key stays live and the
  // action re-reads the config every time.
  const [signingConfigured, setSigningConfigured] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void readSigningSetup(root)
      .then((setup) => {
        if (!cancelled) {
          setSigningConfigured(setup.configured);
        }
      })
      // A malformed git config exits 128; an unreadable one just means no hint.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [root]);

  /**
   * The editor's ctrl+g is armed by its FIRST press when a stalled write would
   * be abandoned. The confirm modal is unreachable from there — one modal slot,
   * and evicting the commit editor destroys the typed message this whole path
   * exists to keep — so the second press is the confirmation, and it lapses so
   * a stray ctrl+g (readline's cancel) can never carry over onto a later,
   * unrelated write.
   */
  const armedUntilRef = useRef(0);

  const unlockSigner = async (options: { confirmAbandon?: boolean } = {}) => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    let result: UnlockResult;
    let abandoned: string | null = null;
    try {
      // Planned FIRST, and it spawns nothing: a refusal ("ssh signing", "not
      // configured") must not have cost the user their stalled write. Its
      // reads bypass the mutation queue, so a wedged queue cannot block them.
      const plan = await planSignerUnlock(root, { tty: currentTtyPath() });
      if ("status" in plan) {
        result = plan;
      } else {
        // Nothing here can tell a wedged write from a slow one (the stall modal
        // says as much), so the one that would be destroyed is NAMED and the
        // press repeated, rather than killed on a keystroke that may be a slip.
        const pending = options.confirmAbandon ? deps.stalledWriteLabel() : null;
        if (pending !== null && Date.now() >= armedUntilRef.current) {
          armedUntilRef.current = Date.now() + ARM_MS;
          ctx.showNotice(`${pending} is still in flight — ctrl+g again to end it and unlock`);
          return;
        }
        armedUntilRef.current = 0;
        const aborted = deps.abortStalledWrite();
        abandoned = aborted?.label ?? null;
        // Only a STALLED write may be ended for this; one that is merely
        // running may be about to finish, and killing it on a keypress would
        // lose work the user never offered up. Waiting is the honest answer —
        // the handover blocks, so it cannot share the agent with it.
        const running = abandoned === null ? activeWriteLabel() : null;
        if (running !== null) {
          ctx.showNotice(`${running} is still running — unlock once it settles`);
          return;
        }
        // The killed signer must be REAPED before a second one asks the same
        // agent: gpg-agent serializes pinentry, so the new client would block
        // on the dead one's lock inside the blocking handover below, with the
        // renderer suspended and no keyboard left to answer with.
        await aborted?.settled;
        try {
          renderer.suspend();
        } catch {
          // Not suspendable (tests/pipes): the signer still gets the terminal.
        }
        try {
          // Blocking by construction (spawnSync), so the render loop cannot
          // paint over pinentry — the custom-command handover's own reasoning.
          result = plan.run();
        } finally {
          try {
            renderer.resume();
          } catch {
            // Nothing to resume when suspend was a no-op.
          }
        }
      }
    } catch (error) {
      result = { status: "failed", reason: (error as Error).message };
    } finally {
      busyRef.current = false;
    }
    const abandonedNote = abandoned === null ? "" : ` — ${abandoned} was abandoned`;
    ctx.showNotice(
      result.status === "unlocked"
        ? `signer unlocked${abandonedNote}`
        : result.status === "refused"
          ? `${result.reason}${abandonedNote}`
          : `✗ ${result.reason}${abandonedNote}`,
    );
    // Deliberately NO refresh: the unlock writes one unreachable object and
    // touches no ref, index or worktree (signer.unlock.test.ts asserts it), a
    // refusal spawns nothing at all, and renderer.resume() already forces the
    // full repaint. The one case that does need reloading — an aborted write
    // leaving a merge/rebase marker — bumps inside abortStalledWrite.
  };

  return { unlockSigner, signingConfigured };
}
