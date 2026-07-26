/**
 * What an agent host has to offer the review send path, and the write-leg
 * policy both hosts share.
 *
 * Split out of herdr.ts when cmux became the second host. The TRANSPORT is not
 * shared here — socket.ts already speaks both envelopes unchanged, and each
 * host owns its own methods — but the send timeout semantics are: they decide
 * whether a failed send may be retried, and getting that wrong sends a review
 * twice.
 */

import { errorCode, hostError, TIMEOUT_CODE, type HostError } from "./socket";
import type { AgentRow, HostSelf } from "./resolveAgent";

/**
 * A host detected from the environment: which one, where its socket is, and the
 * identity it addresses us by. Produced by a pure `process.env` read (index.ts)
 * so main.tsx can hide the binding before the first render, and cheap enough to
 * keep rather than build a client to answer "is there a host?".
 */
export type HostRef =
  | { kind: "herdr"; self: HostSelf; socketPath: string }
  | { kind: "cmux"; surfaceId: string; socketPath: string };

/**
 * What a delivery actually achieved.
 *
 * `delivered-not-submitted` is NOT an error: cmux reports a failed submit key
 * as a success carrying `submitted: false`, precisely so a client does not
 * re-paste a block that is already sitting at the agent's prompt. Collapsing it
 * into either "sent" or "failed" reproduces the bug the two-request rule in
 * herdr.ts exists to fix — a review reported delivered while it sits unsent.
 */
export type SendOutcome =
  | { kind: "submitted" }
  | { kind: "delivered-not-submitted"; reason: string };

/** What one enumeration of the host saw: who we are, and who is sendable. */
export interface HostSurvey {
  self: HostSelf;
  agents: AgentRow[];
}

/** The one interface the review controller talks to; see herdr.ts / cmux.ts. */
export interface HostClient {
  /**
   * Our own coordinates AND the agent rows, from ONE enumeration.
   *
   * Deliberately not two methods. cmux resolves its workspace over the socket
   * (the env id is volatile — see cmux.ts), so a separate `self()` would re-run
   * the very `surface.list` the row enumeration just made: a third serialized
   * round trip on every send, on a control socket served by cmux's main actor,
   * where the redundant hop is the one that can blow the transport's 2s budget
   * and turn a successful enumeration into a clipboard fallback. It would also
   * open a second TOCTOU window — the surface can move workspaces between the
   * two reads, after which every row fails resolveAgents' workspace filter.
   */
  survey(): Promise<HostSurvey>;
  /** Deliver the text as ONE agent turn, re-validating the target first. */
  send(targetId: string, text: string): Promise<SendOutcome>;
  focus(targetId: string): Promise<void>;
  /** The about tab's host row, once a host IS detected (index.ts owns the
   *  "not detected" / "disabled" states, which no client can answer). */
  availability(): Promise<string>;
}

/** The write leg's budget. Generous — and deliberately larger than the
 *  transport's DEFAULT_TIMEOUT_MS — because both hosts hand the whole payload
 *  to one call: a slow RESPONSE does not mean the text missed, so a short
 *  timeout would invite sending the review twice. */
export const WRITE_TIMEOUT_MS = 8000;

/** Read per call so a test can shorten it instead of waiting eight wall-clock
 *  seconds; unset = the production budget. */
export function writeTimeoutMs(): number {
  return Number(process.env["STAGE_HOST_WRITE_TIMEOUT_MS"]) || WRITE_TIMEOUT_MS;
}

/** Distinct from the transport's own timeout so the caller can tell "may have
 *  landed" from "definitely didn't". */
const SEND_TIMEOUT_CODE = "stage:send-timeout";

/** True when a `send` failure was the WRITE leg timing out: the write may well
 *  have landed, so the caller must neither retry nor claim the send failed. */
export function isSendTimeout(error: unknown): boolean {
  return errorCode(error) === SEND_TIMEOUT_CODE;
}

/** Run the one call that carries the payload, re-coding a transport timeout as
 *  the ambiguous one. Every host's text-bearing request goes through this. */
export async function writeLeg<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (errorCode(error) === TIMEOUT_CODE) {
      throw hostError(SEND_TIMEOUT_CODE, "send timed out");
    }
    throw error as HostError;
  }
}
