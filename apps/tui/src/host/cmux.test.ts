/**
 * The cmux client against a REAL unix socket peer: a Bun.listen server in this
 * process answering cmux's `{"ok":true,"result":…}` envelope. Nothing of ours is
 * mocked — the transport, the framing, the join and the outcome logic all run.
 *
 * The client is constructed directly rather than through cmuxAvailable(), so
 * these tests point at their own socket and never at the developer's live cmux —
 * where a stray `terminal.paste` would submit a fixture review into their own
 * agent session.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCmuxClient } from "./cmux";
import { resolveAgents } from "./resolveAgent";
import { errorCode } from "./socket";
import { isSendTimeout } from "./types";

const SELF_SURFACE = "11111111-1111-4111-8111-111111111111";
const AGENT_SURFACE = "22222222-2222-4222-8222-222222222222";
const OTHER_SURFACE = "33333333-3333-4333-8333-333333333333";
const HIDDEN_SURFACE = "44444444-4444-4444-8444-444444444444";
const WORKSPACE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AGENT_PID = 68043;
const HIDDEN_PID = 68044;

interface HostRequest {
  id: unknown;
  method: string;
  params: Record<string, unknown>;
}

/** Returning null answers nothing at all (the hang the timeout guards). */
type Reply = (req: HostRequest) => unknown;

let seq = 0;
const running: Array<() => void> = [];

afterEach(() => {
  for (const stop of running.splice(0)) {
    stop();
  }
});

/** A cmux-shaped peer. The socket path stays SHORT deliberately: macOS caps
 *  sun_path at 104 bytes and os.tmpdir() alone is already ~48. */
function startHost(reply: Reply) {
  const socketPath = path.join(os.tmpdir(), `c${process.pid}-${(seq += 1)}.sock`);
  const calls: HostRequest[] = [];
  // Per-connection, because a request larger than the socket's send space
  // arrives in SEVERAL chunks and a real server frames on the newline.
  const buffers = new WeakMap<object, string>();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data(socket, chunk) {
        let buffered = (buffers.get(socket) ?? "") + chunk.toString("utf8");
        for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (line === "") {
            continue;
          }
          const req = JSON.parse(line) as HostRequest;
          calls.push(req);
          void Promise.resolve(reply(req)).then((response) => {
            if (response === null) {
              return;
            }
            try {
              socket.write(`${JSON.stringify(response)}\n`);
            } catch {
              // The client gave up and closed first (a timeout test).
            }
          });
        }
        buffers.set(socket, buffered);
      },
    },
  });
  running.push(() => {
    server.stop(true);
    fs.rmSync(socketPath, { force: true });
  });
  return {
    socketPath,
    calls,
    methods: () => calls.map((call) => call.method),
    client: createCmuxClient({ surfaceId: SELF_SURFACE, socketPath }),
  };
}

/** One `surface.list` row, in cmux's own JSON shape. */
function surfaceRow(id: string, index: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    ref: `surface:${index}`,
    pane_id: `pane-${index}`,
    pane_ref: `pane:${index}`,
    type: "terminal",
    title: "zsh",
    index_in_pane: 0,
    selected_in_pane: true,
    requested_working_directory: "/Users/niko/code/stage",
    initial_command: null,
    tmux_start_command: null,
    // The HAND-TYPED case: cmux never launched this agent, so it has no resume
    // binding at all — nothing but the live process betrays it.
    resume_binding: null,
    ...extra,
  };
}

/**
 * One `system.top` surface node, in cmux's own JSON shape.
 *
 * `pane_id`/`pane_ref` are present because the REAL nodes carry them — which is
 * exactly what makes the pane an available (and wrong) source for `tabId`; see
 * the stacked-tabs test below.
 */
function topSurface(id: string, index: number, extra: Record<string, unknown> = {}) {
  return {
    kind: "surface",
    id,
    ref: `surface:${index}`,
    pane_id: `pane-${index}`,
    pane_ref: `pane:${index}`,
    type: "terminal",
    title: "zsh",
    tty: `/dev/ttys00${index}`,
    cmux_process_pids: [],
    foreground_pgids: [],
    top_level_pids: [],
    root_pids: [],
    selected_in_pane: true,
    ...extra,
  };
}

/**
 * A cmux server: our own surface plus one hosting a live Claude Code, detected
 * the only way cmux allows — its process classifier, joined per surface.
 */
function cmuxWith(
  surfaces: Array<Record<string, unknown>>,
  topSurfaces: Array<Record<string, unknown>>,
  overrides: Partial<Record<string, unknown>> = {},
): Reply {
  return (req) => {
    if (req.method in overrides) {
      return overrides[req.method];
    }
    switch (req.method) {
      case "surface.list":
        return {
          ok: true,
          id: req.id,
          result: { workspace_id: WORKSPACE, workspace_ref: "workspace:1", surfaces },
        };
      case "system.top":
        return {
          ok: true,
          id: req.id,
          result: {
            coding_agents: [
              { id: "claude", display_name: "Claude Code", resources: { pids: [AGENT_PID] } },
            ],
            windows: [
              {
                kind: "window",
                workspaces: [{ kind: "workspace", panes: [{ surfaces: topSurfaces }] }],
              },
            ],
          },
        };
      case "terminal.paste":
        return {
          ok: true,
          id: req.id,
          result: { submitted: true, surface_id: AGENT_SURFACE, workspace_id: WORKSPACE },
        };
      case "surface.focus":
        return { ok: true, id: req.id, result: { surface_id: AGENT_SURFACE } };
      default:
        return { ok: false, id: req.id, error: { code: "method_not_found", message: req.method } };
    }
  };
}

/** The ordinary world: us, and one live agent next door. */
function liveAgentHost(overrides: Partial<Record<string, unknown>> = {}) {
  return startHost(
    cmuxWith(
      [surfaceRow(SELF_SURFACE, 1), surfaceRow(AGENT_SURFACE, 2)],
      [
        topSurface(SELF_SURFACE, 1),
        topSurface(AGENT_SURFACE, 2, {
          cmux_process_pids: [AGENT_PID],
          foreground_pgids: [AGENT_PID],
        }),
      ],
      overrides,
    ),
  );
}

const PAYLOAD = "Code review of 1 file, 1 comment. Address each.\n\nsrc/app.ts:12 — rename this\n";

test("send is ONE terminal.paste, and never surface.send_text", async () => {
  const host = liveAgentHost();
  expect(await host.client.send(AGENT_SURFACE, PAYLOAD)).toEqual({ kind: "submitted" });
  // `cmux send` (surface.send_text) is the obvious verb and the wrong one: its
  // input parser rewrites every \n to a raw CR, so a 12-comment review would
  // land as a dozen separate agent turns. This assertion is the whole point of
  // the file — collapsing terminal.paste back onto send_text passes a casual
  // one-line probe and destroys every real review.
  expect(host.methods()).not.toContain("surface.send_text");
  expect(host.methods().filter((method) => method === "terminal.paste")).toHaveLength(1);
  // Pre-flight (surface.list + system.top), then the one write.
  expect(host.methods()).toEqual(["surface.list", "system.top", "terminal.paste"]);
  expect(host.calls[2]!.params).toEqual({
    surface_id: AGENT_SURFACE,
    workspace_id: WORKSPACE,
    text: PAYLOAD,
    // An INTENT, not a keystroke: cmux upgrades it to ctrl+enter for a
    // multi-line block bound for Claude. Hard-coding that breaks codex.
    submit_key: "return",
  });
});

test("a multi-line review survives byte for byte", async () => {
  const host = liveAgentHost();
  const multiline = "line one\nline two\n\n    indented\ntrailing\n";
  await host.client.send(AGENT_SURFACE, multiline);
  expect((host.calls[2]!.params as { text: string }).text).toBe(multiline);
});

test("submitted:false is a SUCCESS carrying the reason, not a throw", async () => {
  const host = liveAgentHost({
    "terminal.paste": {
      ok: true,
      id: "stage",
      result: { submitted: false, submit_error: "input_queue_full", surface_id: AGENT_SURFACE },
    },
  });
  // The text IS in the composer. Reading this as an error would make the caller
  // fall back to the clipboard and the reviewer paste the review on top of
  // itself; reading it as a plain success would claim a turn that never ran.
  expect(await host.client.send(AGENT_SURFACE, PAYLOAD)).toEqual({
    kind: "delivered-not-submitted",
    reason: "input_queue_full",
  });
});

test("the survey finds a HAND-TYPED agent and skips a plain shell", async () => {
  const host = liveAgentHost();
  const { agents: rows } = await host.client.survey();
  // resume_binding is null on both rows — cmux never launched this agent, and
  // its own spec forbids matching on the title. Only the process join can see
  // it, and only the agent's surface has the pid.
  expect(rows).toEqual([
    {
      paneId: AGENT_SURFACE,
      tabId: AGENT_SURFACE,
      workspaceId: WORKSPACE,
      agent: "claude",
      status: "",
      name: "Claude Code",
      cwd: "/Users/niko/code/stage",
      title: "surface:2",
    },
  ]);
});

test("a surface whose only agent pid is a foreground pgid still counts", async () => {
  // cmux_process_pids is the surface's ROOT process (the shell); an agent
  // started by hand inside it shows up as the foreground process group.
  const host = startHost(
    cmuxWith(
      [surfaceRow(SELF_SURFACE, 1), surfaceRow(AGENT_SURFACE, 2)],
      [
        topSurface(SELF_SURFACE, 1),
        topSurface(AGENT_SURFACE, 2, { cmux_process_pids: [999], foreground_pgids: [AGENT_PID] }),
      ],
    ),
  );
  expect((await host.client.survey()).agents.map((row) => row.paneId)).toEqual([AGENT_SURFACE]);
});

test("browser and agentSession surfaces are excluded even when they carry the pid", async () => {
  // agentSession is a distinct panel type that terminal.paste refuses outright
  // (requireTerminal: true), so offering one would be an unsendable row.
  const host = startHost(
    cmuxWith(
      [surfaceRow(SELF_SURFACE, 1), surfaceRow(AGENT_SURFACE, 2)],
      [
        topSurface(OTHER_SURFACE, 3, {
          type: "browser",
          cmux_process_pids: [AGENT_PID],
        }),
        topSurface(SELF_SURFACE, 1, {
          type: "agentSession",
          cmux_process_pids: [AGENT_PID],
        }),
        topSurface(AGENT_SURFACE, 2, { cmux_process_pids: [AGENT_PID] }),
      ],
    ),
  );
  expect((await host.client.survey()).agents.map((row) => row.paneId)).toEqual([AGENT_SURFACE]);
});

test("the survey's self takes the workspace from the server, never from the environment", async () => {
  // CMUX_WORKSPACE_ID is read once at spawn and goes stale the moment cmux moves
  // the surface between workspaces (surface.move, pane.break, "Move Tab to New
  // Workspace"). A stale id enumerates someone else's workspace forever.
  const previous = process.env["CMUX_WORKSPACE_ID"];
  process.env["CMUX_WORKSPACE_ID"] = "dead-beef-stale-workspace";
  try {
    const host = liveAgentHost();
    const { self, agents } = await host.client.survey();
    expect(self).toEqual({
      paneId: SELF_SURFACE,
      tabId: SELF_SURFACE,
      workspaceId: WORKSPACE,
    });
    // Scoped by OUR SURFACE, so the answer names the workspace containing it.
    expect(host.calls[0]!.params).toEqual({ surface_id: SELF_SURFACE });
    // ONE enumeration answers both halves. A second surface.list here would be
    // a redundant serialized round trip on every send AND a window for the
    // surface to move workspaces, after which our own workspace id no longer
    // matches the one stamped on the rows.
    expect(host.methods()).toEqual(["surface.list", "system.top"]);
    expect(agents.map((row) => row.workspaceId)).toEqual([self.workspaceId]);
  } finally {
    if (previous === undefined) {
      delete process.env["CMUX_WORKSPACE_ID"];
    } else {
      process.env["CMUX_WORKSPACE_ID"] = previous;
    }
  }
});

test("a HIDDEN agent stacked in our own pane never beats the visible one next door", async () => {
  // THE TAB-TIER DECISION, end to end. cmux's analogue of a herdr tab is the
  // PANE, and the surface nodes carry pane_id — so mapping AgentRow.tabId onto
  // it is one word away and looks tidy. It is the bug: surfaces inside a pane
  // are STACKED TABS, one visible and the rest hidden, so resolveAgents' rule 3
  // would short-circuit on a hidden background agent sharing our pane and send
  // the review there, silently, while the agent the reviewer is watching sits
  // one pane over. Giving every row its own surface id as tabId keeps the tier
  // unreachable and puts the choice in the picker.
  const host = startHost(
    cmuxWith(
      [
        surfaceRow(SELF_SURFACE, 1),
        surfaceRow(HIDDEN_SURFACE, 4, {
          pane_id: "pane-1",
          pane_ref: "pane:1",
          selected_in_pane: false,
        }),
        surfaceRow(AGENT_SURFACE, 2),
      ],
      [],
      {
        // Two panes, not one: our surface and the hidden agent are stacked in
        // the same pane, the visible agent is in another.
        "system.top": {
          ok: true,
          id: "stage",
          result: {
            coding_agents: [
              {
                id: "claude",
                display_name: "Claude Code",
                resources: { pids: [AGENT_PID, HIDDEN_PID] },
              },
            ],
            windows: [
              {
                kind: "window",
                workspaces: [
                  {
                    kind: "workspace",
                    panes: [
                      {
                        kind: "pane",
                        id: "pane-1",
                        ref: "pane:1",
                        surfaces: [
                          topSurface(SELF_SURFACE, 1),
                          topSurface(HIDDEN_SURFACE, 4, {
                            pane_id: "pane-1",
                            pane_ref: "pane:1",
                            selected_in_pane: false,
                            cmux_process_pids: [HIDDEN_PID],
                          }),
                        ],
                      },
                      {
                        kind: "pane",
                        id: "pane-2",
                        ref: "pane:2",
                        surfaces: [
                          topSurface(AGENT_SURFACE, 2, { cmux_process_pids: [AGENT_PID] }),
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
    ),
  );

  const { self, agents } = await host.client.survey();
  const hidden = agents.find((row) => row.paneId === HIDDEN_SURFACE);
  // The mapping itself: a row's tabId is its OWN surface id, never the pane it
  // is stacked in — and self's is the surface id too, so the two can only ever
  // agree for a row we have already dropped as ourselves.
  expect(hidden?.tabId).toBe(HIDDEN_SURFACE);
  expect(hidden?.tabId).not.toBe("pane-1");
  expect(self.tabId).toBe(SELF_SURFACE);
  // …and therefore the reviewer picks, rather than the hidden one winning.
  expect(resolveAgents(agents, self)).toEqual({ kind: "several", agents });
  expect(agents.map((row) => row.paneId)).toEqual([HIDDEN_SURFACE, AGENT_SURFACE]);
});

test("the pre-flight aborts when the target stopped hosting an agent", async () => {
  // The agent exited between the resolve and the send. Without this the paste
  // lands at a SHELL PROMPT and the submit key runs the review as commands.
  const host = startHost(
    cmuxWith(
      [surfaceRow(SELF_SURFACE, 1), surfaceRow(AGENT_SURFACE, 2)],
      [topSurface(SELF_SURFACE, 1), topSurface(AGENT_SURFACE, 2)],
    ),
  );
  const error = await host.client.send(AGENT_SURFACE, PAYLOAD).catch((thrown: unknown) => thrown);
  expect(errorCode(error)).toBe("not_found");
  expect(host.methods()).not.toContain("terminal.paste");
});

test("an ok:false response throws, carrying cmux's code", async () => {
  const host = liveAgentHost({
    "system.top": {
      ok: false,
      id: "stage",
      error: { code: "not_found", message: "Workspace not found" },
    },
  });
  const error = await host.client.survey().catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe("not_found: Workspace not found");
  expect(errorCode(error)).toBe("not_found");
});

test("a slow terminal.paste is a MAYBE, not a failure", async () => {
  // One call carries the whole review, so a slow answer says nothing about
  // whether the text landed — the caller must neither retry nor copy.
  process.env["STAGE_HOST_WRITE_TIMEOUT_MS"] = "80";
  try {
    const host = liveAgentHost({ "terminal.paste": null });
    const error = await host.client.send(AGENT_SURFACE, PAYLOAD).catch((thrown: unknown) => thrown);
    expect(isSendTimeout(error)).toBe(true);
  } finally {
    delete process.env["STAGE_HOST_WRITE_TIMEOUT_MS"];
  }
});

test("focus targets the surface we sent to", async () => {
  const host = liveAgentHost();
  await host.client.focus(AGENT_SURFACE);
  expect(host.methods()).toEqual(["surface.focus"]);
  expect(host.calls[0]!.params).toEqual({ surface_id: AGENT_SURFACE });
});

test("availability costs a real round trip", async () => {
  const host = liveAgentHost();
  expect(await host.client.availability()).toBe("cmux");
  // Not an env read: a dead socket must not be reported as a healthy host.
  expect(host.methods()).toEqual(["surface.list"]);
  // A peer that accepts the connection and never answers: the probe rides the
  // transport's own 2s budget (it is not a write leg) and degrades in place —
  // it must never reject, or main.tsx's crash handler fatals the app.
  const dead = startHost(() => null);
  expect(await dead.client.availability()).toBe("not answering");
}, 15000);
