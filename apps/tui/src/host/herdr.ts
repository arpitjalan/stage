/**
 * The herdr boundary: stage running inside a herdr pane can hand a review
 * straight to a coding agent next door.
 *
 * Same contract as the fff and LSP boundaries — availability is a VALUE, never
 * a boot dependency: no host, an unreachable socket or `STAGE_NO_HERDR=1` all
 * yield "not available" and the feature simply isn't offered. Nothing here
 * imports stage's git layer, and nothing outside src/ui imports this.
 */

import { request } from "./socket";
import type { AgentRow, HostSelf } from "./resolveAgent";
import { writeLeg, writeTimeoutMs, type HostClient, type SendOutcome } from "./types";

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

/** Where to reach the server, and who we are on it. */
export interface HerdrHost {
  self: HostSelf;
  socketPath: string;
}

export interface HerdrClient extends HostClient {
  /** herdr's own version string. Not on HostClient: cmux exposes no version at
   *  all, so the about row is composed by `availability()` instead. */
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

  const write = (method: string, params: unknown): Promise<void> =>
    writeLeg(async () => {
      await call(method, params, writeTimeoutMs());
    });

  const version = async () => (await ping()).version;

  return {
    async survey() {
      // Our own coordinates are the environment's, so herdr's survey is one
      // call: only the rows come off the socket.
      const result = await call("agent.list", {});
      const rows = (result as { agents?: unknown } | null)?.agents;
      if (!Array.isArray(rows)) {
        return { self, agents: [] };
      }
      return {
        self,
        agents: rows.map(parseAgentRow).filter((row): row is AgentRow => row !== null),
      };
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
      //
      // The text APPENDS to whatever the composer already holds, so a half-typed
      // draft there ends up in front of the review — accepted, because we never
      // clear text we did not write.
      await write("pane.send_input", { pane_id: paneId, text, keys: [] });
      await Bun.sleep(submitSettleMs());
      await write("pane.send_input", { pane_id: paneId, text: "", keys: ["Enter"] });
      // herdr has no partial-delivery answer: the Enter either went out or the
      // write threw, so there is no `delivered-not-submitted` state to report.
      return { kind: "submitted" } satisfies SendOutcome;
    },

    async focus(paneId) {
      await call("agent.focus", { target: paneId });
    },

    version,

    async availability() {
      try {
        return `herdr ${await version()}`;
      } catch {
        return "not answering";
      }
    },
  };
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
