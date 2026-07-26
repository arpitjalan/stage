/**
 * The cmux boundary: stage running inside a cmux surface can hand a review to a
 * coding agent in another surface of the same workspace.
 *
 * Same contract as herdr (and as fff/LSP): availability is a VALUE, never a boot
 * dependency — no host, an unreachable socket or `STAGE_NO_CMUX=1` all mean the
 * feature is simply not offered. Nothing here imports stage's git layer.
 *
 * Two things about cmux are not obvious and both are load-bearing:
 *
 * - `surface.send_text` (what `cmux send` runs) MUST NOT be used. Its input
 *   parser rewrites every `\n`/`\r` to a raw CR, so an N-line review arrives as
 *   N separate agent turns. `terminal.paste` is the only primitive that
 *   bracketed-pastes the block and then presses ONE submit key.
 * - A surface hosting an agent cannot be recognised from `surface.list` alone: a
 *   hand-typed `claude` has `resume_binding: null` and no `initial_command`, and
 *   cmux's own spec forbids matching on titles. `system.top` classifies live
 *   PROCESSES, which is what the survey's join runs against.
 */

import { hostError, request } from "./socket";
import type { AgentRow } from "./resolveAgent";
import { writeLeg, writeTimeoutMs, type HostClient, type SendOutcome } from "./types";

/** Where to reach the app, and which surface we are sitting in. */
export interface CmuxHost {
  surfaceId: string;
  socketPath: string;
}

/**
 * The host for this surface, or null when there is none. A pure `process.env`
 * read: synchronous and socket-free, so main.tsx can hide the binding before the
 * first render.
 *
 * CMUX_WORKSPACE_ID and CMUX_TAB_ID are deliberately NOT read. The first is
 * captured at spawn and goes stale the moment the surface is moved between
 * workspaces (cmux's own spec calls the surface id the durable key); the second
 * carries the WORKSPACE id despite its name. The workspace is resolved from the
 * server on every call instead — see `scope`.
 */
export function cmuxAvailable(): CmuxHost | null {
  if (process.env["STAGE_NO_CMUX"] === "1") {
    return null;
  }
  const socketPath = process.env["CMUX_SOCKET_PATH"];
  const surfaceId = process.env["CMUX_SURFACE_ID"];
  if (!socketPath || !surfaceId) {
    return null;
  }
  return { surfaceId, socketPath };
}

/** The label fields `system.top` does not carry, keyed by surface id. */
interface SurfaceLabel {
  /** cmux's short handle (`surface:4`) — what the picker renders instead of a
   *  36-char uuid. */
  ref?: string;
  cwd?: string;
  name?: string;
}

interface Scope {
  workspaceId: string;
  labels: Map<string, SurfaceLabel>;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Every integer in a pid/pgid array, ignoring anything else in it. */
function pidsOf(value: unknown): number[] {
  return asArray(value).filter((entry): entry is number => typeof entry === "number");
}

export function createCmuxClient({ surfaceId, socketPath }: CmuxHost): HostClient {
  const call = (method: string, params: unknown, timeoutMs?: number) =>
    request(socketPath, method, params, timeoutMs);

  /**
   * The workspace CONTAINING our surface, plus the per-surface labels only
   * `surface.list` carries. Resolved every time rather than cached: cmux moves
   * surfaces between workspaces routinely (`surface.move`, `pane.break`, "Move
   * Tab to New Workspace"), and a stale id enumerates someone else's workspace
   * forever.
   *
   * `surface_id` is passed as the UUID from the environment, never a `kind:N`
   * ref: refs resolve through a handle registry, and one that misses falls
   * through to the caller's SELECTED workspace instead of failing.
   */
  const scope = async (): Promise<Scope> => {
    const result = asObject(await call("surface.list", { surface_id: surfaceId }));
    const workspaceId = asString(result?.["workspace_id"]);
    if (!workspaceId) {
      throw hostError("malformed", "surface.list returned no workspace_id");
    }
    const labels = new Map<string, SurfaceLabel>();
    for (const entry of asArray(result?.["surfaces"])) {
      const surface = asObject(entry);
      const id = asString(surface?.["id"]);
      if (!surface || !id) {
        continue;
      }
      // Present only when cmux itself launched or restored the agent — useful
      // for the label, never as the detector (a hand-typed agent has none).
      const binding = asObject(surface["resume_binding"]);
      labels.set(id, {
        ref: asString(surface["ref"]),
        cwd: asString(binding?.["cwd"]) ?? asString(surface["requested_working_directory"]),
        name: asString(binding?.["name"]),
      });
    }
    return { workspaceId, labels };
  };

  /** The agent rows of our workspace, and the workspace id they were read in
   *  (the send needs both, and re-resolving would open a second TOCTOU gap). */
  const enumerate = async (): Promise<{ workspaceId: string; agents: AgentRow[] }> => {
    const { workspaceId, labels } = await scope();
    // include_processes makes cmux read process arguments and environment,
    // which its coding-agent classifier needs for the argv-launched runtimes.
    const top = asObject(
      await call("system.top", { workspace_id: workspaceId, include_processes: true }),
    );
    return { workspaceId, agents: joinAgents(top, workspaceId, labels) };
  };

  return {
    async survey() {
      // ONE enumeration answers both halves: the workspace id our identity needs
      // is the same one the rows were read in, so asking twice would only buy a
      // redundant round trip and a window for the surface to move workspaces
      // between them (see HostClient.survey).
      const { workspaceId, agents } = await enumerate();
      // tabId === paneId is the DECISION, not a shortcut — see joinAgents.
      return { self: { paneId: surfaceId, tabId: surfaceId, workspaceId }, agents };
    },

    async send(targetSurfaceId, text) {
      // The pre-flight (herdr does the same with agent.get, for the same
      // reason): terminal.paste is SURFACE-level and does not care what runs
      // there, so if the agent exited since we resolved, the paste lands at a
      // shell prompt and the submit key EXECUTES the review as shell commands.
      // Inherently TOCTOU — the window is one round trip, and that is accepted.
      const { workspaceId, agents } = await enumerate();
      if (!agents.some((agent) => agent.paneId === targetSurfaceId)) {
        throw hostError("not_found", "that surface no longer hosts an agent");
      }
      // ONE call, unlike herdr's two: cmux sends the text and the submit key as
      // two separate libghostty input events, so the CR cannot arrive in the
      // same burst as the paste terminator and be absorbed by it.
      //
      // submit_key is an INTENT: "return" is upgraded to ctrl+enter by cmux for
      // a multi-line block bound for Claude, chosen from its own agent context.
      // Hard-coding ctrl+enter here would break codex/opencode.
      const result = asObject(
        await writeLeg(() =>
          call(
            "terminal.paste",
            {
              surface_id: targetSurfaceId,
              workspace_id: workspaceId,
              text,
              submit_key: "return",
            },
            writeTimeoutMs(),
          ),
        ),
      );
      // A submit-key failure is deliberately NOT an RPC error: the text IS at
      // the prompt, and a client that read this as "nothing was sent" would
      // paste the whole review a second time.
      if (result?.["submitted"] === true) {
        return { kind: "submitted" } satisfies SendOutcome;
      }
      return {
        kind: "delivered-not-submitted",
        reason: asString(result?.["submit_error"]) ?? "unknown",
      } satisfies SendOutcome;
    },

    async focus(targetSurfaceId) {
      // No workspace_id: cmux's routing resolves the workspace FROM surface_id
      // (v2ResolveWorkspace's precedence), and a surface uuid that resolves
      // nowhere errors rather than falling back to the selected workspace — so
      // the extra round trip a workspace_id would cost buys nothing here.
      await call("surface.focus", { surface_id: targetSurfaceId });
    },

    async availability() {
      try {
        // A real round trip, not a env read: the about tab must not call a dead
        // socket healthy. cmux exposes no version anywhere, so the name is all
        // there is to report.
        await scope();
        return "cmux";
      } catch {
        return "not answering";
      }
    },
  };
}

/**
 * Which surfaces host a coding agent, by joining cmux's own process classifier
 * against each surface's process set.
 *
 * `coding_agents[].resources.pids` comes from cmux's classifier (process
 * name/path/args), so a hand-typed agent is found exactly like a cmux-launched
 * one. A surface hosts agent A when those pids intersect its
 * `cmux_process_pids` ∪ `foreground_pgids`.
 *
 * `type === "terminal"` is a REQUIREMENT, not a tidy-up: `agentSession` surfaces
 * are a different panel type and `terminal.paste` refuses them outright
 * (`requireTerminal: true`), so offering one would be an unsendable row.
 */
function joinAgents(
  top: Record<string, unknown> | null,
  workspaceId: string,
  labels: Map<string, SurfaceLabel>,
): AgentRow[] {
  const byPid = new Map<number, { id: string; displayName?: string }>();
  for (const entry of asArray(top?.["coding_agents"])) {
    const agent = asObject(entry);
    const id = asString(agent?.["id"]);
    if (!agent || !id) {
      continue;
    }
    const displayName = asString(agent["display_name"]);
    for (const pid of pidsOf(asObject(agent["resources"])?.["pids"])) {
      byPid.set(pid, { id, displayName });
    }
  }

  const rows: AgentRow[] = [];
  for (const windowEntry of asArray(top?.["windows"])) {
    for (const workspaceEntry of asArray(asObject(windowEntry)?.["workspaces"])) {
      for (const paneEntry of asArray(asObject(workspaceEntry)?.["panes"])) {
        for (const surfaceEntry of asArray(asObject(paneEntry)?.["surfaces"])) {
          const surface = asObject(surfaceEntry);
          const id = asString(surface?.["id"]);
          if (!surface || !id || surface["type"] !== "terminal") {
            continue;
          }
          const pids = [
            ...pidsOf(surface["cmux_process_pids"]),
            ...pidsOf(surface["foreground_pgids"]),
          ];
          const agent = pids.map((pid) => byPid.get(pid)).find((match) => match !== undefined);
          if (!agent) {
            continue;
          }
          const label = labels.get(id);
          rows.push({
            // THE TAB TIER IS DISABLED FOR CMUX, ON PURPOSE. resolveAgents' rule
            // 3 ("sole agent in our tab wins") is written for herdr, where panes
            // inside a tab sit SIDE BY SIDE — a stage pane split beside its agent
            // is the tightest signal there is. cmux's equivalent tier is the
            // pane, but surfaces inside a pane are STACKED TABS: one visible, the
            // rest hidden. Mapping tabId onto pane_id would let a hidden
            // background tab beat a visible agent elsewhere in the workspace, and
            // the rule short-circuits, so it would win silently. Giving every row
            // its own tabId makes `inTab` empty after self-exclusion and the tier
            // unreachable; cmux resolution is drop-self → workspace → sole →
            // picker. (resolveAgent.ts is id-agnostic and stays untouched.)
            paneId: id,
            tabId: id,
            workspaceId,
            agent: agent.id,
            // cmux reports no per-surface idle/working/blocked anywhere its
            // control socket can see; AgentRow.status is an open string and the
            // picker's row builder drops an empty one.
            status: "",
            name: label?.name ?? agent.displayName,
            cwd: label?.cwd,
            // The picker's address column: cmux's short handle, because both ids
            // above are the SAME 36-char uuid.
            title: label?.ref,
          });
        }
      }
    }
  }
  return rows;
}
