/**
 * The herdr boundary: stage running inside a herdr pane can hand a review
 * straight to a coding agent next door.
 *
 * Same contract as the fff and LSP boundaries — availability is a VALUE, never
 * a boot dependency: no host, an unreachable socket or `STAGE_NO_HERDR=1` all
 * yield "not available" and the feature simply isn't offered. Nothing here
 * imports stage's git layer, and nothing outside src/ui imports this.
 */

import { errorCode, hostError, request, TIMEOUT_CODE, type HostError } from "./socket";
import type { AgentRow, HostSelf } from "./resolveAgent";

/**
 * How long the agent gets to commit the paste before we press Enter. See the
 * two-request rule in `send`. Empirical: the failure is a same-burst race, so
 * any real gap closes it — this one is short enough to be imperceptible and
 * long enough to survive a loaded machine.
 *
 * Read per call so a test can zero it instead of paying it on every send.
 */
function submitSettleMs(): number {
  const override = Number(process.env["STAGE_HOST_SUBMIT_SETTLE_MS"]);
  return Number.isFinite(override) && override >= 0 ? override : 200;
}

/** The write leg's budget. Generous — and deliberately larger than the
 *  transport's DEFAULT_TIMEOUT_MS — because herdr's encoder hands the whole
 *  payload to one try_send_bytes: a slow RESPONSE does not mean the text
 *  missed, so a short timeout would invite sending the review twice. */
export const WRITE_TIMEOUT_MS = 8000;

/** Read per call so a test can shorten it instead of waiting eight wall-clock
 *  seconds; unset = the production budget. */
function writeTimeoutMs(): number {
  return Number(process.env["STAGE_HOST_WRITE_TIMEOUT_MS"]) || WRITE_TIMEOUT_MS;
}

/** Distinct from the transport's own timeout so the caller can tell "may have
 *  landed" from "definitely didn't". */
const SEND_TIMEOUT_CODE = "stage:send-timeout";

/** Where to reach the server, and who we are on it. */
export interface HerdrHost {
  self: HostSelf;
  socketPath: string;
}

export interface HerdrClient {
  self: HostSelf;
  listAgents(): Promise<AgentRow[]>;
  /** Text into the agent's composer, then Enter — one submitted turn, as two
   *  requests (see the implementation for why it cannot be one). Appends to
   *  whatever the composer already holds, so a half-typed draft there ends up
   *  in front of the text (accepted — we never clear what we did not write). */
  send(paneId: string, text: string): Promise<void>;
  focus(paneId: string): Promise<void>;
  /** herdr's own version string (the about tab's host row). */
  version(): Promise<string>;
}

/**
 * The host for this pane, or null when there is none. A pure `process.env`
 * read: synchronous and socket-free, so main.tsx can hide the binding before
 * the first render.
 *
 * HERDR_TAB_ID and HERDR_WORKSPACE_ID first appear in herdr v0.7.0 and are the
 * version floor we detect by — herdr exports no version variable, and below
 * v0.7.0 there is no tab/workspace scoping, so a send could not be aimed.
 */
export function herdrAvailable(): HerdrHost | null {
  if (process.env["STAGE_NO_HERDR"] === "1") {
    return null;
  }
  const socketPath = process.env["HERDR_SOCKET_PATH"];
  const paneId = process.env["HERDR_PANE_ID"];
  const tabId = process.env["HERDR_TAB_ID"];
  const workspaceId = process.env["HERDR_WORKSPACE_ID"];
  if (!socketPath || !paneId || !tabId || !workspaceId) {
    return null;
  }
  return { self: { paneId, tabId, workspaceId }, socketPath };
}

/** True when a `send` failure was the WRITE leg timing out: the write may well
 *  have landed, so the caller must neither retry nor claim the send failed. */
export function isSendTimeout(error: unknown): boolean {
  return errorCode(error) === SEND_TIMEOUT_CODE;
}

export function createHerdrClient({ self, socketPath }: HerdrHost): HerdrClient {
  // Only the about tab needs this, so it is resolved lazily and kept for the
  // client's life. The SEND path deliberately does not branch on `protocol`:
  // v0.7.5+ offers `agent.prompt`, but it appends Enter to the same byte vector
  // as the text and so loses the paste race described in `send`. One code path,
  // on the one primitive whose shape survived every herdr release.
  let pinged: Promise<{ version: string; protocol: number }> | null = null;

  const call = (method: string, params: unknown, timeoutMs?: number) =>
    request(socketPath, method, params, timeoutMs);

  const ping = () => {
    pinged ??= call("ping", {})
      .then((result) => {
        const pong = result as { version?: unknown; protocol?: unknown } | null;
        return {
          version: typeof pong?.version === "string" ? pong.version : "unknown",
          protocol: typeof pong?.protocol === "number" ? pong.protocol : 0,
        };
      })
      .catch((error: unknown) => {
        // A one-off failure must not wedge the session on a cached rejection.
        pinged = null;
        throw error;
      });
    return pinged;
  };

  const write = async (method: string, params: unknown): Promise<void> => {
    try {
      await call(method, params, writeTimeoutMs());
    } catch (error) {
      if (errorCode(error) === TIMEOUT_CODE) {
        throw hostError(SEND_TIMEOUT_CODE, "send timed out");
      }
      throw error as HostError;
    }
  };

  return {
    self,

    async listAgents() {
      const result = await call("agent.list", {});
      const rows = (result as { agents?: unknown } | null)?.agents;
      if (!Array.isArray(rows)) {
        return [];
      }
      return rows.map(parseAgentRow).filter((row): row is AgentRow => row !== null);
    },

    async send(paneId, text) {
      // pane.send_input is PANE-level and does not check the pane still hosts
      // an agent, so without this pre-flight a review lands in a shell when the
      // agent has exited. agent.get does check. Inherently TOCTOU — the window
      // is one round trip, and that is accepted.
      await call("agent.get", { target: paneId });
      // TEXT AND ENTER MUST BE TWO REQUESTS. Bundling them (keys: ["Enter"], or
      // agent.prompt, which appends Enter to the same byte vector) is atomic on
      // herdr's side but NOT on the agent's: a TUI that handles bracketed paste
      // asynchronously can absorb a CR arriving in the same burst as the paste
      // terminator, leaving the review sitting unsent in the composer while we
      // report it delivered. Observed against a real Claude Code pane — it wins
      // often enough to pass a casual probe and lose in front of a user.
      await write("pane.send_input", { pane_id: paneId, text, keys: [] });
      await Bun.sleep(submitSettleMs());
      await write("pane.send_input", { pane_id: paneId, text: "", keys: ["Enter"] });
    },

    async focus(paneId) {
      await call("agent.focus", { target: paneId });
    },

    async version() {
      return (await ping()).version;
    },
  };
}

/** The about tab's host row, in the fff/lsp availability idiom. */
export async function herdrAvailability(): Promise<string> {
  if (process.env["STAGE_NO_HERDR"] === "1") {
    return "disabled (STAGE_NO_HERDR)";
  }
  const host = herdrAvailable();
  if (!host) {
    return "not detected";
  }
  try {
    return `herdr ${await createHerdrClient(host).version()}`;
  } catch {
    return "not answering";
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * One `agent.list` row. Every optional field is OMITTED from herdr's JSON when
 * unset (serde skip_serializing_if) and `terminal_title` did not exist before
 * v0.7.4, so only the four coordinates are required; an unparseable row is
 * skipped rather than failing the whole list.
 */
function parseAgentRow(value: unknown): AgentRow | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const row = value as Record<string, unknown>;
  const paneId = asString(row["pane_id"]);
  const tabId = asString(row["tab_id"]);
  const workspaceId = asString(row["workspace_id"]);
  const agent = asString(row["agent"]);
  if (!paneId || !tabId || !workspaceId || !agent) {
    return null;
  }
  return {
    paneId,
    tabId,
    workspaceId,
    agent,
    status: asString(row["agent_status"]) ?? "unknown",
    name: asString(row["name"]),
    cwd: asString(row["foreground_cwd"]) ?? asString(row["cwd"]),
    title: asString(row["terminal_title_stripped"]) ?? asString(row["terminal_title"]),
  };
}
