/**
 * Which agent host stage is running inside, if any.
 *
 * Detection is a pure `process.env` read so main.tsx can hide `review.send`
 * before the first render; building the client is separate because the review
 * controller wants one lazily and neither caller should pay for the other's
 * question.
 */

import { createCmuxClient, cmuxAvailable } from "./cmux";
import { createHerdrClient, herdrAvailable } from "./herdr";
import type { HostClient, HostRef } from "./types";

/**
 * The innermost host, or null.
 *
 * herdr and cmux are ALTERNATIVES, not layers: herdr runs inside a terminal
 * emulator (Ghostty and the like) and cmux is a terminal of its own, so
 * normally exactly one of them answers.
 *
 * ORDER MATTERS only when both do, which means one is nested inside the other.
 * herdr wins because it is the inner one, and the inner pane is where the agent
 * is. Detecting cmux first would paste the review into the outer surface that
 * hosts the whole herdr session, i.e. into stage's own screen.
 *
 * `STAGE_NO_HOST=1` is sugar for both per-host switches; each host also honors
 * its own (`STAGE_NO_HERDR`, `STAGE_NO_CMUX`), which is what lets a test opt
 * into exactly one of them.
 */
export function detectHost(): HostRef | null {
  if (process.env["STAGE_NO_HOST"] === "1") {
    return null;
  }
  const herdr = herdrAvailable();
  if (herdr) {
    return { kind: "herdr", self: herdr.self, socketPath: herdr.socketPath };
  }
  const cmux = cmuxAvailable();
  if (cmux) {
    return { kind: "cmux", surfaceId: cmux.surfaceId, socketPath: cmux.socketPath };
  }
  return null;
}

export function createHostClient(ref: HostRef): HostClient {
  return ref.kind === "herdr"
    ? createHerdrClient({ self: ref.self, socketPath: ref.socketPath })
    : createCmuxClient({ surfaceId: ref.surfaceId, socketPath: ref.socketPath });
}

/** The kill switch that suppressed an otherwise-usable host, or null — so the
 *  about tab distinguishes "you turned it off" from "there is nothing here". */
function suppressedBy(): string | null {
  if (process.env["STAGE_NO_HOST"] === "1") {
    return "STAGE_NO_HOST";
  }
  if (process.env["STAGE_NO_HERDR"] === "1" && process.env["HERDR_SOCKET_PATH"]) {
    return "STAGE_NO_HERDR";
  }
  if (process.env["STAGE_NO_CMUX"] === "1" && process.env["CMUX_SOCKET_PATH"]) {
    return "STAGE_NO_CMUX";
  }
  return null;
}

/** The about tab's host row, in the fff/lsp availability idiom. Never rejects:
 *  a dead socket answers "not answering", so the caller cannot turn a probe
 *  into an unhandled rejection (which main.tsx fatals on). */
export async function hostAvailability(): Promise<string> {
  const ref = detectHost();
  if (ref) {
    return createHostClient(ref).availability();
  }
  const off = suppressedBy();
  return off ? `disabled (${off})` : "not detected";
}
