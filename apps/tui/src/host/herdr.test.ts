/**
 * The herdr client against a REAL unix socket peer: a Bun.listen server in this
 * process speaking the same newline-delimited JSON herdr does. Nothing of ours
 * is mocked — the transport, the framing and the fallback logic all run.
 *
 * The client is constructed directly rather than through herdrAvailable(), so
 * these tests point at their own socket and never at the developer's live host
 * (the whole test suite sets STAGE_NO_HERDR=1 for the same reason).
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHerdrClient } from "./herdr";
import type { HostSelf } from "./resolveAgent";
import { DEFAULT_TIMEOUT_MS, errorCode, request, TIMEOUT_CODE } from "./socket";
import { isSendTimeout, WRITE_TIMEOUT_MS } from "./types";

const SELF: HostSelf = { paneId: "w7A:p1", tabId: "w7A:t1", workspaceId: "w7A" };
const TARGET = "w7A:p2";

interface HostRequest {
  id: unknown;
  method: string;
  params: Record<string, unknown>;
}

/** Returning null answers nothing at all (the hang the timeout guards); a
 *  promise answers when it resolves (the slow-server cases). */
type Reply = (req: HostRequest) => unknown;

let seq = 0;
const running: Array<() => void> = [];

afterEach(() => {
  for (const stop of running.splice(0)) {
    stop();
  }
});

/**
 * A herdr-shaped peer. The socket path stays SHORT deliberately: macOS caps
 * sun_path at 104 bytes and os.tmpdir() alone is already ~48.
 */
function startHost(reply: Reply) {
  const socketPath = path.join(os.tmpdir(), `h${process.pid}-${(seq += 1)}.sock`);
  const calls: HostRequest[] = [];
  // Per-connection, because a request larger than the socket's send space
  // arrives in SEVERAL chunks — a real server frames on the newline, and one
  // that treated every chunk as whole lines could not see a big review at all.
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
    client: createHerdrClient({ self: SELF, socketPath }),
  };
}

/** A server on the given protocol that accepts everything it knows. */
function herdrAt(protocol: number, overrides: Partial<Record<string, unknown>> = {}): Reply {
  return (req) => {
    if (req.method in overrides) {
      return overrides[req.method];
    }
    switch (req.method) {
      case "ping":
        return { id: req.id, result: { version: "0.7.4-preview.2026-07-15", protocol } };
      case "agent.list":
        return { id: req.id, result: { agents: [] } };
      case "agent.get":
        return { id: req.id, result: { agent: "claude", pane_id: TARGET } };
      case "agent.focus":
      case "agent.prompt":
      case "pane.send_input":
        return { id: req.id, result: { type: "ok" } };
      default:
        // herdr fails an unknown method BEFORE it parses the id.
        return { id: "", error: { code: "invalid_request", message: "unknown method" } };
    }
  };
}

const PAYLOAD = "\n## review\n\nsrc/app.ts:12 — rename this\n\nAddress each.\n";

test("the text and the Enter are TWO requests, in that order", async () => {
  const host = startHost(herdrAt(16));
  await host.client.send(TARGET, PAYLOAD);
  // The pane pre-flight is not optional: pane.send_input is pane-level and
  // would drop the review into a shell if the agent had exited.
  //
  // Then text, THEN Enter, separately. Bundling them loses a real race against
  // the agent's bracketed-paste handling and strands the review unsent in the
  // composer while we report it delivered — observed against a real Claude Code
  // pane. Collapsing these back into one request re-opens that bug silently,
  // which is why the shape is pinned here rather than left to the comment.
  expect(host.methods()).toEqual(["agent.get", "pane.send_input", "pane.send_input"]);
  // The payload survives byte for byte, and carries NO key of its own.
  expect(host.calls[1]?.params).toEqual({ pane_id: TARGET, text: PAYLOAD, keys: [] });
  expect(host.calls[2]?.params).toEqual({ pane_id: TARGET, text: "", keys: ["Enter"] });
});

test("v0.7.5+ does not switch to agent.prompt (it re-opens the paste race)", async () => {
  const host = startHost(herdrAt(18));
  await host.client.send(TARGET, PAYLOAD);
  // agent.prompt would validate the target atomically, which is tempting — but
  // it appends Enter to the same byte vector as the text, so it cannot express
  // the two-request rule above. One path on every protocol.
  expect(host.methods()).not.toContain("agent.prompt");
  expect(host.methods()).toEqual(["agent.get", "pane.send_input", "pane.send_input"]);
});

test("send does not ping: the protocol number no longer decides anything", async () => {
  const host = startHost(herdrAt(16));
  await host.client.send(TARGET, PAYLOAD);
  expect(host.methods()).not.toContain("ping");
  // …but the about tab still asks, and that answer is cached per client.
  expect(await host.client.version()).toBe("0.7.4-preview.2026-07-15");
  expect(await host.client.version()).toBe("0.7.4-preview.2026-07-15");
  expect(host.methods().filter((m) => m === "ping")).toHaveLength(1);
});

test("an error response throws, carrying herdr's code", async () => {
  const host = startHost(
    herdrAt(17, {
      "agent.list": { id: "stage", error: { code: "agent_not_found", message: "no such agent" } },
    }),
  );
  const error = await host.client.survey().catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe("agent_not_found: no such agent");
  expect(errorCode(error)).toBe("agent_not_found");
});

test("rows parse defensively: optionals absent is fine, no pane_id is skipped", async () => {
  const host = startHost(
    herdrAt(17, {
      "agent.list": {
        id: "stage",
        result: {
          agents: [
            // Everything optional omitted — serde skips None, and
            // terminal_title did not exist before v0.7.4.
            { agent: "claude", pane_id: "w7A:p2", tab_id: "w7A:t1", workspace_id: "w7A" },
            { agent: "grok", tab_id: "w7A:t2", workspace_id: "w7A" },
            "not a row",
            {
              agent: "codex",
              // `done` is outside the documented idle|working|blocked set — a
              // live server returned it, so status must stay an open string.
              agent_status: "done",
              pane_id: "w7A:p3",
              tab_id: "w7A:t2",
              workspace_id: "w7A",
              name: "reviewer",
              foreground_cwd: "/Users/niko/code/stage",
              terminal_title_stripped: "✳ Reviewing…",
            },
          ],
        },
      },
    }),
  );
  const { self, agents: rows } = await host.client.survey();
  // herdr's half of the survey is free: our coordinates are the environment's,
  // so the one call on the wire is agent.list.
  expect(self).toEqual(SELF);
  expect(host.methods()).toEqual(["agent.list"]);
  expect(rows).toEqual([
    {
      paneId: "w7A:p2",
      tabId: "w7A:t1",
      workspaceId: "w7A",
      agent: "claude",
      status: "unknown",
      name: undefined,
      cwd: undefined,
      title: undefined,
    },
    {
      paneId: "w7A:p3",
      tabId: "w7A:t2",
      workspaceId: "w7A",
      agent: "codex",
      status: "done",
      name: "reviewer",
      cwd: "/Users/niko/code/stage",
      title: "✳ Reviewing…",
    },
  ]);
});

test("a host that accepts the connection and never answers hits the timeout", async () => {
  const host = startHost(() => null);
  const error = await request(host.socketPath, "ping", {}, 100).catch((thrown: unknown) => thrown);
  expect(errorCode(error)).toBe(TIMEOUT_CODE);
});

test("a review far past the socket's send buffer arrives whole", async () => {
  const host = startHost(herdrAt(17));
  // A unix socket's send space is ~8KB on macOS and Bun does NOT buffer past
  // it: write() takes a short count and the remainder has to go out on `drain`.
  // A truncated line carries no newline, so the peer never answers and the send
  // dies on the write timeout — which the caller deliberately does NOT copy
  // from, leaving a review neither delivered nor recoverable. 120KB is well
  // inside what the `y` copy path already allows.
  const big = `\n${"x".repeat(120_000)}`;
  await host.client.send(TARGET, big);
  expect(host.methods()).toEqual(["agent.get", "pane.send_input", "pane.send_input"]);
  expect((host.calls[1]!.params as { text: string }).text).toBe(big);
});

test("the WRITE leg gets its own budget, not the transport default", async () => {
  // A peer that never answers cannot tell the budgets apart — both outlast it.
  // This one answers LATE: with the knob at 50ms the write must give up…
  const slow = herdrAt(17);
  const answersLate: Reply = async (req) => {
    if (req.method === "pane.send_input") {
      await Bun.sleep(300);
    }
    return slow(req);
  };
  process.env["STAGE_HOST_WRITE_TIMEOUT_MS"] = "50";
  try {
    const impatient = startHost(answersLate);
    expect(
      isSendTimeout(await impatient.client.send(TARGET, PAYLOAD).catch((e: unknown) => e)),
    ).toBe(true);
  } finally {
    delete process.env["STAGE_HOST_WRITE_TIMEOUT_MS"];
  }
  // …and unset, the SAME delay is fine — so the write leg reads its own budget
  // rather than falling back on the 2s every other leg uses.
  const patient = startHost(answersLate);
  await patient.client.send(TARGET, PAYLOAD);
  expect(patient.methods()).toEqual(["agent.get", "pane.send_input", "pane.send_input"]);
  // The budget's magnitude is a decision, not an accident: a slow answer to an
  // ALREADY-DELIVERED write must not be reported as a maybe-send.
  expect(WRITE_TIMEOUT_MS).toBeGreaterThan(DEFAULT_TIMEOUT_MS);
});

test("a timed-out WRITE is distinguishable — the caller must not copy or retry", async () => {
  process.env["STAGE_HOST_WRITE_TIMEOUT_MS"] = "100";
  try {
    const host = startHost(herdrAt(17, { "pane.send_input": null }));
    const error = await host.client.send(TARGET, PAYLOAD).catch((thrown: unknown) => thrown);
    // Each write is one try_send_bytes on herdr's side, so a slow answer says
    // nothing about whether the text landed — and it must not read as the
    // ordinary transport timeout every other leg falls back on.
    expect(isSendTimeout(error)).toBe(true);
    expect(errorCode(error)).not.toBe(TIMEOUT_CODE);
  } finally {
    delete process.env["STAGE_HOST_WRITE_TIMEOUT_MS"];
  }
});
